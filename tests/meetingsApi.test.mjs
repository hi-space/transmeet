import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

const { outputText } = ts.transpileModule(
  readFileSync(new URL('../infra/lambda/meetings/index.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
)

class Command {
  constructor(input) {
    this.input = input
  }
}
class GetCommand extends Command {}
class PutCommand extends Command {}
class DeleteCommand extends Command {}
class DeleteObjectCommand extends Command {}
class CopyObjectCommand extends Command {}
class GetObjectCommand extends Command {}
class QueryCommand extends Command {}
class UpdateCommand extends Command {}
class BatchGetCommand extends Command {}
class BatchWriteCommand extends Command {}
class TransactWriteCommand extends Command {}

process.env.MEETINGS_TABLE = 'transmeet-meetings'
process.env.MESSAGES_TABLE = 'transmeet-messages'

const stored = [
  { meetingId: 'm1', sk: '2026-10-28T00:00:00Z#a', id: 'a', speaker: 's1', originalText: '안녕', translatedText: 'hi', detectedLanguage: 'ko', timestamp: '2026-10-28T00:00:00Z' },
  { meetingId: 'm1', sk: '2026-10-28T00:00:01Z#b', id: 'b', speaker: 's2', originalText: '네', translatedText: 'yes', detectedLanguage: 'ko', timestamp: '2026-10-28T00:00:01Z' },
]

function setup({ meetingItem, noteItems, transactionErrors = [], failBatch = false, updateError, queryGate, transactionError, existingNote, s3Error } = {}) {
  const sent = []
  const ddb = {
    async send(command) {
      sent.push(command)
      if (command instanceof GetCommand) {
        const table = command.input.TableName
        if (table === 'transmeet-meetings') return { Item: meetingItem }
        return { Item: existingNote }
      }
      if (command instanceof QueryCommand) {
        assert.equal(command.input.TableName, 'transmeet-messages')
        if (queryGate) await queryGate
        if (command.input.FilterExpression) return { Items: noteItems ?? [] }
        return { Items: stored.map((m) => ({ ...m })) }
      }
      if (command instanceof BatchWriteCommand) {
        if (failBatch) throw new Error('batch write failed')
        return {}
      }
      if (command instanceof UpdateCommand && updateError) throw updateError
      if (command instanceof TransactWriteCommand && transactionError) throw transactionError
      if (command instanceof TransactWriteCommand && transactionErrors.length) throw transactionErrors.shift()
      return {}
    },
  }
  const dependencies = {
    '@aws-sdk/client-dynamodb': { DynamoDBClient: class {} },
    '@aws-sdk/lib-dynamodb': {
      DynamoDBDocumentClient: { from: () => ddb },
      GetCommand, PutCommand, DeleteCommand, QueryCommand, UpdateCommand, BatchGetCommand, BatchWriteCommand, TransactWriteCommand,
    },
    '../../../src/lib/meetingTags': loadTypeScript('src/lib/meetingTags.ts'),
    '../../../src/lib/meetingTitle': loadTypeScript('src/lib/meetingTitle.ts'),
    '../../../src/lib/tagManagement': loadTypeScript('src/lib/tagManagement.ts'),
    '../shared/titlePrompt': loadTypeScript('infra/lambda/shared/titlePrompt.ts'),
    '@aws-sdk/client-bedrock-runtime': { BedrockRuntimeClient: class {}, ConverseCommand: Command },
    '@aws-sdk/client-s3': {
      S3Client: class {
        async send(command) {
          sent.push(command)
          const error = s3Error?.(command)
          if (error) throw error
          return { Body: { transformToString: async () => `<p>${command.input.Key}</p>` } }
        }
      },
      CopyObjectCommand, GetObjectCommand,
      DeleteObjectCommand,  DeleteObjectsCommand: Command, ListObjectsV2Command: Command,
    },
    crypto: { randomUUID: () => 'new-meeting' },
    '../../../src/lib/summaryStyles': loadTypeScript('src/lib/summaryStyles.ts'),
    '../../../src/lib/pageStyles': loadTypeScript('src/lib/pageStyles.ts'),
  }
  dependencies['../shared/owner'] = loadTypeScript('infra/lambda/shared/owner.ts', {
    '@aws-sdk/lib-dynamodb': { GetCommand },
  })
  dependencies['../shared/messages'] = loadTypeScript('infra/lambda/shared/messages.ts', {
    '@aws-sdk/lib-dynamodb': { QueryCommand, BatchWriteCommand },
  })
  const exports = {}
  new Function('require', 'exports', outputText)((name) => {
    assert.ok(name in dependencies, `Unexpected import: ${name}`)
    return dependencies[name]
  }, exports)
  const requestContext = { authorizer: { claims: { sub: 'user-1' } } }
  const call = (httpMethod, resource, extra = {}) =>
    exports.handler({
      httpMethod,
      resource,
      requestContext,
      pathParameters: resource.includes('{id}') ? { id: 'm1' } : null,
      ...extra,
    })
  return { sent, call }
}

const ownedMeeting = () => ({ meetingId: 'm1', userId: 'user-1', title: 't', messages: [{ id: 'legacy' }] })

const noteInput = { id: 'b9c49c39-9251-49ca-b740-9da532bd88e9', text: '  답변 없이 기록  ', timestamp: '2026-11-21T10:00:00.000Z' }

test('plain note is persisted atomically without translation or AI calls', async () => {
  const { call, sent } = setup({ meetingItem: ownedMeeting() })
  const res = await call('POST', '/meetings/{id}/messages', { body: JSON.stringify(noteInput) })
  assert.equal(res.statusCode, 201)
  const note = JSON.parse(res.body)
  assert.equal(note.noteOnly, true)
  assert.equal(note.originalText, '답변 없이 기록')
  assert.equal(note.translatedText, '')
  assert.equal(note.speaker, 'me')
  const transaction = sent.find(c => c instanceof TransactWriteCommand).input
  assert.equal(transaction.TransactItems[0].Put.Item.id, noteInput.id)
  assert.match(transaction.TransactItems[0].Put.ConditionExpression, /attribute_not_exists/)
  assert.match(transaction.TransactItems[1].Update.ConditionExpression, /userId/)
  assert.deepEqual(sent.map(c => c.constructor.name), ['GetCommand', 'TransactWriteCommand'])
})

test('plain notes reject invalid input and unowned meetings before writing', async () => {
  for (const input of [{ ...noteInput, text: ' ' }, { ...noteInput, id: '../bad' },
    { ...noteInput, timestamp: 'invalid' }, { ...noteInput, text: 'x'.repeat(10001) }]) {
    const { call, sent } = setup({ meetingItem: ownedMeeting() })
    assert.equal((await call('POST', '/meetings/{id}/messages', { body: JSON.stringify(input) })).statusCode, 400)
    assert.ok(!sent.some(c => c instanceof TransactWriteCommand))
  }
  const { call, sent } = setup({ meetingItem: { ...ownedMeeting(), userId: 'someone-else' } })
  assert.equal((await call('POST', '/meetings/{id}/messages', { body: JSON.stringify(noteInput) })).statusCode, 404)
  assert.ok(!sent.some(c => c instanceof TransactWriteCommand))
})

test('plain note retries return the saved note without incrementing its count again', async () => {
  const transactionError = Object.assign(new Error('duplicate'), { name: 'TransactionCanceledException' })
  const existingNote = { id: noteInput.id, timestamp: noteInput.timestamp, originalText: noteInput.text.trim(), noteOnly: true, speaker: 'me', translatedText: '' }
  const { call, sent } = setup({ meetingItem: ownedMeeting(), transactionError, existingNote })
  const res = await call('POST', '/meetings/{id}/messages', { body: JSON.stringify(noteInput) })
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).id, noteInput.id)
  assert.equal(sent.filter(c => c instanceof TransactWriteCommand).length, 1)
})

