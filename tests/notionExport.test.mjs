import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

// Markdown 파서는 Lambda 의존성이다: cd infra && npm ci
const infra = createRequire(new URL('../infra/package.json', import.meta.url))
const markdown = Object.fromEntries(
  ['mdast-util-from-markdown', 'mdast-util-gfm', 'micromark-extension-gfm'].map((name) => [
    name,
    infra(name),
  ])
)
const { markdownToBlocks, toggle, countBlocks } = loadTypeScript(
  'infra/lambda/notion/blocks.ts',
  markdown
)
const { createNotion } = loadTypeScript('infra/lambda/notion/client.ts')
const { parseNotionLink } = loadTypeScript('infra/lambda/notion/target.ts')

const PAGE = '11111111-1111-4111-8111-111111111111'
const TOGGLE = '22222222-2222-4222-8222-222222222222'
const TEXT = '33333333-3333-4333-8333-333333333333'
const TOKEN = 'ntn_abcdefghijklmnopqrstuvwxyz1234'
const reply = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers })

/** 공식 문서의 제한을 어기면 400 을 돌려주는 Notion. */
function fakeNotion() {
  const blocks = new Map()
  const calls = []
  let next = 0
  const add = (id, type, parentId, body = {}) => {
    const parent = !parentId
      ? { type: 'workspace', workspace: true }
      : blocks.get(parentId).type === 'child_page'
        ? { type: 'page_id', page_id: parentId }
        : { type: 'block_id', block_id: parentId }
    blocks.set(id, { id, type, parent, in_trash: false, [type]: body, kids: [] })
    return id
  }
  add(PAGE, 'child_page', null, { title: '팀 회의록' })
  for (const [id, type, name] of [
    [TOGGLE, 'toggle', '2026년'],
    [TEXT, 'paragraph', '메모'],
  ]) {
    add(id, type, PAGE, { rich_text: [{ plain_text: name }] })
    blocks.get(PAGE).kids.push(id)
  }
  const invalid = (children) => {
    let total = 0
    const visit = (items, depth) => {
      if (items.length > 100) return '100 children'
      for (const item of items) {
        total += 1
        const body = item[item.type]
        for (const text of [body.rich_text ?? [], ...(body.cells ?? [])]) {
          if (text.length > 100) return '100 rich texts'
          if (text.some((part) => part.text.content.length > 2000)) return '2000 characters'
        }
        if (item.type === 'table' && !body.children?.length) return 'empty table'
        if (body.children && depth === 2) return 'nesting'
        const error = body.children && visit(body.children, depth + 1)
        if (error) return error
      }
      return total > 1000 ? '1000 blocks' : ''
    }
    return visit(children, 0)
  }
  const insert = (parentId, items) =>
    items.map((item) => {
      const { children = [], ...body } = item[item.type]
      const id = add(
        `${String(++next).padStart(8, '0')}-0000-4000-8000-000000000000`,
        item.type,
        parentId,
        body
      )
      blocks.get(id).kids = insert(id, children)
      return id
    })
  const api = {
    blocks,
    calls,
    intercept: undefined,
    fetch: async (url, { method, headers, body }) => {
      const path = url.replace('https://api.notion.com/v1', '')
      const input = body && JSON.parse(body)
      calls.push({ method, path, input })
      const custom = api.intercept?.(method, path, input)
      if (custom) return custom
      if (headers.Authorization !== `Bearer ${TOKEN}`) return reply(401, { code: 'unauthorized' })
      if (body && Buffer.byteLength(body) > 500_000) return reply(400, { code: 'validation_error' })
      if (path === '/users/me') return reply(200, { bot: { workspace_name: '우리 팀' } })
      if (path === '/pages') {
        const [id] = insert(input.parent.page_id, [
          {
            type: 'child_page',
            child_page: { title: input.properties.title.title[0].text.content },
          },
        ])
        blocks.get(input.parent.page_id).kids.push(id)
        return reply(200, { id, url: `https://www.notion.so/${id}` })
      }
      const block = blocks.get(path.split('/')[2])
      if (!block) return reply(404, { code: 'object_not_found' })
      if (method === 'DELETE') block.in_trash = true
      if (method !== 'PATCH') return reply(200, block)
      const message = invalid(input.children)
      if (message) return reply(400, { code: 'validation_error', message })
      const ids = insert(block.id, input.children)
      const at =
        input.position.type === 'end'
          ? block.kids.length
          : block.kids.indexOf(input.position.after_block.id) + 1
      block.kids.splice(at, 0, ...ids)
      return reply(200, { results: ids.map((id) => ({ id })) })
    },
  }
  api.text = (id) =>
    (blocks.get(id)[blocks.get(id).type].rich_text ?? [])
      .map((part) => part.text?.content ?? part.plain_text)
      .join('')
  api.live = (id) => blocks.get(id).kids.filter((kid) => !blocks.get(kid).in_trash)
  return api
}
const quick = (server, options = {}) =>
  createNotion(TOKEN, { fetch: server.fetch, sleep: async () => {}, ...options })

