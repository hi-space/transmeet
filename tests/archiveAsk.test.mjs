import assert from 'node:assert/strict'
import test from 'node:test'
import crypto from 'node:crypto'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

class Command {
  constructor(input) {
    this.input = input
  }
}
const names = ['GetCommand', 'QueryCommand', 'UpdateCommand', 'TransactWriteCommand', 'PutCommand']
const sdk = Object.fromEntries(names.map((name) => [name, class extends Command {}]))
class BatchGetCommand extends Command {}
class SearchVectorsCommand extends Command {}
class InvokeModelCommand extends Command {}
class ConverseCommand extends Command {}

const timestamp = '2026-11-03T01:00:00Z'
const { passageId } = loadTypeScript('infra/lambda/archive/passages.ts', { 'node:crypto': crypto })

function fixture() {
  Object.assign(process.env, {
    ARCHIVE_TABLE: 'archive',
    MEETINGS_TABLE: 'meetings',
    MESSAGES_TABLE: 'messages',
    VECTOR_TABLE: 'vectors',
    ANSWER_MODEL_ID: 'answer',
    BEDROCK_MODEL_ID: 'small',
  })
  const doc = (meetingId, title, createdAt, extra) => ({
    userId: 'owner',
    document: { meetingId, title, createdAt, overview: '', ...extra },
  })
  const digest = { topics: [{ name: '파일럿', point: '기간이 모자람' }], decisions: ['2주 연장'] }
  const state = {
    archive: {
      nov: doc('nov', '[한빛전자] 연장 승인', timestamp, { digest, group: '한빛전자' }),
      dec: doc('dec', '한빛 후속', '2026-12-03T01:00:00Z', { digest }),
      foreign: { ...doc('foreign', '남의 회의', timestamp, { digest }), userId: 'stranger' },
    },
    messages: [{ meetingId: 'nov', id: 'a', originalText: '파일럿을 2주 연장합시다.' }],
    answer: '연장했습니다 [P1][M1, 9]. 근거 없음 [M9]',
    period: { from: '', to: '' },
    prompts: [],
    searches: [],
    periods: 0,
  }
  const refs = [{ id: 'a', timestamp, start: 0, end: 100 }]
  const hit = (meetingId, text, userId = 'owner') => ({
    Item: { meetingId, userId, refs, chunkId: passageId(refs, text) },
    Score: 0.4,
  })
  state.hits = [hit('foreign', '비밀', 'stranger'), hit('nov', state.messages[0].originalText)]
  const db = {
    async send({ input, constructor }) {
      if (constructor === sdk.QueryCommand) {
        assert.equal(input.ExpressionAttributeValues[':owner'], 'owner')
        return { Items: Object.keys(state.archive).map((meetingId) => ({ meetingId })) }
      }
      if (constructor === SearchVectorsCommand) {
        state.searches.push(input)
        return { SearchResults: state.hits }
      }
      assert.equal(constructor, BatchGetCommand)
      if (input.RequestItems.archive)
        return {
          Responses: {
            archive: input.RequestItems.archive.Keys.map((k) => state.archive[k.meetingId]),
          },
        }
      return {
        Responses: { messages: state.messages.map((m) => ({ ...m, sk: timestamp + '#' + m.id })) },
      }
    },
  }
  const bedrock = {
    async send({ input, constructor }) {
      if (constructor === InvokeModelCommand)
        return {
          body: Buffer.from(JSON.stringify({ embeddings: { float: [Array(512).fill(0.1)] } })),
        }
      if (input.modelId === 'small') {
        state.periods++
        return { output: { message: { content: [{ toolUse: { input: state.period } }] } } }
      }
      const prompt = input.messages[0].content[0].text
      state.prompts.push(prompt)
      const text = typeof state.answer === 'function' ? state.answer(prompt) : state.answer
      return { output: { message: { content: [{ text }] } } }
    },
  }
  const { handler } = loadTypeScript('infra/lambda/archive/index.ts', {
    'node:crypto': crypto,
    '@aws-sdk/client-dynamodb': { DynamoDBClient: class {} },
    '@aws-sdk/lib-dynamodb': {
      ...sdk,
      BatchGetCommand,
      SearchVectorsCommand,
      DynamoDBDocumentClient: { from: () => db },
    },
    '@aws-sdk/client-bedrock-runtime': {
      BedrockRuntimeClient: class {
        send = bedrock.send
      },
      InvokeModelCommand,
      ConverseCommand,
      ConverseStreamCommand: class extends Command {},
    },
  })
  const post = async (path, body, sub = 'owner') => {
    const r = await handler({
      httpMethod: 'POST',
      resource: '/archive/' + path,
      body: JSON.stringify(body),
      requestContext: { authorizer: { claims: { sub } } },
    })
    return { status: r.statusCode, body: JSON.parse(r.body) }
  }
  return { state, post }
}