const NOTE = '/meetings/{id}/messages/{messageId}'
const noteKey = { meetingId: 'm1', sk: '2026-11-21T10:00:00.000Z#n1' }
const notePath = (extra = {}) => ({ pathParameters: { id: 'm1', messageId: 'n1' }, ...extra })
const cancelled = (code) =>
  Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'None' }, { Code: code }] })

test('editing a note replaces its text and drops the stale translation', async () => {
  const { call, sent } = setup({ meetingItem: ownedMeeting(), noteItems: [noteKey] })
  const res = await call('PUT', NOTE, notePath({ body: JSON.stringify({ text: ' 고친 메모 ' }) }))
  assert.equal(res.statusCode, 200)
  assert.ok(JSON.parse(res.body).editedAt)
  assert.match(sent.find((c) => c instanceof UpdateCommand).input.UpdateExpression, /REMOVE qaResponse, qaSources/)
  const query = sent.find((c) => c instanceof QueryCommand).input
  assert.match(query.FilterExpression, /speaker = :me/)
  assert.equal(query.ExpressionAttributeValues[':id'], 'n1')
  const update = sent.find((c) => c instanceof UpdateCommand).input
  assert.deepEqual(update.Key, noteKey)
  assert.equal(update.ExpressionAttributeValues[':text'], '고친 메모')
  assert.match(update.UpdateExpression, /translatedText = :empty/)
})