test('markdown keeps its structure as Notion blocks', () => {
  const blocks = markdownToBlocks(
    [
      '## 요약',
      '- **결론:** 출시 연기\n  - 근거 하나\n    - 세부',
      '1. 첫째',
      '- [x] 끝남',
      '> **화자 1** 번역\n> _원문_',
      '| 이름 | 값 |\n| --- | --- |\n| a | b |',
      '|  |  |\n| --- | --- |\n| 머리글 없음 | b |',
      '```mermaid\ngraph TD\n```',
      '---',
      '[링크](https://example.com) [내부](/p/1) `코드`',
    ].join('\n\n')
  )
  assert.deepEqual(
    blocks.map((block) => block.type),
    [
      'heading_2',
      'bulleted_list_item',
      'numbered_list_item',
      'to_do',
      'quote',
      'table',
      'table',
      'code',
      'divider',
      'paragraph',
    ]
  )
  assert.equal(blocks[1].children[0].children[0].body.rich_text[0].text.content, '세부')
  assert.deepEqual(blocks[1].body.rich_text[0].annotations, { bold: true })
  assert.equal(blocks[3].body.checked, true)
  assert.equal(blocks[5].body.has_column_header, true)
  assert.deepEqual([blocks[6].body.has_column_header, blocks[6].children.length], [false, 1])
  const links = blocks[9].body.rich_text.filter((part) => part.text.link)
  assert.deepEqual(
    links.map((part) => part.text.content),
    ['링크']
  )
})

test('bold next to Korean particles is recognised, long text is split without breaking emoji', () => {
  const [bold] = markdownToBlocks('**"결론"**은 이렇습니다')
  assert.deepEqual(
    bold.body.rich_text.map((part) => [part.text.content, !!part.annotations?.bold]),
    [
      ['"결론"', true],
      ['은 이렇습니다', false],
    ]
  )
  const source = `${'가'.repeat(1999)}😀${'나'.repeat(2500)}`
  const [long] = markdownToBlocks(source)
  const parts = long.body.rich_text.map((part) => part.text.content)
  assert.ok(parts.every((part) => part.length <= 2000 && part.isWellFormed()))
  assert.equal(parts.join(''), source)
})

test('links resolve to the block, the peeked page, or the page', () => {
  const id = PAGE.replaceAll('-', '')
  const block = TEXT.replaceAll('-', '')
  assert.equal(parseNotionLink(`https://www.notion.so/team/회의-${id}?pvs=4`), PAGE)
  assert.equal(parseNotionLink(`https://www.notion.so/team/A-${id}?pvs=4#${block}`), TEXT)
  assert.equal(parseNotionLink(`https://www.notion.so/${block}?v=${block}&p=${id}`), PAGE)
  assert.equal(parseNotionLink(`https://app.notion.com/p/${PAGE}/`), PAGE)
  assert.equal(parseNotionLink(`https://notion.so.example.com/${id}`), undefined)
  assert.equal(parseNotionLink('https://www.notion.so/team/no-id'), undefined)
  assert.equal(parseNotionLink('hello'), undefined)
})

