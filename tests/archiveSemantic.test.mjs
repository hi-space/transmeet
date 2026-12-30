import assert from 'node:assert/strict'
import test from 'node:test'
import crypto from 'node:crypto'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

class Command {
  constructor(input) {
    this.input = input
  }
}
class GetCommand extends Command {}
class QueryCommand extends Command {}
class UpdateCommand extends Command {}
class TransactWriteCommand extends Command {}
class BatchGetCommand extends Command {}
class SearchVectorsCommand extends Command {}
class InvokeModelCommand extends Command {}
class ConverseCommand extends Command {}
class ConverseStreamCommand extends Command {}
class PutCommand extends Command {}

const timestamp = '2026-12-01T09:00:00Z'
const question = '출시를 미룬 이유가 뭐였지?'
const utterance = (id, originalText, speaker = 'speaker1') => ({
  id,
  timestamp,
  originalText,
  speaker,
})
const { passages, passageId } = loadTypeScript('infra/lambda/archive/passages.ts', {
  'node:crypto': crypto,
})

test('chunk boundaries preserve offsets across long multilingual speech, pauses, and notes', () => {
  const long = '가'.repeat(479) + '🙂' + '나'.repeat(481)
  const msgs = [
    utterance('long', long),
    utterance('note', 'private', 'me'),
    { ...utterance('private', 'secret'), noteOnly: true },
    { ...utterance('later', '후속 회의'), timestamp: '2026-12-01T10:00:00Z' },
  ]
  const chunks = passages(msgs)
  assert.ok(chunks.every((c) => c.refs.length <= 3 && !/private|secret|\uFFFD/.test(c.text)))
  assert.equal(
    chunks
      .filter((c) => c.refs[0].id === 'long')
      .map((c) => c.text)
      .join(''),
    long
  )
  assert.equal(chunks.at(-1).text, '후속 회의')
  for (const c of chunks) {
    const reordered = c.refs.map(({ id, timestamp, start, end }) => ({ end, start, timestamp, id }))
    assert.equal(passageId(reordered, c.text), c.chunkId)
  }
})