test('note edits reject blank text, missing notes and other users', async () => {
  const blank = setup({ meetingItem: ownedMeeting(), noteItems: [noteKey] })
  assert.equal((await blank.call('PUT', NOTE, notePath({ body: '{"text":" "}' }))).statusCode, 400)
  const missing = setup({ meetingItem: ownedMeeting() })
  assert.equal((await missing.call('PUT', NOTE, notePath({ body: '{"text":"a"}' }))).statusCode, 404)
  const other = setup({ meetingItem: { ...ownedMeeting(), userId: 'someone-else' }, noteItems: [noteKey] })
  assert.equal((await other.call('PUT', NOTE, notePath({ body: '{"text":"a"}' }))).statusCode, 404)
  assert.equal((await other.call('DELETE', NOTE, notePath())).statusCode, 404)
  for (const { sent } of [blank, missing, other])
    assert.ok(!sent.some((c) => c instanceof UpdateCommand || c instanceof TransactWriteCommand))
})

test('deleting a note removes only that note and lowers the count', async () => {
  const { call, sent } = setup({
    meetingItem: ownedMeeting(), noteItems: [noteKey], transactionErrors: [cancelled('TransactionConflict')],
  })
  assert.equal((await call('DELETE', NOTE, notePath())).statusCode, 204)
  const transactions = sent.filter((c) => c instanceof TransactWriteCommand)
  assert.equal(transactions.length, 2) // 녹음 중 충돌은 다시 보낸다
  const [remove, count] = transactions[1].input.TransactItems
  assert.deepEqual(remove.Delete.Key, noteKey)
  assert.equal(count.Update.ExpressionAttributeValues[':minusOne'], -1)
  assert.ok(!sent.some((c) => c instanceof DeleteCommand || c instanceof BatchWriteCommand))
})

test('deleting an already deleted note succeeds and never deletes the meeting', async () => {
  const { call, sent } = setup({ meetingItem: ownedMeeting() })
  assert.equal((await call('DELETE', NOTE, notePath())).statusCode, 204)
  assert.equal((await call('DELETE', '/meetings/{id}/unknown', notePath())).statusCode, 404)
  assert.ok(!sent.some((c) => c instanceof DeleteCommand || c instanceof BatchWriteCommand || c instanceof TransactWriteCommand))
})

test('GET /meetings/{id} attaches messages from the messages table', async () => {
  const { call } = setup({ meetingItem: ownedMeeting() })
  const res = await call('GET', '/meetings/{id}')
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['Cache-Control'], 'private, no-store')
  const body = JSON.parse(res.body)
  assert.deepEqual(body.messages.map((m) => m.id), ['a', 'b'])
  assert.ok(!('sk' in body.messages[0]))
  assert.ok(!body.messages.some((m) => m.id === 'legacy'))
})