test('a long meeting is written completely, in order, within every request limit', async () => {
  const server = fakeNotion()
  const lines = Array.from(
    { length: 1234 },
    (_, i) => `- **10:05** 발언 ${i} ${'가'.repeat(i % 7 ? 40 : 1500)}\n  번역 ${i}`
  )
  const rows = Array.from({ length: 250 }, (_, i) => `| ${i} | 값 |`)
  const nested = Array.from(
    { length: 130 },
    (_, i) => `  - 근거 ${i}\n    - 세부 ${i}\n      - 더 ${i}`
  )
  const blocks = [
    ...markdownToBlocks(
      `## 요약\n\n- 결론\n${nested.join('\n')}\n- 마지막\n\n| 번호 | 값 |\n| --- | --- |\n${rows.join('\n')}`
    ),
    toggle('전체 대화', markdownToBlocks(lines.join('\n'))),
  ]
  let written = 0
  await quick(server).write(TOGGLE, blocks, (count) => void (written += count))
  assert.equal(written, countBlocks(blocks))

  const shape = (node) => [
    node.type,
    (node.body.rich_text ?? []).map((p) => p.text.content).join(''),
    node.children.map(shape),
  ]
  const stored = (id) => [
    server.blocks.get(id).type,
    server.text(id),
    server.blocks.get(id).kids.map(stored),
  ]
  assert.deepEqual(server.blocks.get(TOGGLE).kids.map(stored), blocks.map(shape))
})

test('refused requests are retried, but a write that may have landed is not', async () => {
  const server = fakeNotion()
  const waits = []
  let count = 0
  const notion = quick(server, { sleep: async (ms) => void waits.push(ms) })
  server.intercept = () =>
    count++ ? undefined : reply(429, { code: 'rate_limited' }, { 'retry-after': '7' })
  await notion.write(TOGGLE, markdownToBlocks('하나'))
  assert.ok(waits.includes(7000))
  assert.equal(server.blocks.get(TOGGLE).kids.length, 1)

  server.calls.length = 0
  server.intercept = () => reply(503, { code: 'service_unavailable' })
  await assert.rejects(notion.write(TOGGLE, markdownToBlocks('둘')), { status: 503 })
  assert.equal(server.calls.length, 1)

  server.intercept = () => reply(429, {}, { 'retry-after': '900' })
  await assert.rejects(quick(server, { deadline: Date.now() + 60_000 }).me(), { code: 'deadline' })
})

// ─── Lambda ─────────────────────────────────────────────────────────────────

class ConditionalCheckFailedException extends Error {}
const command = (name) =>
  class {
    constructor(input) {
      this.name = name
      this.input = input
    }
  }