function archiveFixture(t) {
  process.env.VECTOR_TABLE = 'vectors'
  t.after(() => {
    delete process.env.VECTOR_TABLE
  })
  Object.assign(process.env, {
    ARCHIVE_TABLE: 'archive',
    TAG_RULES_TABLE: 'rules',
    MESSAGES_TABLE: 'messages',
    MEETINGS_TABLE: 'meetings',
  })
  const meeting = {
    meetingId: 'm1',
    userId: 'owner',
    title: '제품 점검',
    createdAt: '2026-12-01',
    updatedAt: 'v1',
    messageCount: 3,
  }
  const messages = [
    utterance('a', '검증을 마칠 때까지 배포를 보류하자.'),
    utterance('b', '결제 실패 시나리오가 남았다.'),
    utterance('x', '사적인 메모', 'me'),
  ]
  const state = {
    cache: null,
    vectors: new Map(),
    messages,
    batches: [],
    queries: [],
    outage: false,
    beforeIndexWrite: null,
    topicCalls: [],
    tidyCalls: [],
    digestCalls: 0,
    digest: {
      kind: 'customer',
      topics: [{ name: '배포 시점', point: '검증이 끝나야 함' }],
      decisions: ['배포를 보류하기로 함'],
    },
    topics: [{ label: '배포 보류', aliases: ['배포를 보류'] }],
  }
  const bedrock = {
    async send(command) {
      const { input } = command
      if (command instanceof ConverseStreamCommand) {
        const prompt = input.messages[0].content[0].text
        state.tidyCalls.push(prompt)
        if (state.tidyOutage) throw new Error('Tidy model unavailable')
        const listed = Array.from(prompt.matchAll(/^(\d+)\. (.+) \(\d+\)$/gm), (m) => m[2])
        const numbers = (names) => names.map((name) => listed.indexOf(name) + 1)
        const { merge, drop } = state.tidyPlan
        const text = JSON.stringify({
          merge: merge.map((m) => ({ name: m.to, from: numbers(m.from) })),
          drop: numbers(drop),
        })
        return {
          stream: (async function* () {
            yield { contentBlockDelta: { delta: { text } } }
          })(),
        }
      }
      if (command instanceof ConverseCommand) {
        const prompt = input.messages[0].content[0].text
        if (input.toolConfig?.toolChoice.tool.name === 'save_digest') {
          state.digestCalls++
          return {
            output: { message: { content: [{ toolUse: { input: state.digest } }] } },
          }
        }
        state.topicCalls.push(prompt)
        assert.ok(!prompt.includes('사적인 메모'))
        if (state.topicOutage) throw new Error('Topic model unavailable')
        // Like the real model: a listed tag is answered by number, anything else is a new name.
        const listed = Array.from(prompt.matchAll(/^(\d+)\. (.+)$/gm), (m) => m[2])
        const answer = { existing: [], created: [], names: state.names ?? [] }
        for (const { label, aliases } of state.topics) {
          const number = listed.indexOf(label) + 1
          if (number) answer.existing.push({ number, words: aliases })
          else answer.created.push({ name: label, words: aliases })
        }
        return { output: { message: { content: [{ text: JSON.stringify(answer) }] } } }
      }
      const body = JSON.parse(input.body)
      state.batches.push(body)
      if (state.embeddingOutage) throw new Error('Bedrock unavailable')
      assert.equal(input.modelId, 'cohere.embed-v4:0')
      assert.equal(body.output_dimension, 512)
      assert.ok(body.texts.every((s) => !s.includes('사적인 메모')))
      return {
        body: Buffer.from(
          JSON.stringify({ embeddings: { float: body.texts.map(() => Array(512).fill(0.025)) } })
        ),
      }
    },
  }
  const db = {
    async send(command) {
      const p = command.input
      if (command instanceof PutCommand) {
        assert.equal(p.TableName, 'rules')
        if (state.rules && state.rules.version !== p.ExpressionAttributeValues[':version'])
          throw Object.assign(new Error(), { name: 'ConditionalCheckFailedException' })
        state.rules = p.Item
        return {}
      }
      if (command instanceof GetCommand) {
        assert.ok(p.ConsistentRead)
        if (p.TableName === 'rules') return { Item: state.rules }
        return { Item: p.TableName === 'archive' ? state.cache : meeting }
      }
      if (command instanceof QueryCommand) {
        if (p.IndexName) return { Items: [{ meetingId: 'm1' }, ...(state.others ?? [])] }
        if (p.TableName === 'messages') return { Items: state.messages }
        return { Items: Array.from(state.vectors.values()) }
      }
      if (command instanceof TransactWriteCommand) {
        const [check, ...actions] = p.TransactItems
        if (check.ConditionCheck.TableName === 'meetings') {
          state.cache = actions[0].Put.Item
          return {}
        }
        state.beforeIndexWrite?.()
        const values = check.ConditionCheck.ExpressionAttributeValues
        if (
          values
            ? state.cache?.revision !== values[':rev'] || state.cache?.userId !== values[':owner']
            : state.cache
        ) {
          throw Object.assign(new Error(), {
            CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
          })
        }
        for (const op of actions) {
          if (op.Put) state.vectors.set(op.Put.Item.chunkId, op.Put.Item)
          if (op.Delete) state.vectors.delete(op.Delete.Key.chunkId)
          if (op.Update)
            state.vectors.get(op.Update.Key.chunkId).revision =
              op.Update.ExpressionAttributeValues[':rev']
        }
        return {}
      }
      if (command instanceof UpdateCommand) {
        assert.equal(p.ExpressionAttributeValues[':rev'], state.cache.revision)
        if (p.UpdateExpression.startsWith('SET #document')) {
          state.cache.document = p.ExpressionAttributeValues[':document']
          state.cache.extracted = p.ExpressionAttributeValues[':extracted']
          state.cache.topicsSource = p.ExpressionAttributeValues[':source']
        } else if (p.UpdateExpression.startsWith('SET extracted.#vector')) {
          const vector = p.ExpressionAttributeValues[':vector']
          state.cache.extracted = { ...state.cache.extracted, vector }
          state.cache.document = { ...state.cache.document, vector }
        } else if (p.UpdateExpression.startsWith('SET vectorQueuedAt')) {
          state.cache.vectorQueuedAt = p.ExpressionAttributeValues[':now']
        } else if (p.UpdateExpression.startsWith('SET vectorFailedAt'))
          state.cache.vectorFailedAt = Date.now()
        else {
          state.cache.vectorRevision = state.cache.revision
          delete state.cache.vectorFailedAt
        }
        return {}
      }
      if (command instanceof SearchVectorsCommand) {
        state.queries.push(p)
        if (state.outage) throw new Error('Vector service offline')
        assert.equal(p.IndexName, 'passages-cohere-v4-512')
        assert.deepEqual(p.ExpressionAttributeValues, { ':owner': 'owner', ':m0': 'm1' })
        assert.match(p.SearchConditionExpression, /^#owner = :owner AND meetingId IN \(:m0\)$/)
        assert.equal(p.SearchVector.length, 512)
        const row = Array.from(state.vectors.values())[0]
        return {
          SearchResults: [
            { Item: { ...row, userId: 'stranger' }, Score: 0 },
            { Item: { ...row, revision: 'superseded' }, Score: 0.01 },
            { Item: { ...row, meetingId: 'other-page' }, Score: 0.02 },
            { Item: row, Score: state.distance ?? 0.52 },
          ],
        }
      }
      if (command instanceof BatchGetCommand) {
        if (p.RequestItems.meetings) return { Responses: { meetings: [meeting] } }
        if (p.RequestItems.archive) {
          const found = p.RequestItems.archive.Keys.map((k) => state.archives?.[k.meetingId])
          return { Responses: { archive: found.filter(Boolean) } }
        }
        const req = p.RequestItems.messages
        assert.ok(req.ConsistentRead)
        const data = req.Keys.flatMap(({ meetingId, sk }) => {
          assert.equal(meetingId, 'm1')
          const m = messages.find((m) => m.timestamp + '#' + m.id === sk)
          return m ? [{ meetingId, sk, ...m }] : []
        })
        return { Responses: { messages: data } }
      }
      throw new Error('Unexpected SDK command ' + command.constructor.name)
    },
  }
  const deps = {
    '@aws-sdk/client-dynamodb': { DynamoDBClient: class {} },
    'node:crypto': crypto,
    '@aws-sdk/lib-dynamodb': {
      DynamoDBDocumentClient: { from: () => db },
      GetCommand,
      PutCommand,
      QueryCommand,
      UpdateCommand,
      TransactWriteCommand,
      BatchGetCommand,
      SearchVectorsCommand,
    },
    '@aws-sdk/client-bedrock-runtime': {
      BedrockRuntimeClient: class {
        send(command) {
          return bedrock.send(command)
        }
      },
      InvokeModelCommand,
      ConverseCommand,
      ConverseStreamCommand,
    },
  }
  const { handler: search } = loadTypeScript('infra/lambda/archive/index.ts', deps)
  const { handler: index } = loadTypeScript('infra/lambda/archive/indexPassages.ts', deps)
  return {
    state,
    meeting,
    query: async (q = '', other = {}) => {
      const r = await search({
        queryStringParameters: { q, ...other },
        requestContext: { authorizer: { claims: { sub: 'owner' } } },
      })
      assert.equal(r.statusCode, 200)
      return JSON.parse(r.body)
    },
    tags: async (httpMethod, body) => {
      const r = await search({
        httpMethod,
        resource: '/archive/tags',
        body: JSON.stringify(body),
        requestContext: { authorizer: { claims: { sub: 'owner' } } },
      })
      return { status: r.statusCode, body: JSON.parse(r.body) }
    },
    index: () => index({ Records: [{ dynamodb: { Keys: { meetingId: { S: 'm1' } } } }] }),
  }
}

test('cold archive, stream indexing, semantic-only evidence, model reuse and keyword fallback', async (t) => {
  const { state, meeting, query, index } = archiveFixture(t)
  const cold = await query(question)
  assert.deepEqual(cold.results, [])
  assert.equal(cold.semanticStatus, 'indexing')
  await index()
  await index()
  const found = await query(question)
  assert.equal(found.semanticStatus, 'ready')
  assert.equal(found.results[0].semanticSimilarity, 0.48)
  assert.deepEqual(
    found.results[0].evidence.map((e) => e.messageId),
    ['a', 'b']
  )
  assert.equal(state.vectors.size, 1)
  assert.equal(JSON.stringify(Array.from(state.vectors.values())).includes('결제'), false)
  assert.deepEqual((await query(question, { topic: '없는주제' })).results, [])
  assert.deepEqual(
    state.batches.map((b) => b.input_type),
    ['search_document', 'search_query']
  )
  meeting.title = '변경된 제목'
  assert.equal((await query(question)).semanticStatus, 'indexing')
  await index()
  assert.equal(state.batches.filter((b) => b.input_type === 'search_document').length, 1)
  state.distance = 0.95
  assert.equal((await query(question)).results.length, 0)
  state.outage = true
  const lexical = await query('결제')
  assert.equal(lexical.semanticStatus, 'unavailable')
  assert.equal(lexical.results[0].evidence[0].messageId, 'b')
})

test('topics follow the summary, survive other edits, and retry apart from passages', async (t) => {
  const { state, meeting, query, index } = archiveFixture(t)
  meeting.summary = '배포를 보류하기로 했다.'
  const cold = await query()
  assert.equal(cold.topicsPending, true)
  assert.deepEqual(cold.results[0].topics, [])

  state.topicOutage = true
  await assert.rejects(index(), /Topic model unavailable/)
  assert.equal(state.cache.vectorRevision, state.cache.revision)
  assert.equal((await query()).topicsPending, true)
  state.topicOutage = false
  // Another meeting of this owner already uses this name; a stranger's topics must not leak in.
  state.others = [{ meetingId: 'm0' }, { meetingId: 'foreign' }, { meetingId: 'legacy' }]
  const saved = (label, extra) => ({
    userId: 'owner',
    topicsSource: 's',
    document: { topics: [{ key: 'hold', label }] },
    ...extra,
  })
  state.archives = {
    m0: saved('배포보류'),
    foreign: saved('남의 주제', { userId: 'stranger' }),
    legacy: saved('이제', { topicsSource: undefined }),
  }
  await index()
  assert.match(state.topicCalls.at(-1), /<tags>\n1\. 배포보류\n<\/tags>/)
  const ready = await query()
  assert.equal(ready.topicsPending, false)
  assert.deepEqual(
    ready.results[0].topics.map((x) => [x.key, x.messageId]),
    [
      ['고객', undefined],
      ['hold', 'a'],
    ]
  )

  const calls = state.topicCalls.length
  meeting.updatedAt = 'v2'
  assert.equal((await query()).results[0].topics.at(-1).key, 'hold')
  await index()
  await index()
  assert.equal(state.topicCalls.length, calls)
  meeting.summary = '결제 점검을 마쳤다.'
  assert.equal((await query()).topicsPending, true)
  await index()
  assert.equal(state.topicCalls.length, calls + 1)
})

test('the digest and tags reach the browser, and the owner overrides the model without another call', async (t) => {
  const { state, meeting, query, index } = archiveFixture(t)
  meeting.title = '[한빛전자] 배포 점검'
  meeting.group = '한빛전자'
  meeting.summary = '배포를 보류하기로 했다.'
  await query()
  await index()
  const read = async () => (await query('', { ids: 'm1' })).entries.m1.doc
  const doc = await read()
  assert.deepEqual(doc.digest, { topics: state.digest.topics, decisions: state.digest.decisions })
  assert.deepEqual(
    doc.topics.map((x) => x.label),
    ['고객', '한빛전자', '배포 보류']
  )

  const calls = state.topicCalls.length + state.digestCalls
  meeting.tags = { topics: ['내부', '배포 보류', '품질'] }
  meeting.updatedAt = 'v2'
  let edited = await read()
  assert.deepEqual(
    edited.topics.map((x) => [x.label, x.messageId]),
    [
      ['내부', undefined],
      ['한빛전자', undefined],
      ['배포 보류', 'a'],
      ['품질', undefined],
    ]
  )
  assert.ok(edited.digest)
  await index()
  assert.equal(state.topicCalls.length + state.digestCalls, calls)

  // A new summary refreshes what the model says, never what the owner set.
  meeting.summary = '검증을 다시 하기로 했다.'
  state.digest = { ...state.digest, decisions: ['다시 검증하기로 함'] }
  await query()
  await index()
  edited = await read()
  assert.equal(edited.topics.at(-1).label, '품질')
  assert.deepEqual(edited.digest.decisions, ['다시 검증하기로 함'])

  meeting.tags = {}
  meeting.updatedAt = 'v3'
  const restored = await read()
  assert.deepEqual(
    restored.topics.map((x) => x.label),
    ['고객', '한빛전자', '배포 보류']
  )
})

test('a meeting read before vectors existed gets one without its tags being chosen again', async (t) => {
  const { state, meeting, query, index } = archiveFixture(t)
  meeting.title = '[한빛전자] 배포 점검'
  meeting.group = '한빛전자'
  meeting.summary = '배포를 보류하기로 했다.'
  await query()
  await index()
  const read = async () => (await query('', { ids: 'm1' })).entries.m1
  const { vector } = (await read()).doc
  assert.equal(Buffer.from(vector, 'base64').length, 512)
  // The group is left out: meetings with one customer are not all about one matter.
  assert.deepEqual(
    state.batches.filter((b) => b.texts[0].startsWith('배포 점검')).map((b) => b.texts),
    [['배포 점검\n배포 시점: 검증이 끝나야 함']]
  )

  delete state.cache.extracted.vector
  delete state.cache.document.vector
  const calls = state.topicCalls.length + state.digestCalls
  assert.equal((await read()).topicsPending, true)
  state.embeddingOutage = true
  await assert.rejects(index(), /Bedrock unavailable/)
  state.embeddingOutage = false
  await index()
  const restored = await read()
  assert.equal(restored.doc.vector, vector)
  assert.equal(restored.topicsPending, undefined)
  assert.equal(state.topicCalls.length + state.digestCalls, calls)

  // Unrelated edits keep it.
  meeting.updatedAt = 'v2'
  assert.equal((await read()).doc.vector, vector)
})

test('customers and events become tags beside the subject, spelled like the group they match', async (t) => {
  const { state, meeting, query, index } = archiveFixture(t)
  meeting.title = '[Confirmed] Hanbit - 배포 점검'
  meeting.summary = '배포를 보류하기로 했다.'
  state.others = [{ meetingId: 'm0', title: '킥오프', createdAt: '2026-11-01' }]
  state.archives = { m0: { meetingId: 'm0', userId: 'owner', document: { group: '한빛전자' } } }
  state.names = [
    { type: 'customer', name: 'Hanbit', words: ['한빛전자'] },
    { type: 'event', name: 'Cloud Day', words: ['클라우드 데이'] },
    { type: 'customer', name: 'AWS', words: [] },
  ]
  await query()
  await index()
  assert.match(state.topicCalls.at(-1), /제목: Hanbit - 배포 점검/)
  const { doc } = (await query('', { ids: 'm1' })).entries.m1
  assert.deepEqual(
    doc.topics.map((x) => x.label),
    ['고객', '한빛전자', 'Cloud Day', '배포 보류']
  )
  assert.deepEqual(
    state.cache.extracted.topics.map((x) => !!x.name),
    [true, true, false]
  )
})

test('an existing tag wins over a new one, and renamed tags stay renamed for later meetings', async (t) => {
  const { state, meeting, query, index, tags } = archiveFixture(t)
  meeting.summary = '배포를 보류하기로 했다.'
  const names = ['배포 일정', ...Array.from({ length: 10 }, (_, i) => `주제${i}`)]
  state.others = [{ meetingId: 'm0', title: '점검' }]
  state.archives = {
    m0: {
      meetingId: 'm0',
      userId: 'owner',
      topicsSource: 's',
      document: { group: '한빛전자', topics: [...names, '내부', '한빛전자'].map((label) => ({ key: label, label })) },
    },
  }
  state.topics = [
    { label: '배포 일정', aliases: ['배포를 보류'] },
    { label: '배포 보류', aliases: [] },
  ]
  await query()
  await index()
  const labels = async () =>
    (await query('', { ids: 'm1' })).entries.m1.doc.topics.map((x) => [x.label, x.messageId])
  assert.deepEqual(await labels(), [
    ['고객', undefined],
    ['배포 일정', 'a'],
  ])
  // Groups are offered to a meeting that names none; who it was with never is.
  assert.match(state.topicCalls.at(-1), /\d+\. 한빛전자\n/)
  assert.ok(!/\d+\. 내부\n/.test(state.topicCalls.at(-1)))

  const before = (await query('', { stamps: '1', q: '' })).stamps
  const calls = state.topicCalls.length
  const change = [{ from: '배포 일정', to: '출시 일정' }]
  assert.equal((await tags('PUT', { changes: change })).status, 200)
  assert.equal((await tags('PUT', { changes: [] })).status, 400)
  assert.deepEqual((await labels())[1], ['출시 일정', 'a'])
  assert.notDeepEqual((await query('', { stamps: '1', q: '' })).stamps, before)
  assert.equal(state.topicCalls.length, calls)

  // The next reading offers the current name, and an old name still lands on it.
  meeting.summary = '배포 일정을 다시 정했다.'
  state.topics = [{ label: '출시 일정', aliases: [] }]
  await query()
  await index()
  assert.match(state.topicCalls.at(-1), /1\. 출시 일정\n/)
  assert.ok(!state.topicCalls.at(-1).includes('. 배포 일정\n'))
  assert.equal((await labels())[1][0], '출시 일정')

  // A list set by hand is left alone.
  meeting.tags = { topics: ['배포 일정'] }
  meeting.updatedAt = 'v2'
  assert.deepEqual(
    (await labels()).map(([label]) => label),
    ['배포 일정']
  )
})

test('scattered tags are gathered on their own, sparing names the owner chose', async (t) => {
  const { state, meeting, query, index, tags } = archiveFixture(t)
  const names = Array.from({ length: 14 }, (_, i) => `로봇 데이터 ${i}`)
  const row = (labels, own) => ({
    userId: 'owner',
    topicsSource: 's',
    document: {
      topics: labels.map((label) => ({ key: label, label })),
      ...(own && { tags: { topics: labels } }),
    },
  })
  state.others = [{ meetingId: 'm0' }, { meetingId: 'm2' }]
  state.archives = {
    m0: {
      ...row([...names, 'Cloud Day']),
      extracted: { topics: [{ label: 'Cloud Day', name: true }] },
    },
    m2: row(['직접 단 태그'], true),
  }
  await tags('PUT', { changes: [{ from: '옛 이름', to: '로봇 데이터 1' }] })
  state.tidyPlan = {
    merge: [{ to: '로봇 데이터', from: names.slice(0, 13) }],
    drop: [names[13], '직접 단 태그', 'Cloud Day'],
  }
  state.topics = [{ label: '로봇 데이터', aliases: [] }]
  const read = async (summary) => {
    meeting.summary = summary
    await query()
    await index()
    return (await query('', { ids: 'm1' })).entries.m1.doc.topics.map((x) => x.label)
  }

  // An outage must not cost the meeting its tags, nor be retried at once.
  state.tidyOutage = true
  assert.ok((await read('첫 요약')).includes('로봇 데이터'))
  assert.equal(state.tidyCalls.length, 1)
  state.tidyOutage = false
  await read('둘째 요약')
  assert.equal(state.tidyCalls.length, 1)

  state.rules.tidyStartedAt = 0
  assert.deepEqual(await read('셋째 요약'), ['고객', '로봇 데이터'])
  assert.equal(state.tidyCalls.length, 2)
  assert.match(state.tidyCalls[1], /<keep>\n로봇 데이터 1\nCloud Day\n직접 단 태그\n<\/keep>/)
  // The meeting picks from the gathered list.
  assert.match(
    state.topicCalls.at(-1),
    /<tags>\n(\d+\. (로봇 데이터|로봇 데이터 1|직접 단 태그|Cloud Day)\n){4}<\/tags>/
  )
  const { rules } = (await tags('GET')).body
  assert.equal(rules['로봇데이터13'].to, '')
  assert.equal(rules['로봇데이터1'], undefined)
  assert.equal(rules['직접단태그'], undefined)

  // Nothing new has scattered, so later meetings do not tidy again.
  state.rules.tidyStartedAt = 0
  await read('넷째 요약')
  assert.equal(state.tidyCalls.length, 2)
})

test('a tidy plan uses each tag once and ignores numbers the model invented', async () => {
  let reply = ''
  const { parseTidyRequest, suggestTidyTags } = loadTypeScript('infra/lambda/archive/tidyTags.ts', {
    '@aws-sdk/client-bedrock-runtime': {
      ConverseStreamCommand,
      BedrockRuntimeClient: class {
        async send() {
          return {
            stream: (async function* () {
              for (const text of reply.match(/.{1,9}/gs))
                yield { contentBlockDelta: { delta: { text } } }
            })(),
          }
        }
      },
    },
  })
  const tags = ['피지컬 AI', 'Physical AI', '게이트웨이', 'KT', '예산'].map((name) => ({
    name,
    count: 1,
  }))
  const request = parseTidyRequest({ meetings: 5, tags, groups: ['한빛전자'] })
  reply =
    '결과: ' +
    JSON.stringify({
      merge: [
        { name: 'Physical AI', from: [1, 2, 99] },
        { name: '게이트웨이', from: [3] },
        { name: '', from: [5] },
      ],
      drop: [4, 1],
    })
  assert.deepEqual(await suggestTidyTags(request), {
    merge: [{ to: 'Physical AI', from: ['피지컬 AI'] }],
    drop: ['KT'],
  })
  reply = '정리할 수 없습니다'
  await assert.rejects(suggestTidyTags(request))
  for (const bad of [
    null,
    {},
    { meetings: 1, tags: [], groups: [] },
    { meetings: 1, tags: [{ name: 'a' }, { name: 'b' }], groups: [] },
  ])
    assert.equal(parseTidyRequest(bad), null)
})

test('archives written before topic extraction hide frequent words and are queued again', async (t) => {
  const { state, query, index } = archiveFixture(t)
  await query()
  await index()
  delete state.cache.topicsSource
  state.cache.vectorQueuedAt = 0
  state.cache.document.topics = [{ key: '이제', label: '이제' }]
  const page = await query()
  assert.deepEqual(page.results[0].topics, [])
  assert.equal(page.topicsPending, true)
  assert.ok(state.cache.vectorQueuedAt > 0)
  await index()
  assert.equal((await query()).results[0].topics[0].label, '배포 보류')
})

test('reject stale citations, purge deleted revisions, and prevent resurrection by old workers', async (t) => {
  const { state, index, query } = archiveFixture(t)
  await query()
  await index()
  state.messages[1].originalText = '수정된 발언'
  assert.deepEqual((await query(question)).results, [])
  state.cache = null
  await index()
  assert.equal(state.vectors.size, 0)
  await query()
  state.beforeIndexWrite = () => {
    state.cache = null
  }
  await index()
  assert.equal(state.vectors.size, 0)
})

test('embedding failures serve keyword results and a successful worker retry clears the error', async (t) => {
  const { state, index, query } = archiveFixture(t)
  await query()
  state.embeddingOutage = true
  await assert.rejects(index(), /Bedrock unavailable/)
  const degraded = await query('결제')
  assert.equal(degraded.semanticStatus, 'unavailable')
  assert.equal(degraded.results[0].meetingId, 'm1')
  state.embeddingOutage = false
  await index()
  assert.equal((await query(question)).semanticStatus, 'ready')
})