test('POST /meetings stores no messages attribute', async () => {
  const { call, sent } = setup()
  const res = await call('POST', '/meetings', { body: JSON.stringify({ title: '새 회의' }) })
  assert.equal(res.statusCode, 201)
  const put = sent.find((c) => c instanceof PutCommand)
  assert.ok(!('messages' in put.input.Item))
  const body = JSON.parse(res.body)
  assert.deepEqual(body.messages, [])
  assert.equal(body.messageCount, 0)
})

test('deleting a meeting also removes its archive record in the final transaction', async (t) => {
  const previous = process.env.ARCHIVE_TABLE
  process.env.ARCHIVE_TABLE = 'archive'
  t.after(() => {
    if (previous === undefined) delete process.env.ARCHIVE_TABLE
    else process.env.ARCHIVE_TABLE = previous
  })
  const { call, sent } = setup({ meetingItem: ownedMeeting() })
  const res = await call('DELETE', '/meetings/{id}')
  assert.equal(res.statusCode, 204)
  const last = sent.at(-1)
  assert.ok(last instanceof TransactWriteCommand)
  assert.deepEqual(last.input.TransactItems.map((op) => op.Delete), [
    { TableName: 'transmeet-meetings', Key: { meetingId: 'm1' } },
    { TableName: 'archive', Key: { meetingId: 'm1' } },
  ])
})

test('DELETE deletes messages before the meeting item', async () => {
  const { call, sent } = setup({ meetingItem: ownedMeeting() })
  const res = await call('DELETE', '/meetings/{id}')
  assert.equal(res.statusCode, 204)
  const lastBatch = sent.map((c, i) => (c instanceof BatchWriteCommand ? i : -1)).filter((i) => i >= 0).pop()
  const meetingDelete = sent.findIndex(
    (c) => c instanceof DeleteCommand && c.input.TableName === 'transmeet-meetings'
  )
  assert.ok(lastBatch >= 0 && meetingDelete >= 0)
  assert.ok(lastBatch < meetingDelete)
  // 지울 키는 메시지 테이블에서 읽고, 같은 테이블에 BatchWrite 한다
  const keyQuery = sent.find((c) => c instanceof QueryCommand && c.input.ProjectionExpression === 'meetingId, sk')
  assert.equal(keyQuery?.input.TableName, 'transmeet-messages')
  assert.deepEqual(Object.keys(sent[lastBatch].input.RequestItems), ['transmeet-messages'])
})

test('DELETE removes both the brief and the full meeting page', async () => {
  process.env.PAGES_BUCKET = 'pages'
  try {
    const { call, sent } = setup({ meetingItem: ownedMeeting(), existingNote: { meetingId: 'm1', pageId: 'pg' } })
    assert.equal((await call('DELETE', '/meetings/{id}')).statusCode, 204)
    const keys = sent.filter((c) => c instanceof DeleteObjectCommand && c.input.Bucket === 'pages').map((c) => c.input.Key)
    assert.deepEqual(keys, ['p/m1/pg-full.html', 'p/m1/pg.html', 'drafts/m1/pg-full.html', 'drafts/m1/pg.html'])
  } finally {
    delete process.env.PAGES_BUCKET
  }
})

test('DELETE keeps the meeting when message deletion fails', async () => {
  const { call, sent } = setup({ meetingItem: ownedMeeting(), failBatch: true })
  const res = await call('DELETE', '/meetings/{id}')
  assert.equal(res.statusCode, 500)
  assert.ok(!sent.some((c) => c instanceof DeleteCommand && c.input.TableName === 'transmeet-meetings'))
  const keyQuery = sent.find((c) => c instanceof QueryCommand && c.input.ProjectionExpression === 'meetingId, sk')
  assert.equal(keyQuery?.input.TableName, 'transmeet-messages')
})

