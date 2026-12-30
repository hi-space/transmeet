import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import ts from 'typescript'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

const sources = Object.fromEntries(['meetings/index', 'summarize/index', 'shared/owner', 'shared/messages'].map((name) => [
  name,
  ts.transpileModule(
    readFileSync(new URL(`../infra/lambda/${name}.ts`, import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  ).outputText,
]))

class Command {
  constructor(input) {
    this.input = input
  }
}
class GetCommand extends Command {}
class PutCommand extends Command {}
class UpdateCommand extends Command {}
class QueryCommand extends Command {}
class BatchWriteCommand extends Command {}

const generatedTitle = '제품 출시 일정 확정'

function setup({ deleted = false, topic = generatedTitle, schedule } = {}) {
  process.env.MESSAGES_TABLE = 'transmeet-messages'
  let item
  let itemDeleted = false
  let storedMessages = []
  const updates = []
  const queries = []
  const modelRequests = []
  const ddb = {
    async send(command) {
      if (command instanceof GetCommand) return { Item: itemDeleted ? undefined : item }
      if (command instanceof QueryCommand) {
        assert.equal(command.input.TableName, 'transmeet-messages')
        queries.push(command.input)
        // 실제 Query 처럼 Limit 만큼만 돌려준다
        const limit = command.input.Limit ?? storedMessages.length
        return { Items: storedMessages.slice(0, limit) }
      }
      if (command instanceof PutCommand) {
        item = command.input.Item
        return {}
      }
      assert.ok(command instanceof UpdateCommand)
      updates.push(command.input)
      // 회의가 그사이 지워졌으면 attribute_exists(meetingId) 조건이 실패한다
      if (deleted && command.input.ConditionExpression?.includes('attribute_exists(meetingId)')) {
        itemDeleted = true
        throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' })
      }
      return {}
    },
  }
  const dependencies = {
    '../shared/scheduleContext': {
      resolveSchedule: async (_user, _meeting, _transcript, _zone, mode) =>
        mode === 'snapshot' ? { connected: true, selected: schedule, meetingTitle: schedule?.meetingTitle } : schedule,
    },
    '../../../src/lib/summaryStyles': loadTypeScript('src/lib/summaryStyles.ts'),
    '../../../src/lib/pageStyles': loadTypeScript('src/lib/pageStyles.ts'),
    '../../../src/lib/meetingTags': loadTypeScript('src/lib/meetingTags.ts'),
    '../../../src/lib/meetingTitle': loadTypeScript('src/lib/meetingTitle.ts'),
    '../../../src/lib/tagManagement': loadTypeScript('src/lib/tagManagement.ts'),
    '../shared/titlePrompt': loadTypeScript('infra/lambda/shared/titlePrompt.ts'),
    '../shared/summaryPrompt': loadTypeScript('infra/lambda/shared/summaryPrompt.ts'),
    crypto: { randomUUID },
    '@aws-sdk/client-dynamodb': { DynamoDBClient: class {} },
    '@aws-sdk/lib-dynamodb': {
      DynamoDBDocumentClient: { from: () => ddb },
      GetCommand,
      PutCommand,
      UpdateCommand,
      QueryCommand,
      BatchWriteCommand,
    },
    '@aws-sdk/client-s3': { S3Client: class {} },
    '@aws-sdk/client-bedrock-runtime': {
      ConverseCommand: Command,
      BedrockRuntimeClient: class {
        async send(command) {
          modelRequests.push(command.input)
          // 실제 Haiku 5.5 응답처럼 생각 블록이 앞에 온다
          const content = [
            { reasoningContent: { reasoningText: { text: '', signature: 'sig' } } },
            command.input.toolConfig
              ? { toolUse: { toolUseId: 't', name: 'save_title', input: { topic } } }
              : { text: '회의 요약' },
          ]
          return { output: { message: { content } } }
        }
      },
    },
  }
  function load(name) {
    const exports = {}
    new Function('require', 'exports', 'Date', sources[name])((dependency) => {
      assert.ok(dependency in dependencies, `Unexpected import: ${dependency}`)
      return dependencies[dependency]
    }, exports, class extends Date {
      constructor(value = '2026-10-28T04:05:06Z') {
        super(value)
      }
    })
    return exports
  }
  dependencies['../shared/owner'] = load('shared/owner')
  dependencies['../shared/messages'] = load('shared/messages')
  const meetings = load('meetings/index')
  const summarize = load('summarize/index')
  const requestContext = { authorizer: { claims: { sub: 'user-1' } } }
  return {
    updates,
    chooseGroup: (group) => { item.group = group },
    queries,
    modelRequests,
    generateTitle: (messages) => {
      storedMessages = messages
      return meetings.handler({
        httpMethod: 'POST',
        resource: '/meetings/{id}/title',
        pathParameters: { id: item.meetingId },
        requestContext,
      })
    },
    create: (title) => meetings.handler({
      httpMethod: 'POST',
      resource: '/meetings',
      requestContext,
      body: JSON.stringify({ title }),
    }),
    summarize: () => {
      storedMessages = [{ meetingId: item.meetingId, sk: 't#message-1', id: 'message-1', originalText: '다음 주에 출시합니다.' }]
      return summarize.handler({
        httpMethod: 'POST',
        pathParameters: { id: item.meetingId },
        requestContext,
        body: '{}',
      })
    },
  }
}

for (const { name, title, expectedTitle } of [
  { name: 'new meetings use a timestamp and receive an AI title after summarizing', expectedTitle: generatedTitle },
  { name: 'timestamp defaults remain eligible for AI titles', title: '2026. 10. 28. 오전 9:05:06', expectedTitle: generatedTitle },
  { name: 'legacy Meeting defaults remain eligible for AI titles', title: 'Meeting 2026. 10. 28. 오후 1:05:06', expectedTitle: generatedTitle },
  { name: 'a customer label keeps the label and receives a topic', title: '[한빛전자]', expectedTitle: `[한빛전자] ${generatedTitle}` },
  { name: 'a labelled custom title survives summarization', title: '[한빛전자] 킥오프' },
  { name: 'custom titles survive summarization', title: '제품 회의' },
  { name: 'custom titles beginning with a timestamp survive summarization', title: '2026. 10. 28. 오후 1:05:06 제품 회의' },
]) {
  test(name, async () => {
    const session = setup()
    const created = await session.create(title)
    assert.equal(created.statusCode, 201)
    assert.equal(JSON.parse(created.body).title, title ?? '2026. 10. 28. 오후 1:05:06')

    const summarized = await session.summarize()
    assert.equal(summarized.statusCode, 200)
    assert.equal(JSON.parse(summarized.body).title, expectedTitle)
    const titleUpdates = session.updates.filter((update) => update.UpdateExpression.startsWith('SET title'))
    assert.equal(titleUpdates.length, expectedTitle ? 1 : 0)
    if (expectedTitle) {
      assert.equal(titleUpdates[0].ExpressionAttributeValues[':t'], expectedTitle)
    }
    // 요약·제목 저장 모두 지워진 회의를 되살리지 않는다
    assert.ok(session.updates.length >= 1)
    for (const update of session.updates) {
      assert.equal(update.ConditionExpression, update.UpdateExpression.startsWith('SET summary')
        ? 'attribute_exists(meetingId) AND attribute_not_exists(manualScheduleRevision)'
        : 'attribute_exists(meetingId) AND (attribute_not_exists(title) OR title = :before) AND attribute_not_exists(notionScheduleTitle)')
    }
  })
}

test('AI titles carry the chosen group though the title does not show it', async () => {
  for (const write of ['summarize', 'generateTitle']) {
    const session = setup()
    const created = JSON.parse((await session.create()).body)
    session.chooseGroup('한빛전자')
    const res = await session[write]([{ meetingId: 'm', sk: 't#1', id: '1', speaker: 'A', originalText: '출시합니다.' }])
    assert.equal(JSON.parse(res.body).title, `[한빛전자] ${generatedTitle}`)
    const update = session.updates.find((u) => u.UpdateExpression.startsWith('SET title'))
    assert.equal(update.ExpressionAttributeValues[':before'], created.title)
  }
})

test('POST /meetings/{id}/title samples the whole meeting and keeps the customer label', async () => {
  const session = setup()
  await session.create('[한빛전자] 예전 제목')
  const stored = Array.from({ length: 3000 }, (_, i) => ({
    meetingId: 'm', sk: `t#${i}`, id: `message-${i}`, speaker: 'A', originalText: `발언-${i}-끝`,
  }))
  const res = await session.generateTitle(stored)
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).title, `[한빛전자] ${generatedTitle}`)
  const request = session.modelRequests[0]
  const prompt = request.messages[0].content[0].text
  assert.ok(prompt.startsWith('<label>[한빛전자]</label>'))
  assert.ok(prompt.includes('발언-0-끝') && prompt.includes('발언-2999-끝'))
  assert.ok(prompt.length < 17000)
  assert.match(session.updates.at(-1).ConditionExpression, /attribute_exists\(meetingId\).*title = :before.*attribute_not_exists\(notionScheduleTitle\)/)
  assert.deepEqual(request.additionalModelRequestFields, { thinking: { type: 'disabled' } })
})