function setup() {
  const server = fakeNotion()
  const store = new Map()
  const jobs = []
  const logs = []
  const key = ({ userId, sk }) => `${userId}|${sk}`
  const ddb = {
    send: async ({ name, input }) => {
      if (input.TableName === 'meetings')
        return { Item: input.Key.meetingId === 'm1' ? { userId: 'u1' } : undefined }
      if (name === 'Get') return { Item: structuredClone(store.get(key(input.Key))) }
      if (name === 'Put') {
        const token = store.get(key(input.Item))?.token
        const expected = input.ExpressionAttributeValues?.[':token']
        if (Buffer.compare(Buffer.from(token ?? ''), Buffer.from(expected ?? '')))
          throw new ConditionalCheckFailedException()
        return void store.set(key(input.Item), structuredClone(input.Item))
      }
      if (name === 'Delete') return void store.delete(key(input.Key))
      const item = store.get(key(input.Key))
      const values = input.ExpressionAttributeValues
      const allowed = values[':id']
        ? item?.job?.id === values[':id']
        : !item?.job || item.job.status !== 'running' || item.job.startedAt < values[':stale']
      if (!allowed) throw new ConditionalCheckFailedException()
      store.set(
        key(input.Key),
        structuredClone({
          ...(item ?? input.Key),
          job: values[':job'],
          ...(values[':saved'] ? { saved: values[':saved'] } : {}),
        })
      )
    },
  }
  // 컨텍스트가 다르면 풀 수 없는 KMS
  const kms = {
    send: async ({ name, input }) => {
      const seal = `${input.EncryptionContext.userId}:`
      if (name === 'Encrypt')
        return {
          CiphertextBlob: Buffer.from(seal + Buffer.from(input.Plaintext)).map((b) => b ^ 1),
        }
      const plain = Buffer.from(input.CiphertextBlob)
        .map((b) => b ^ 1)
        .toString()
      assert.ok(plain.startsWith(seal))
      return { Plaintext: Buffer.from(plain.slice(seal.length)) }
    },
  }
  Object.assign(process.env, {
    MEETINGS_TABLE: 'meetings',
    NOTION_TABLE: 'notion',
    NOTION_KEY_ID: 'key',
  })
  const client = loadTypeScript('infra/lambda/notion/client.ts')
  const { handler } = loadTypeScript('infra/lambda/notion/index.ts', {
    ...markdown,
    crypto: { randomUUID: () => crypto.randomUUID() },
    zlib: infra('node:zlib'),
    '@aws-sdk/client-dynamodb': { DynamoDBClient: class {}, ConditionalCheckFailedException },
    '@aws-sdk/lib-dynamodb': {
      DynamoDBDocumentClient: { from: () => ddb },
      GetCommand: command('Get'),
      PutCommand: command('Put'),
      UpdateCommand: command('Update'),
      DeleteCommand: command('Delete'),
    },
    '@aws-sdk/client-kms': {
      KMSClient: class {
        send = kms.send
      },
      EncryptCommand: command('Encrypt'),
      DecryptCommand: command('Decrypt'),
    },
    '@aws-sdk/client-lambda': {
      LambdaClient: class {
        send = async ({ input }) =>
          void jobs.push(JSON.parse(Buffer.from(input.Payload).toString()))
      },
      InvokeCommand: command('Invoke'),
    },
    './client': {
      ...client,
      createNotion: (token, options) =>
        client.createNotion(token, { ...options, fetch: server.fetch, sleep: async () => {} }),
    },
  })
  const call = async (method, resource, body, userId = 'u1', id = 'm1') => {
    const response = await handler({
      httpMethod: method,
      resource,
      pathParameters: { id },
      body: body && JSON.stringify(body),
      requestContext: { authorizer: { claims: { sub: userId } } },
    })
    return { status: response.statusCode, body: response.body && JSON.parse(response.body) }
  }
  const work = async () => {
    const original = console.error
    console.error = (...args) => logs.push(args.join(' '))
    try {
      while (jobs.length) await handler(jobs.shift(), { getRemainingTimeInMillis: () => 600_000 })
    } finally {
      console.error = original
    }
  }
  return { server, store, jobs, logs, call, work }
}
const ME = '/me/notion'
const MEETING = '/meetings/{id}/notion'
const link = (id) => `https://www.notion.so/x-${id.replaceAll('-', '')}`
const blockLink = (id) => `${link(PAGE)}#${id.replaceAll('-', '')}`
const doc = {
  label: '2026-12-23 주간 회의',
  markdown: '## 요약\n\n- 비밀 결론',
  transcript: '- 안녕하세요',
  kind: 'toggle',
}
const connect = async (app, target = link(PAGE)) => {
  await app.call('PUT', ME, { token: TOKEN })
  return app.call('PUT', ME, { targetUrl: target })
}

test('the token is checked, encrypted, and never returned', async () => {
  const app = setup()
  assert.deepEqual((await app.call('GET', ME)).body, { connected: false })
  const bad = await app.call('PUT', ME, { token: `${TOKEN}x` })
  assert.equal(bad.status, 400)
  assert.equal(app.store.size, 0)
  const { body } = await connect(app)
  assert.deepEqual(body, {
    connected: true,
    last4: '1234',
    workspace: '우리 팀',
    target: { url: link(PAGE), title: '팀 회의록', place: 'page' },
  })
  assert.ok(!JSON.stringify([...app.store.values()]).includes(TOKEN))
  assert.deepEqual((await app.call('GET', ME, undefined, 'u2')).body, { connected: false })
  await app.call('DELETE', ME)
  assert.equal(app.store.size, 0)
})

test('disconnecting while a location is being checked does not bring the token back', async () => {
  const app = setup()
  await connect(app)
  app.server.intercept = () => void app.store.delete('u1|connection')
  assert.equal((await app.call('PUT', ME, { targetUrl: link(PAGE) })).status, 409)
  assert.equal(app.store.size, 0)
})