const conditionFailed = () => Object.assign(new Error('The conditional request failed'), {
  name: 'ConditionalCheckFailedException',
})

test('PUT /meetings/{id}/title only updates an existing meeting', async () => {
  const { call, sent } = setup({ meetingItem: ownedMeeting() })
  const res = await call('PUT', '/meetings/{id}/title', { body: JSON.stringify({ title: '새 제목' }) })
  assert.equal(res.statusCode, 200)
  const update = sent.find((c) => c instanceof UpdateCommand)
  assert.equal(update.input.UpdateExpression, 'SET title = :t, updatedAt = :u')
  assert.equal(update.input.ConditionExpression, 'attribute_exists(meetingId)')
})

test('PUT /meetings/{id}/title saves a chosen group with the title, and an empty one as none', async () => {
  for (const [group, saved] of [['[한빛  전자]', '한빛 전자'], ['', '']]) {
    const { call, sent } = setup({ meetingItem: ownedMeeting() })
    const res = await call('PUT', '/meetings/{id}/title', { body: JSON.stringify({ title: '착수', group }) })
    assert.deepEqual(JSON.parse(res.body), { title: '착수', meetingId: 'm1', group: saved })
    const { input } = sent.find((c) => c instanceof UpdateCommand)
    assert.equal(input.UpdateExpression, 'SET title = :t, updatedAt = :u, #group = :group')
    assert.deepEqual(input.ExpressionAttributeNames, { '#group': 'group' })
    assert.equal(input.ExpressionAttributeValues[':group'], saved)
  }
  const { call, sent } = setup({ meetingItem: ownedMeeting() })
  const res = await call('PUT', '/meetings/{id}/title', { body: JSON.stringify({ title: '착수', group: 1 }) })
  assert.equal(res.statusCode, 400)
  assert.ok(!sent.some((c) => c instanceof UpdateCommand))
})

test('PUT /meetings/{id}/title with only a group leaves the stored title alone', async () => {
  const { call, sent } = setup({ meetingItem: ownedMeeting() })
  const res = await call('PUT', '/meetings/{id}/title', { body: JSON.stringify({ group: '한빛전자' }) })
  assert.deepEqual(JSON.parse(res.body), { meetingId: 'm1', group: '한빛전자' })
  const { input } = sent.find((c) => c instanceof UpdateCommand)
  assert.equal(input.UpdateExpression, 'SET updatedAt = :u, #group = :group')
  assert.ok(!(':t' in input.ExpressionAttributeValues))
  for (const body of [{}, { title: ' ', group: '한빛전자' }])
    assert.equal((await call('PUT', '/meetings/{id}/title', { body: JSON.stringify(body) })).statusCode, 400)
})

test('PUT /meetings/{id}/title returns 404 when the meeting was deleted meanwhile', async () => {
  const { call } = setup({ meetingItem: ownedMeeting(), updateError: conditionFailed() })
  const res = await call('PUT', '/meetings/{id}/title', { body: JSON.stringify({ title: '새 제목' }) })
  assert.equal(res.statusCode, 404)
  assert.deepEqual(JSON.parse(res.body), { error: 'Meeting not found' })
})

test('PUT /meetings/{id}/summary-style maps a failed condition to 404', async () => {
  const { call, sent } = setup({ meetingItem: ownedMeeting(), updateError: conditionFailed() })
  const res = await call('PUT', '/meetings/{id}/summary-style', { body: JSON.stringify({ summaryStyle: 'report' }) })
  assert.equal(res.statusCode, 404)
  const update = sent.find((c) => c instanceof UpdateCommand)
  assert.equal(update.input.ConditionExpression, 'attribute_exists(meetingId) AND userId = :uid')
})