for (const topic of ['', '""', undefined, '회의 내용을 알아볼 수 없어 제목을 만들기 어렵습니다. '.repeat(3)]) {
  test(`an unknown topic never replaces the title: ${JSON.stringify(topic)?.slice(0, 20)}`, async () => {
    // undefined 는 기본값으로 바뀌므로 null 로 넘긴다
    const session = setup({ topic: topic ?? null })
    await session.create()
    const res = await session.generateTitle([
      { meetingId: 'm', sk: 't#0', id: 'message-0', speaker: 'A', originalText: '네' },
    ])
    assert.equal(res.statusCode, 422)
    assert.equal(JSON.parse((await session.summarize()).body).title, undefined)
    assert.equal(session.updates.filter((u) => u.UpdateExpression.startsWith('SET title')).length, 0)
  })
}

test('title generation and summary return 404 when the meeting was deleted meanwhile', async () => {
  const session = setup({ deleted: true })
  await session.create()
  const stored = [{ meetingId: 'm', sk: 't#0', id: 'message-0', speaker: 'A', originalText: '안녕하세요' }]
  const titled = await session.generateTitle(stored)
  assert.equal(titled.statusCode, 404)

  const summarySession = setup({ deleted: true })
  await summarySession.create()
  const summarized = await summarySession.summarize()
  assert.equal(summarized.statusCode, 404)
  // 제목 생성 저장 한 번, 요약 저장 한 번. 요약 저장이 실패하면 자동 제목은 만들지 않는다
  assert.deepEqual([...session.updates, ...summarySession.updates].map((u) => u.UpdateExpression.split(' ')[1]), ['title', 'summary'])
})

test('a confirmed schedule supplies the title before speech and during REST summaries', async (t) => {
  const previous = process.env.NOTION_FUNCTION
  process.env.NOTION_FUNCTION = 'notion'
  t.after(() => {
    if (previous === undefined) delete process.env.NOTION_FUNCTION
    else process.env.NOTION_FUNCTION = previous
  })
  const schedule = { title: 'Meeting planning', meetingTitle: '[팀] Meeting planning', invitees: [], purpose: '' }
  const session = setup({ schedule })
  await session.create()
  assert.equal(JSON.parse((await session.generateTitle([])).body).title, schedule.meetingTitle)
  assert.equal(session.queries.length, 0)
  assert.equal(session.modelRequests.length, 0)
  assert.equal(JSON.parse((await session.summarize()).body).title, schedule.meetingTitle)
  assert.equal(session.modelRequests.length, 1)
  assert.ok(session.modelRequests[0].messages[0].content[0].text.includes(schedule.meetingTitle))
})