test('a meeting becomes one toggle at the end of the page with the transcript nested', async () => {
  const app = setup()
  await connect(app)
  const started = await app.call('POST', MEETING, doc)
  assert.equal(started.status, 202)
  assert.ok(!JSON.stringify(app.jobs).includes(TOKEN))
  assert.equal((await app.call('POST', MEETING, doc)).status, 409)
  await app.work()
  const { saved, job } = (await app.call('GET', MEETING)).body
  assert.deepEqual([job.status, job.done, job.total], ['done', 4, 4])
  assert.equal(app.server.live(PAGE).at(-1), saved.id)
  assert.equal(app.server.text(saved.id), doc.label)
  assert.equal(
    saved.url,
    `https://www.notion.so/${PAGE.replaceAll('-', '')}#${saved.id.replaceAll('-', '')}`
  )
  const inside = app.server.live(saved.id)
  assert.equal(app.server.text(inside.at(-1)), '전체 대화')
  assert.equal(app.server.text(app.server.live(inside.at(-1))[0]), '안녕하세요')
})

test('a block link goes inside a toggle, or right after plain text', async () => {
  const app = setup()
  assert.equal((await connect(app, blockLink(TOGGLE))).body.target.place, 'inside')
  await app.call('POST', MEETING, doc)
  await app.work()
  assert.equal(app.server.live(TOGGLE).length, 1)
  await app.call('POST', MEETING, { ...doc, targetUrl: blockLink(TEXT) })
  await app.work()
  const kids = app.server.live(PAGE)
  assert.equal(app.server.text(kids[kids.indexOf(TEXT) + 1]), doc.label)
})

test('replacing writes in the same place, then removes only the previous block', async () => {
  const app = setup()
  await connect(app, blockLink(TOGGLE))
  await app.call('POST', MEETING, doc)
  await app.work()
  const first = (await app.call('GET', MEETING)).body.saved
  await app.call('POST', MEETING, { ...doc, replace: true, targetUrl: link(PAGE) })
  await app.work()
  const second = (await app.call('GET', MEETING)).body.saved
  assert.notEqual(second.id, first.id)
  assert.deepEqual(app.server.live(TOGGLE), [second.id])
  const calls = app.server.calls.map(({ method, path }) => `${method} ${path}`)
  assert.equal(calls.at(-1), `DELETE /blocks/${first.id}`)

  app.server.blocks.get(second.id).in_trash = true
  const gone = await app.call('POST', MEETING, { ...doc, replace: true })
  assert.deepEqual([gone.status, gone.body.code], [409, 'previous_missing'])
})

test('a failed save removes what it wrote and keeps the previous one', async () => {
  const app = setup()
  await connect(app)
  await app.call('POST', MEETING, doc)
  await app.work()
  const { saved } = (await app.call('GET', MEETING)).body
  const before = app.server.live(PAGE)
  app.server.intercept = (method, path) =>
    method === 'PATCH' && !path.includes(PAGE)
      ? reply(503, { code: 'service_unavailable', message: doc.markdown })
      : undefined
  await app.call('POST', MEETING, { ...doc, replace: true })
  await app.work()
  const after = (await app.call('GET', MEETING)).body
  assert.equal(after.job.status, 'failed')
  assert.deepEqual(after.saved, saved)
  assert.deepEqual(app.server.live(PAGE), before)
  assert.ok(
    app.logs.length && !app.logs.join().includes('비밀') && !app.logs.join().includes(TOKEN)
  )
})

test('a new page is created under the page that holds the target', async () => {
  const app = setup()
  await connect(app, blockLink(TOGGLE))
  await app.call('POST', MEETING, { ...doc, kind: 'page' })
  await app.work()
  const { saved } = (await app.call('GET', MEETING)).body
  assert.equal(saved.kind, 'page')
  assert.equal(app.server.blocks.get(saved.id).parent.page_id, PAGE)
  assert.equal(app.server.live(saved.id).length, 3)
})

test("another user's meeting, an unshared page and a deleted meeting are handled", async () => {
  const app = setup()
  await connect(app)
  assert.equal((await app.call('POST', MEETING, doc, 'u2')).status, 404)
  assert.equal((await app.call('GET', MEETING, undefined, 'u1', 'other')).status, 404)
  const missing = await app.call('POST', MEETING, {
    ...doc,
    targetUrl: link('99999999-9999-4999-8999-999999999999'),
  })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /연결을 추가/)
  assert.equal(
    (await app.call('POST', MEETING, { ...doc, targetUrl: 'https://example.com' })).status,
    400
  )
  await app.call('POST', MEETING, doc)
  app.store.delete('u1|meeting#m1')
  await app.work()
  assert.ok(!app.store.has('u1|meeting#m1'))
})