test('PUT /meetings/{id}/page-style saves only known styles', async () => {
  const { call, sent } = setup({ meetingItem: ownedMeeting() })
  const put = (pageStyle) => call('PUT', '/meetings/{id}/page-style', { body: JSON.stringify({ pageStyle }) })
  assert.equal((await put('poster')).statusCode, 400)
  assert.ok(!sent.some((c) => c instanceof UpdateCommand))
  const res = await put('business')
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).pageStyle, 'business')
  const update = sent.find((c) => c instanceof UpdateCommand)
  assert.equal(update.input.UpdateExpression, 'SET pageStyle = :style')
  assert.equal(update.input.ConditionExpression, 'attribute_exists(meetingId) AND userId = :uid')
})

test('PUT /meetings/{id}/tags cleans and saves only valid tags of an owned meeting', async () => {
  const { call, sent } = setup({ meetingItem: ownedMeeting() })
  const put = (tags) => call('PUT', '/meetings/{id}/tags', { body: JSON.stringify({ tags }) })
  for (const bad of [undefined, [], { topics: 'x' }, { topics: [1] }, { topics: Array(9).fill('a') }])
    assert.equal((await put(bad)).statusCode, 400)
  assert.ok(!sent.some((c) => c instanceof UpdateCommand))
  const res = await put({ topics: [' AI  게이트웨이 ', 'ai 게이트웨이', '[예산]', ' '] })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.body).tags, { topics: ['AI 게이트웨이', '예산'] })
  const update = sent.find((c) => c instanceof UpdateCommand)
  assert.equal(update.input.UpdateExpression, 'SET tags = :tags, updatedAt = :u')
  assert.equal(update.input.ConditionExpression, 'attribute_exists(meetingId) AND userId = :uid')
  assert.deepEqual(JSON.parse((await put({})).body).tags, {})
  const other = setup({ meetingItem: { ...ownedMeeting(), userId: 'someone-else' } })
  assert.equal((await other.call('PUT', '/meetings/{id}/tags', { body: '{"tags":{}}' })).statusCode, 404)
})

test('GET /meetings/{id} reads the meeting item once (ownership check folded in)', async () => {
  const { call, sent } = setup({ meetingItem: ownedMeeting() })
  const res = await call('GET', '/meetings/{id}')
  assert.equal(res.statusCode, 200)
  const meetingGets = sent.filter(
    (c) => c instanceof GetCommand && c.input.TableName === 'transmeet-meetings'
  )
  assert.equal(meetingGets.length, 1)
})

test("GET /meetings/{id} hides another user's meeting as 404", async () => {
  const { call, sent } = setup({ meetingItem: { ...ownedMeeting(), userId: 'someone-else' } })
  const res = await call('GET', '/meetings/{id}')
  assert.equal(res.statusCode, 404)
  assert.ok(!sent.some((c) => c instanceof QueryCommand), 'must not read messages of a foreign meeting')
})

test('GET /meetings/{id} loads messages and page in parallel', async () => {
  let release
  const queryGate = new Promise((resolve) => { release = resolve })
  const { call, sent } = setup({ meetingItem: ownedMeeting(), queryGate })
  const pending = call('GET', '/meetings/{id}')
  // 메시지 Query 가 끝나지 않은 동안에도 페이지 Get 이 이미 나가 있어야 한다.
  await new Promise((resolve) => setTimeout(resolve, 10))
  const pageSent = sent.some((c) => c instanceof GetCommand && c.input.TableName === 'transmeet-pages')
  release()
  const res = await pending
  assert.equal(res.statusCode, 200)
  assert.ok(pageSent, 'page read should not wait for messages')
})

test("a GET sub-route still runs the ownership check for another user's meeting", async () => {
  const { call, sent } = setup({ meetingItem: { ...ownedMeeting(), userId: 'someone-else' } })
  const res = await call('GET', '/meetings/{id}/future-sub-route')
  assert.equal(res.statusCode, 404)
  assert.ok(!sent.some((c) => c instanceof QueryCommand))
})