test('an answer cites only real evidence from the owner’s meetings', async () => {
  const { state, post } = fixture()
  const { status, body } = await post('ask', { q: '한빛전자 파일럿은 어떻게 됐지?' })
  assert.equal(status, 200)
  assert.equal(body.answer, '연장했습니다 [1](#cite-1) [2](#cite-2). 근거 없음')
  assert.deepEqual(
    body.sources.map((s) => [s.kind, s.meetingId, s.messageId]),
    [
      ['utterance', 'nov', 'a'],
      ['summary', 'dec', undefined],
    ]
  )
  assert.equal(body.sources[0].quote, '파일럿을 2주 연장합시다.')
  assert.equal(body.meetings, 2)
  assert.ok(!/남의 회의|비밀/.test(state.prompts[0]))
  assert.equal(state.periods, 0, 'A question without a time needs no period lookup')
})

test('a period in the question and the chosen filters both narrow the meetings', async () => {
  const { state, post } = fixture()
  state.period = { from: '2026-11-01', to: '2026-11-30' }
  const november = await post('ask', { q: '11월에 뭘 정했지?' })
  assert.deepEqual([november.body.meetings, november.body.from], [1, '2026-11-01'])
  assert.ok(!state.prompts[0].includes('한빛 후속'))
  assert.match(state.searches[0].SearchConditionExpression, /meetingId IN \(:m0\)$/)

  const none = await post('ask', { q: '11월에 뭘 정했지?', meetingIds: ['dec', 'foreign'] })
  assert.deepEqual([none.body.meetings, none.body.sources], [0, []])
  assert.equal(state.prompts.length, 1, 'Nothing to read, nothing to ask')
})

test('an edited utterance is not quoted, and malformed questions are refused', async () => {
  const { state, post } = fixture()
  state.messages[0].originalText = '고친 말'
  const { body } = await post('ask', { q: '파일럿?' })
  assert.ok(body.sources.every((s) => s.kind === 'summary'))
  for (const bad of [{}, { q: ' ' }, { q: 'x'.repeat(321) }, { q: 'x', meetingIds: [1] }])
    assert.equal((await post('ask', bad)).status, 400)
  state.answer = ''
  assert.equal((await post('ask', { q: '파일럿?' })).status, 503)
})

test('groups are suggested only for the owner’s ungrouped meetings and only from existing ones', async () => {
  const { state, post } = fixture()
  state.answer = (prompt) => {
    assert.match(prompt, /^<groups>\n1\. 한빛전자\n/)
    return '{"reason":"같은 파일럿이 이어짐","group":1}'
  }
  const ask = () => post('groups', { meetingIds: ['dec', 'nov', 'foreign'] })
  assert.deepEqual((await ask()).body.suggestions, {
    dec: { name: '한빛전자', reason: '같은 파일럿이 이어짐' },
  })
  for (const group of [0, 7, null]) {
    state.answer = JSON.stringify({ reason: '모름', group })
    assert.deepEqual((await ask()).body.suggestions, { dec: null })
  }
  assert.equal((await post('groups', { meetingIds: Array(7).fill('dec') })).status, 400)
})