test('GET /meetings/{id}?messages=0 returns the meeting without reading messages', async () => {
  const { call, sent } = setup({ meetingItem: { ...ownedMeeting(), summary: '요약' } })
  const res = await call('GET', '/meetings/{id}', { queryStringParameters: { messages: '0' } })
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.summary, '요약')
  assert.ok(!('messages' in body), 'messages must be omitted so the client knows they are not loaded')
  assert.ok(!sent.some((c) => c instanceof QueryCommand))
})

test('GET /meetings/{id}/messages returns only the conversation', async () => {
  const { call } = setup({ meetingItem: ownedMeeting() })
  const res = await call('GET', '/meetings/{id}/messages')
  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.body)
  assert.deepEqual(body.messages.map((m) => m.id), ['a', 'b'])
  assert.ok(!('title' in body))
})

test("GET /meetings/{id}/messages hides another user's conversation as 404", async () => {
  const { call, sent } = setup({ meetingItem: { ...ownedMeeting(), userId: 'someone-else' } })
  const res = await call('GET', '/meetings/{id}/messages')
  assert.equal(res.statusCode, 404)
  assert.ok(!sent.some((c) => c instanceof QueryCommand))
})

test('device translation fills only an owned, pending device subtitle and preserves its identity', async () => {
  const route = '/meetings/{id}/messages'
  const input = {id: 'stt-1', timestamp: '2026-12-20T01:00:00.123456+00:00', text: '금요일에 가능해요.'}
  const {call, sent} = setup({meetingItem: ownedMeeting()})
  assert.equal((await call('PUT', route, { body: JSON.stringify(input) })).statusCode, 200)
  const update = sent.find(c => c instanceof UpdateCommand).input
  assert.equal(update.Key.sk, input.timestamp + '#' + input.id)
  assert.match(update.ConditionExpression, /translationEngine = :device/)
  assert.match(update.ConditionExpression, /translatedText = :empty OR translatedText = :text/)
  assert.equal(update.ExpressionAttributeValues[':text'], input.text)
  const other = setup({meetingItem: {...ownedMeeting(),userId:'another-user'}})
  assert.equal((await other.call('PUT', route, {body: JSON.stringify(input)})).statusCode, 404)
  assert.ok(!other.sent.some(c => c instanceof UpdateCommand))
})

const pageRecord = (extra) => ({ meetingId: 'm1', pageId: 'pg', url: 'https://x/p/m1/pg.html', fullUrl: 'https://x/p/m1/pg-full.html', ...extra })
const pageCall = (record, options = {}) => {
  process.env.PAGES_BUCKET = 'pages'
  const app = setup({ meetingItem: ownedMeeting(), existingNote: record, ...options })
  const keys = (type) => app.sent.filter((c) => c instanceof type).map((c) => c.input.Key)
  return { ...app, keys, share: (shared, pageId = 'pg') => app.call('PUT', '/meetings/{id}/page', { body: JSON.stringify({ shared, pageId }) }) }
}

test('GET page returns the private copy to its owner, and the public copy of pages made before privacy', async () => {
  const read = async (record, query) => {
    const res = await pageCall(record).call('GET', '/meetings/{id}/page', { queryStringParameters: query })
    return res.statusCode === 200 ? JSON.parse(res.body).html : res.statusCode
  }
  assert.equal(await read(pageRecord({ shared: false }), { pageId: 'pg' }), '<p>drafts/m1/pg.html</p>')
  assert.equal(await read(pageRecord({ shared: false }), { version: 'full' }), '<p>drafts/m1/pg-full.html</p>')
  assert.equal(await read(pageRecord(), null), '<p>p/m1/pg.html</p>')
  assert.equal(await read(pageRecord({ fullUrl: undefined }), { version: 'full' }), '<p>p/m1/pg.html</p>')
  assert.equal(await read(pageRecord(), { pageId: 'older' }), 404)
  assert.equal(await read(undefined, null), 404)
})

test("another user can neither read nor share someone's page", async () => {
  const { call, share, sent } = pageCall(pageRecord({ shared: false }), { meetingItem: { meetingId: 'm1', userId: 'other' } })
  assert.equal((await call('GET', '/meetings/{id}/page')).statusCode, 404)
  assert.equal((await share(true)).statusCode, 404)
  assert.deepEqual([...new Set(sent.map((c) => c.constructor.name))], ['GetCommand'])
})

test('sharing publishes both files, and stopping removes them from the public path', async () => {
  const on = pageCall(pageRecord({ shared: false }))
  const res = await on.share(true)
  assert.equal(JSON.parse(res.body).page.shared, true)
  assert.deepEqual(on.keys(CopyObjectCommand), ['p/m1/pg-full.html', 'p/m1/pg.html'])
  assert.deepEqual(on.keys(DeleteObjectCommand), [])
  const saved = on.sent.find((c) => c instanceof UpdateCommand).input
  assert.match(saved.UpdateExpression, /SET #shared = /) // shared 는 예약어라 그대로 쓰면 거절된다
  assert.equal(saved.ExpressionAttributeNames['#shared'], 'shared')

  // 비공개가 생기기 전 페이지는 원본을 남기고 링크만 끊는다
  const off = pageCall(pageRecord())
  assert.equal(JSON.parse((await off.share(false)).body).page.shared, false)
  assert.deepEqual(off.keys(CopyObjectCommand), ['drafts/m1/pg-full.html', 'drafts/m1/pg.html'])
  assert.deepEqual(off.keys(DeleteObjectCommand), ['p/m1/pg-full.html', 'p/m1/pg.html'])
})

test('a failed or outdated share leaves nothing public', async () => {
  const copyFails = pageCall(pageRecord({ shared: false }), {
    s3Error: (c) => c instanceof CopyObjectCommand && c.input.Key === 'p/m1/pg.html' && new Error('s3'),
  })
  assert.equal((await copyFails.share(true)).statusCode, 500)
  assert.deepEqual(copyFails.keys(DeleteObjectCommand), ['p/m1/pg-full.html', 'p/m1/pg.html'])
  assert.ok(!copyFails.sent.some((c) => c instanceof UpdateCommand))

  const replaced = pageCall(pageRecord({ shared: false }), {
    updateError: Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }),
  })
  assert.equal((await replaced.share(true)).statusCode, 409)
  assert.deepEqual(replaced.keys(DeleteObjectCommand), ['p/m1/pg-full.html', 'p/m1/pg.html'])

  const other = pageCall(pageRecord({ shared: false }))
  assert.equal((await other.share(true, 'older')).statusCode, 409)
  assert.equal((await other.share('yes')).statusCode, 400)
  assert.deepEqual(other.keys(CopyObjectCommand), [])
})

test('unsharing reports failure while the link still opens, and can be retried', async () => {
  const stuck = pageCall(pageRecord(), { s3Error: (c) => c instanceof DeleteObjectCommand && new Error('s3') })
  assert.equal((await stuck.share(false)).statusCode, 500)
  assert.ok(!stuck.sent.some((c) => c instanceof UpdateCommand))

  const retry = pageCall(pageRecord({ shared: true }), {
    s3Error: (c) => c instanceof CopyObjectCommand && Object.assign(new Error('gone'), { name: 'NoSuchKey' }),
  })
  assert.equal((await retry.share(false)).statusCode, 200)
  assert.deepEqual(retry.keys(DeleteObjectCommand), ['p/m1/pg-full.html', 'p/m1/pg.html'])
})

test('unsharing always clears the public path, even when the record already says private', async () => {
  const app = pageCall(pageRecord({ shared: false }), {
    s3Error: (c) => c instanceof CopyObjectCommand && Object.assign(new Error('gone'), { name: 'NoSuchKey' }),
  })
  assert.equal((await app.share(false)).statusCode, 200)
  assert.deepEqual(app.keys(DeleteObjectCommand), ['p/m1/pg-full.html', 'p/m1/pg.html'])
  const read = app.sent.find((c) => c instanceof GetCommand && c.input.TableName === 'transmeet-pages')
  assert.equal(read.input.ConsistentRead, true)
})
