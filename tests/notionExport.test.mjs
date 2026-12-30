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
    sources: new Map(),
    intercept: undefined,
    token: TOKEN,
    fetch: async (url, { method, headers, body }) => {
      const path = url.replace('https://api.notion.com/v1', '')
      const input = body && JSON.parse(body)
      calls.push({ method, path, input })
      const custom = api.intercept?.(method, path, input)
      if (custom) return custom
      if (headers.Authorization !== `Bearer ${api.token}`)
        return reply(401, { code: 'unauthorized' })
      if (body && Buffer.byteLength(body) > 500_000) return reply(400, { code: 'validation_error' })
      if (path === '/search' && input.filter.value === 'data_source')
        return reply(200, { results: [...api.sources.values()] })
      if (path === '/search') {
        assert.deepEqual(input.sort, { timestamp: 'last_edited_time', direction: 'descending' })
        const pages = [...blocks.values()].filter(
          (block) =>
            block.type === 'child_page' && block.child_page.title.includes(input.query ?? '')
        )
        return reply(200, {
          results: pages.map(({ id, child_page }) => ({
            id,
            icon: { type: 'emoji', emoji: '📒' },
            properties: { 이름: { type: 'title', title: [{ plain_text: child_page.title }] } },
          })),
        })
      }
      if (path.includes('/children?'))
        return reply(200, {
          results: blocks.get(path.split('/')[2]).kids.map((id) => blocks.get(id)),
          next_cursor: null,
        })
      if (path === '/users/me') return reply(200, { bot: { workspace_name: '우리 팀' } })
      if (path.startsWith('/databases/')) return reply(404, { code: 'object_not_found' })
      if (path === '/pages' && input.parent.type === 'data_source_id') {
        const source = api.sources.get(input.parent.data_source_id)
        if (!source) return reply(404, { code: 'object_not_found' })
        if (Object.keys(input.properties).some((name) => !source.properties[name]))
          return reply(400, { code: 'validation_error' })
        const id = `${String(++next).padStart(8, '0')}-0000-4000-8000-000000000000`
        blocks.set(id, { id, type: 'child_page', parent: input.parent, in_trash: false, child_page: {},
          properties: input.properties, kids: [] })
        return reply(200, { id, url: `https://www.notion.so/${id}` })
      }
      if (path.startsWith('/data_sources/') && method === 'GET') {
        const source = api.sources.get(path.split('/')[2])
        return source ? reply(200, source) : reply(404, { code: 'object_not_found' })
      }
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
  const meeting = {}
  const key = ({ userId, sk }) => `${userId}|${sk}`
  const ddb = {
    send: async ({ name, input }) => {
      if (input.TableName === 'meetings')
        return { Item: ['m1', 'm2'].includes(input.Key.meetingId) ? { userId: 'u1', ...meeting } : undefined }
      if (name === 'TransactWrite') {
        const [{ ConditionCheck: owner }, { ConditionCheck: check }, { Update: update }] = input.TransactItems
        assert.equal(owner.ExpressionAttributeValues[':user'], check.Key.userId)
        if (store.get(key(check.Key))?.scheduleId !== check.ExpressionAttributeValues[':cid'])
          throw Object.assign(new Error(), { name: 'TransactionCanceledException' })
        const id = key(update.Key), item = store.get(id) ?? update.Key
        store.set(id, { ...item, destination: update.ExpressionAttributeValues?.[':choice'] })
        return {}
      }
      if (name === 'Get') return { Item: structuredClone(store.get(key(input.Key))) }
      if (name === 'Put') {
        const token = store.get(key(input.Item))?.token
        const expected = input.ExpressionAttributeValues?.[':token']
        if (Buffer.compare(Buffer.from(token ?? ''), Buffer.from(expected ?? '')))
          throw new ConditionalCheckFailedException()
        return void store.set(key(input.Item), structuredClone(input.Item))
      }
      if (name === 'Delete') {
        const item = store.get(key(input.Key))
        const values = input.ExpressionAttributeValues
        if (values && !(item?.state === values[':state'] && item.expiresAt > values[':now']))
          throw new ConditionalCheckFailedException()
        store.delete(key(input.Key))
        return { Attributes: item }
      }
      const item = store.get(key(input.Key))
      const values = input.ExpressionAttributeValues
      if (input.Key.sk === 'export-content') {
        const updated = { ...(item ?? input.Key) }
        for (const assignment of input.UpdateExpression.slice('SET '.length).split(', ')) {
          const [attribute, placeholder] = assignment.split(' = ')
          updated[attribute] = values[placeholder]
        }
        return void store.set(key(input.Key), updated)
      }
      if (values[':target']) {
        if (!item || Buffer.compare(item.token, values[':token'])) throw new ConditionalCheckFailedException()
        return void store.set(key(input.Key), { ...item, target: values[':target'] })
      }
      if (input.ExpressionAttributeNames?.['#table']) {
        if (!item || Buffer.compare(item.token, values[':token'])) throw new ConditionalCheckFailedException()
        return void store.set(key(input.Key), { ...item, table: values[':table'] })
      }
      if (values[':new']) {
        if (!item || Buffer.compare(item.token, values[':token']))
          throw new ConditionalCheckFailedException()
        return void store.set(key(input.Key), {
          ...item,
          token: values[':new'],
          refreshToken: values[':refresh'],
        })
      }
      if (values[':sid'] && (item?.schedule?.selectedId !== values[':sid'] || item.schedule.connectionId !== values[':cid']))
        throw new ConditionalCheckFailedException()
      if (values[':previous'] && item?.saved?.id !== values[':previous']) throw new ConditionalCheckFailedException()
      if (input.ConditionExpression?.includes('attribute_not_exists(saved)') && item?.saved)
        throw new ConditionalCheckFailedException()
      const allowed = values[':id']
        ? item?.job?.id === values[':id']
        : !item?.job || item.job.status !== 'running' || item.job.startedAt < values[':stale']
      if (!allowed) throw new ConditionalCheckFailedException()
      store.set(
        key(input.Key),
        structuredClone({
          ...(item ?? input.Key),
          ...(item?.schedule ? { schedule: item.schedule } : {}),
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
  const params = {}
  const oauthCalls = []
  const grants = { next: 0 }
  // oauth.ts 는 전역 fetch 를 쓴다
  globalThis.fetch = async (url, { headers, body }) => {
    const input = JSON.parse(body)
    oauthCalls.push({ url, input })
    if (headers.Authorization !== `Basic ${btoa('app:secret')}`)
      return reply(401, { error: 'invalid_client' })
    if (url.endsWith('/revoke')) return reply(200, {})
    if (input.code === 'bad' || input.refresh_token === 'used')
      return reply(400, { error: 'invalid_grant' })
    server.token = `access-token-number-${++grants.next}`
    return reply(200, {
      access_token: server.token,
      refresh_token: `refresh-${grants.next}`,
      workspace_id: 'w',
      workspace_name: '우리 팀',
    })
  }
  Object.assign(process.env, {
    NOTION_OAUTH_PREFIX: '/notion',
    APP_ORIGINS: 'https://app.example,https://cdn.example',
  })
  const { handler } = loadTypeScript('infra/lambda/notion/index.ts', {
    ...markdown,
    '@aws-sdk/client-s3': { S3Client: class {} },
    crypto: infra('node:crypto'),
    '@aws-sdk/client-ssm': {
      SSMClient: class {
        send = async ({ input }) => ({
          Parameters: input.Names.filter((n) => params[n]).map((Name) => ({
            Name,
            Value: params[Name],
          })),
        })
      },
      GetParametersCommand: command('GetParameters'),
    },
    zlib: infra('node:zlib'),
    '@aws-sdk/client-dynamodb': { DynamoDBClient: class {}, ConditionalCheckFailedException },
    '@aws-sdk/lib-dynamodb': {
      DynamoDBDocumentClient: { from: () => ddb },
      GetCommand: command('Get'),
      TransactWriteCommand: command('TransactWrite'),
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
  const call = async (method, resource, body, userId = 'u1', id = 'm1', query = null) => {
    const response = await handler({
      httpMethod: method,
      queryStringParameters: query,
      resource,
      pathParameters: { id },
      body: body && JSON.stringify(body),
      requestContext: { authorizer: { claims: { sub: userId } } },
    })
    return { status: response.statusCode, body: response.body && JSON.parse(response.body) }
  }
  const setSchedule = (id, url, connectionId = store.get('u1|connection')?.scheduleId) => {
    const key = 'u1|meeting#m1'
    const selected = { id, url, title: '고객 회의', startsAt: '', purpose: '', invitees: [], source: { kind: 'page', id: PAGE } }
    store.set(key, { ...store.get(key), userId: 'u1', sk: 'meeting#m1',
      schedule: { connectionId, revision: 'r', selectedId: id, titleApplied: !!id, candidates: id ? [selected] : [], manual: true } })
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
  const auto = (meetingId, userId = 'u1') => handler({ notionAutoExport: { userId, meetingId } })
  return { auto, meeting, server, store, jobs, logs, call, work, params, oauthCalls, setSchedule }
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
  return app.call('PUT', MEETING, { targetUrl: target })
}

test('the token is checked, encrypted, and never returned', async () => {
  const app = setup()
  assert.deepEqual((await app.call('GET', ME)).body, { connected: false, oauth: false })
  const bad = await app.call('PUT', ME, { token: `${TOKEN}x` })
  assert.equal(bad.status, 400)
  assert.equal(app.store.size, 0)
  const { body } = await app.call('PUT', ME, { token: TOKEN })
  assert.deepEqual(body, {
    connected: true,
    oauth: false,
    last4: '1234',
    workspace: '우리 팀',
  })
  assert.ok(!JSON.stringify([...app.store.values()]).includes(TOKEN))
  assert.deepEqual((await app.call('GET', ME, undefined, 'u2')).body, {
    connected: false,
    oauth: false,
  })
  await app.call('DELETE', ME)
  assert.equal(app.store.size, 0)
})

test('disconnecting while a location is being checked does not bring the token back', async () => {
  const app = setup()
  await app.call('PUT', ME, { token: TOKEN })
  app.server.intercept = () => void app.store.delete('u1|connection')
  assert.equal((await app.call('PUT', MEETING, { targetUrl: link(PAGE) })).status, 409)
  assert.equal(app.store.size, 0)
})

test('export content and layout update independently per user and survive reconnecting', async () => {
  const app = setup()
  const read = async (user = 'u1') => {
    const { exportContent, exportKind } = (await app.call('GET', ME, undefined, user, undefined, { exportPreference: '1' })).body
    return [exportContent, exportKind]
  }
  assert.deepEqual(await read(), [undefined, undefined])
  app.store.set('u1|export-content', { userId: 'u1', sk: 'export-content', exportContent: 'both' })
  assert.deepEqual(await read(), [undefined, undefined])
  assert.equal((await app.call('PUT', ME, { exportContent: 'summary' })).status, 204)
  for (const exportKind of ['toggle', 'inline', 'page']) {
    assert.equal((await app.call('PUT', ME, { exportKind })).status, 204)
    assert.deepEqual(await read(), ['summary', exportKind])
  }
  assert.equal((await app.call('PUT', ME, { exportContent: 'minutes' })).status, 204)
  assert.deepEqual(await read(), ['minutes', 'page'])
  assert.equal((await app.call('PUT', ME, { exportContent: 'both' })).status, 400)
  assert.equal((await app.call('PUT', ME, { exportContent: 'summary', exportKind: 'replace' })).status, 400)
  assert.deepEqual(await read('u2'), [undefined, undefined])
  await app.call('PUT', ME, { token: TOKEN })
  await app.call('DELETE', ME)
  assert.deepEqual(await read(), ['minutes', 'page'])
})

test('a new summary is saved once with the default layout, only when the user turned it on', async () => {
  const app = setup()
  await app.call('PUT', ME, { token: TOKEN })
  const key = 'm1'
  Object.assign(app.meeting, { title: '주간 회의', createdAt: '2026-12-29T16:30:00Z', summary: '# 결론\n\n- 출시 연기' })
  assert.deepEqual(await app.auto(key), { status: 'skipped' }) // 기본은 꺼짐
  assert.equal((await app.call('PUT', ME, { autoExport: 'yes' })).status, 400)
  assert.equal((await app.call('PUT', ME, { autoExport: true, exportKind: 'toggle' })).status, 204)
  assert.equal((await app.call('GET', ME, undefined, 'u1', undefined, { exportPreference: '1' })).body.autoExport, true)
  const missing = await app.auto(key)
  assert.equal(missing.status, 'failed')
  assert.match(missing.message, /연결된 일정이 없어/)
  app.setSchedule('event', link(PAGE))
  assert.deepEqual(await app.auto(key), { status: 'started' })
  assert.deepEqual(await app.auto(key), { status: 'skipped' }) // 쓰는 중
  await app.work()
  const { saved, job } = (await app.call('GET', MEETING)).body
  assert.deepEqual([job.status, job.auto, saved.kind], ['done', true, 'toggle'])
  assert.equal(app.server.text(saved.id), '2026-12-30 주간 회의') // 한국 날짜
  // 다시 요약하면 같은 자리에서 바꾼다
  app.meeting.summary = '# 결론\n\n- 출시 확정'
  assert.deepEqual(await app.auto(key), { status: 'started' })
  await app.work()
  const again = (await app.call('GET', MEETING)).body.saved
  assert.notEqual(again.id, saved.id)
  assert.equal(app.server.live(PAGE).filter((id) => app.server.text(id) === '2026-12-30 주간 회의').length, 1)
  // Notion 에서 지웠으면 새로 쓴다
  app.server.blocks.get(again.id).in_trash = true
  assert.deepEqual(await app.auto(key), { status: 'started' })
  await app.work()
  // 회의록이나 대화가 든 저장은 요약으로 덮지 않는다
  for (const input of [{ content: 'minutes', transcript: '' }, { content: 'summary' }]) {
    await app.call('POST', MEETING, { ...doc, ...input, replace: true })
    await app.work()
    assert.deepEqual(await app.auto(key), { status: 'skipped' })
  }
  await app.call('POST', MEETING, { ...doc, content: 'summary', transcript: '', replace: true })
  await app.work()
  assert.deepEqual(await app.auto(key), { status: 'started' })
  await app.work()
  assert.deepEqual(await app.auto(key, 'u2'), { status: 'skipped' })
})

test('when the linked event changes, the re-made summary moves to the new page', async () => {
  const app = setup()
  await app.call('PUT', ME, { token: TOKEN })
  await app.call('PUT', ME, { autoExport: true })
  const other = '44444444-4444-4444-8444-444444444444'
  app.server.blocks.set(other, { id: other, type: 'child_page', parent: { type: 'workspace', workspace: true },
    in_trash: false, child_page: { title: '다른 일정' }, kids: [] })
  Object.assign(app.meeting, { title: '주간 회의', createdAt: '2026-12-29T16:30:00Z', summary: '첫 요약' })
  app.setSchedule('event', link(PAGE))
  const before = app.server.live(PAGE).length
  await app.auto('m1')
  await app.work()
  assert.ok(app.server.live(PAGE).length > before)
  app.setSchedule('other', link(other))
  app.meeting.summary = '새 요약'
  assert.deepEqual(await app.auto('m1'), { status: 'started' })
  await app.work()
  assert.equal(app.server.live(PAGE).length, before)
  assert.ok(app.server.live(other).length > 0)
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
  assert.equal((await connect(app, blockLink(TOGGLE))).body.destination.place, 'inside')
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

const INLINE = { ...doc, kind: 'inline' }
const shown = (app, id = PAGE) =>
  app.server.live(id).map((kid) => [app.server.blocks.get(kid).type, app.server.text(kid)])
const INLINE_SHAPE = [
  ['divider', ''],
  ['heading_2', doc.label],
  ['heading_3', '요약'],
  ['bulleted_list_item', '비밀 결론'],
  ['toggle', '전체 대화'],
]

test('inline: a divider, the title and the body are laid out where the target says', async () => {
  const app = setup()
  await connect(app, blockLink(TEXT))
  app.server.blocks.get(PAGE).kids.reverse() // 메모, 2026년
  await app.call('POST', MEETING, INLINE)
  await app.work()
  const { saved, job } = (await app.call('GET', MEETING)).body
  assert.deepEqual([job.status, job.done, job.total], ['done', 6, 6])
  assert.deepEqual(shown(app), [['paragraph', '메모'], ...INLINE_SHAPE, ['toggle', '2026년']])
  assert.equal(app.server.text(saved.id), doc.label)
})

test('inline: replacing keeps lines the user added and can switch to a toggle', async () => {
  const app = setup()
  await connect(app)
  await app.call('POST', MEETING, INLINE)
  await app.work()
  const { saved } = (await app.call('GET', MEETING)).body
  const mine = await quick(app.server).insert(PAGE, markdownToBlocks('내가 적은 줄')[0], {
    type: 'after_block',
    after_block: { id: saved.ids[2] },
  })
  app.server.blocks.delete(saved.ids.at(-1)) // 사용자가 마지막 블록을 지웠다
  app.server.blocks
    .get(PAGE)
    .kids.splice(app.server.blocks.get(PAGE).kids.indexOf(saved.ids.at(-1)), 1)
  await app.call('POST', MEETING, { ...INLINE, replace: true })
  await app.work()
  const before = [
    ['toggle', '2026년'],
    ['paragraph', '메모'],
    ['paragraph', '내가 적은 줄'],
  ]
  assert.deepEqual(shown(app), [...before, ...INLINE_SHAPE])
  assert.ok(app.server.live(PAGE).includes(mine))
  await app.call('POST', MEETING, { ...doc, replace: true })
  await app.work()
  assert.deepEqual(shown(app), [...before, ['toggle', doc.label]])
})

test('inline: a failure halfway removes every block it added, and long bodies stay contiguous', async () => {
  const app = setup()
  await connect(app)
  const long = {
    ...INLINE,
    transcript: '',
    markdown: Array.from({ length: 250 }, (_, i) => `문단 ${i}`).join('\n\n'),
  }
  const before = shown(app)
  let patches = 0
  app.server.intercept = (method) =>
    method === 'PATCH' && ++patches === 3 ? reply(503, {}) : undefined
  await app.call('POST', MEETING, long)
  await app.work()
  assert.equal((await app.call('GET', MEETING)).body.job.status, 'failed')
  assert.deepEqual(shown(app), before)

  // 쓰는 도중 다른 사람이 페이지 끝에 글을 적는다
  patches = 0
  app.server.intercept = (method) => {
    if (method === 'PATCH' && ++patches === 2) app.server.blocks.get(PAGE).kids.push(TEXT)
  }
  await app.call('POST', MEETING, long)
  await app.work()
  const body = shown(app)
    .slice(before.length + 2, -1)
    .map(([, text]) => text)
  assert.deepEqual(
    body,
    Array.from({ length: 250 }, (_, i) => `문단 ${i}`)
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

const PAGES = '/me/notion/pages'
const OAUTH = '/me/notion/oauth'
const withApp = () => {
  const app = setup()
  Object.assign(app.params, { '/notion/client-id': 'app', '/notion/client-secret': 'secret' })
  return app
}
const popup = async (app, code = 'good') => {
  const { body } = await app.call('POST', OAUTH, { origin: 'https://app.example' })
  return app.call('PUT', OAUTH, { code, state: body.state })
}

test('pages and the toggles inside them can be picked and saved to', async () => {
  const app = setup()
  await app.call('PUT', ME, { token: TOKEN })
  const pages = (await app.call('GET', PAGES)).body.items
  assert.deepEqual(
    pages.map(({ title, icon }) => [title, icon]),
    [['팀 회의록', '📒']]
  )
  assert.deepEqual(
    (await app.call('GET', PAGES, null, 'u1', 'm1', { q: '없는 제목' })).body.items,
    []
  )
  const toggles = (await app.call('GET', PAGES, null, 'u1', 'm1', { inside: pages[0].id })).body
    .items
  assert.deepEqual(
    toggles.map(({ title }) => title),
    ['2026년']
  )
  const picked = (await app.call('PUT', ME, { targetUrl: toggles[0].url })).body.target
  assert.deepEqual([picked.title, picked.place], ['2026년', 'inside'])
  assert.equal((await app.call('GET', PAGES, null, 'u1', 'm1', { inside: '../users' })).status, 400)
  assert.equal((await app.call('GET', PAGES, null, 'u2')).status, 400)
})

test('the popup connects only the user who opened it, once', async () => {
  const app = withApp()
  assert.equal((await app.call('POST', OAUTH, { origin: 'https://evil.example' })).status, 400)
  const { body } = await app.call('POST', OAUTH, { origin: 'https://cdn.example' })
  const url = new URL(body.url)
  assert.equal(url.origin + url.pathname, 'https://api.notion.com/v1/oauth/authorize')
  assert.equal(
    url.searchParams.get('redirect_uri'),
    'https://cdn.example/noprecache/notion-callback.html'
  )
  assert.equal(url.searchParams.get('state'), body.state)
  assert.equal(
    (await app.call('PUT', OAUTH, { code: 'good', state: body.state }, 'u2')).status,
    400
  )
  assert.equal(app.oauthCalls.length, 0)
  const done = await app.call('PUT', OAUTH, { code: 'good', state: body.state })
  assert.deepEqual(done.body, { connected: true, oauth: true, workspace: '우리 팀' })
  assert.equal((await app.call('PUT', OAUTH, { code: 'good', state: body.state })).status, 400)
  const stored = JSON.stringify([...app.store.values()])
  assert.ok(!stored.includes(app.server.token) && !stored.includes('refresh-1'))
})

test('allowing more pages keeps the chosen location, and disconnecting revokes the token', async () => {
  const app = withApp()
  await popup(app)
  await app.call('PUT', ME, { targetUrl: link(PAGE) })
  assert.equal((await popup(app)).body.target.title, '팀 회의록')
  await app.call('DELETE', ME)
  assert.equal(app.store.size, 0)
  assert.ok(app.oauthCalls.at(-1).url.endsWith('/revoke'))
  assert.equal(app.oauthCalls.at(-1).input.token, app.server.token)
})

test('an expired token is renewed in the middle of a save without repeating content', async () => {
  const app = withApp()
  await popup(app)
  await app.call('PUT', MEETING, { targetUrl: link(PAGE) })
  await app.call('POST', MEETING, doc)
  app.server.token = 'expired'
  await app.work()
  const { job, saved } = (await app.call('GET', MEETING)).body
  assert.equal(job.status, 'done')
  assert.equal(app.server.live(PAGE).length, 3)
  assert.equal(app.server.live(saved.id).length, 3)
  assert.equal(app.oauthCalls.filter(({ input }) => input.grant_type === 'refresh_token').length, 1)
  assert.equal((await app.call('GET', PAGES)).status, 200)
})

test('a linked event page is used without a configured export target or another Notion search', async () => {
  const app = setup()
  await app.call('PUT', ME, { token: TOKEN })
  app.setSchedule(PAGE, link(PAGE))
  const preview = await app.call('POST', MEETING + '/schedule', { scheduleExcerpt: '고객 회의' })
  assert.equal(preview.body.selected.id, PAGE)
  assert.equal((await app.call('POST', MEETING, { ...doc, scheduleEntryId: PAGE })).status, 202)
  assert.equal(app.jobs[0].notionJob.target.parentId, PAGE)
  await app.work()
  assert.equal((await app.call('GET', MEETING)).body.job.status, 'done')
  assert.ok(!app.server.calls.some(c => c.path === '/search'))
  assert.equal((await app.call('GET', ME)).body.target, undefined)
})

test('a timed block wins over the default, an explicit destination wins over the schedule, and replace stays in place', async () => {
  const app = setup()
  await app.call('PUT', ME, { token: TOKEN })
  await app.call('PUT', ME, { targetUrl: link(PAGE) })
  app.setSchedule(TOGGLE, blockLink(TOGGLE))
  assert.equal((await app.call('POST', MEETING, doc)).status, 202)
  assert.equal(app.jobs[0].notionJob.target.parentId, TOGGLE)
  await app.work()
  assert.equal(app.server.live(TOGGLE).length, 1)
  app.setSchedule(TEXT, blockLink(TEXT))
  assert.equal((await app.call('POST', MEETING, { ...doc, replace: true })).status, 202)
  assert.equal(app.jobs[0].notionJob.target.parentId, TOGGLE)
  await app.work()
  assert.equal((await app.call('POST', MEETING, { ...doc, targetUrl: link(PAGE) })).status, 202)
  assert.equal(app.jobs[0].notionJob.target.parentId, PAGE)
})

test('rejects a changed, detached, or former-workspace schedule instead of writing to a different destination', async () => {
  const app = setup()
  await connect(app)
  app.setSchedule(TOGGLE, blockLink(TOGGLE))
  assert.equal((await app.call('POST', MEETING, { ...doc, scheduleEntryId: TEXT })).status, 409)
  app.setSchedule(null)
  assert.equal((await app.call('POST', MEETING, { ...doc, scheduleEntryId: TOGGLE })).status, 409)
  app.setSchedule(TOGGLE, blockLink(TOGGLE), 'other-workspace')
  assert.equal((await app.call('POST', MEETING, { ...doc, scheduleEntryId: TOGGLE })).status, 409)
  assert.equal(app.jobs.length, 0)
})

test('a correction while verifying the linked destination cancels the stale export', async () => {
  const app = setup()
  await connect(app)
  app.setSchedule(TOGGLE, blockLink(TOGGLE))
  app.server.intercept = (_method, path) => {
    if (path === '/blocks/' + TOGGLE) app.setSchedule(TEXT, blockLink(TEXT))
  }
  const response = await app.call('POST', MEETING, { ...doc, scheduleEntryId: TOGGLE })
  assert.equal(response.status, 409)
  assert.equal(app.jobs.length, 0)
})

test('a daily note table row places notes after the table in its page', async () => {
  const app = setup()
  await connect(app)
  const tableId = '44444444-4444-4444-8444-444444444444'
  app.server.blocks.set(tableId, { id: tableId, type: 'table', table: {}, parent: { page_id: PAGE }, kids: [TEXT] })
  Object.assign(app.server.blocks.get(TEXT), { type: 'table_row', parent: { block_id: tableId } })
  app.setSchedule(TEXT, blockLink(TEXT))
  assert.equal((await app.call('POST', MEETING, { ...doc, scheduleEntryId: TEXT })).status, 202)
  assert.equal(app.jobs[0].notionJob.target.parentId, PAGE)
  assert.equal(app.jobs[0].notionJob.target.position.after_block.id, tableId)
})

test('the location picker descends through pages and toggles and keeps block links anchored to their own page', async () => {
  const app = setup()
  await app.call('PUT', ME, { token: TOKEN })
  const sub = '44444444-4444-4444-8444-444444444444'
  const deep = '55555555-5555-4555-8555-555555555555'
  const fold = '66666666-6666-4666-8666-666666666666'
  const add = (id, type, parent, body) => {
    const owner = app.server.blocks.get(parent)
    const ref = owner.type === 'child_page' ? { page_id: parent } : { block_id: parent }
    owner.kids.push(id)
    owner.has_children = true
    app.server.blocks.set(id, { id, type, parent: ref, kids: [], [type]: body })
  }
  add(sub, 'child_page', PAGE, { title: '제품팀' })
  add(deep, 'child_page', sub, { title: '일정표' })
  add(fold, 'toggle', deep, { rich_text: [{ plain_text: '12월' }] })
  const browse = async (id, pageId = id) => (await app.call('GET', PAGES, null, 'u1', 'm1', { tree: '1', inside: id, pageId })).body.items
  assert.equal((await browse(PAGE)).find(b => b.id === sub).kind, 'page')
  assert.equal((await browse(sub))[0].title, '일정표')
  const [block] = await browse(deep)
  assert.equal(block.url, link(deep).replace('/x-', '/') + '#' + fold.replaceAll('-', ''))
  assert.equal((await app.call('PUT', ME, { targetUrl: block.url })).body.target.title, '12월')
  assert.deepEqual(await browse(fold, deep), [])
})

test('a nested database opens its data source and pages through its entries', async () => {
  const app = setup()
  await app.call('PUT', ME, { token: TOKEN })
  const db = '77777777-7777-4777-8777-777777777777'
  const source = '88888888-8888-4888-8888-888888888888'
  app.server.blocks.get(PAGE).kids.push(db)
  app.server.blocks.set(db, { id: db, type: 'child_database', child_database: { title: '일정' } })
  app.server.intercept = (method, path, input) => {
    if (path === '/databases/' + db) return reply(200, { data_sources: [{ id: source, name: '회의 목록' }] })
    if (path.startsWith('/data_sources/' + source + '/query')) return reply(200, {
      results: [{ id: PAGE, properties: { 이름: { type: 'title', title: [{ plain_text: '킥오프' }] } } }],
      next_cursor: input.start_cursor ? null : 'next-page',
    })
  }
  const get = async (inside, kind, cursor) => (await app.call('GET', PAGES, null, 'u1', 'm1', { tree: '1', inside, kind, cursor })).body
  assert.equal((await get(PAGE, 'page')).items.find(x => x.id === db).kind, 'database')
  assert.equal((await get(db, 'database')).items[0].id, source)
  const first = await get(source, 'data_source')
  assert.equal(first.items[0].kind, 'page')
  assert.equal(first.items[0].title, '킥오프')
  assert.equal(first.nextCursor, 'next-page')
  assert.equal((await get(source, 'data_source', first.nextCursor)).nextCursor, undefined)
})

test('each meeting remembers its own destination and never inherits the account default', async () => {
  const app = setup()
  await connect(app, blockLink(TOGGLE))
  await app.call('PUT', ME, { targetUrl: link(PAGE) })
  assert.equal((await app.call('GET', MEETING)).body.destination.url, blockLink(TOGGLE))
  assert.equal((await app.call('GET', MEETING, undefined, 'u1', 'm2')).body.destination, undefined)
  assert.equal((await app.call('POST', MEETING, doc, 'u1', 'm2')).status, 400)
  assert.equal((await app.call('PUT', MEETING, { targetUrl: link(PAGE) }, 'u2')).status, 404)
  assert.equal((await app.call('PUT', MEETING, { targetUrl: null })).status, 200)
  assert.equal((await app.call('GET', MEETING)).body.destination, undefined)
  assert.equal((await app.call('POST', MEETING, doc)).status, 400)
})

const SOURCE = '88888888-8888-4888-8888-888888888888'
const DATABASE = '77777777-7777-4777-8777-777777777777'
const withTable = async (properties = { 이름: { type: 'title' }, 마감일: { type: 'date' }, 날짜: { type: 'date' }, 고객: { type: 'select' } }) => {
  const app = setup()
  await app.call('PUT', ME, { token: TOKEN })
  app.server.sources.set(SOURCE, { id: SOURCE, title: [{ plain_text: '회의록 모음' }],
    parent: { type: 'database_id', database_id: DATABASE }, properties })
  Object.assign(app.meeting, { title: '주간 회의', createdAt: '2026-12-29T16:30:00Z', summary: '# 결론\n\n- 출시 연기' })
  const picked = await app.call('PUT', ME, { table: SOURCE })
  const rows = () => [...app.server.blocks.values()].filter((b) => b.parent.data_source_id === SOURCE && !b.in_trash)
  const words = (id) => app.server.live(id).map((kid) => app.server.text(kid)).join('|')
  return { ...app, picked, rows, words }
}

test('tables can be listed, picked by id or link, and unset', async () => {
  const app = await withTable()
  assert.deepEqual(app.picked.body.table, { id: SOURCE, title: '회의록 모음', url: `https://www.notion.so/${DATABASE.replaceAll('-', '')}` })
  assert.deepEqual((await app.call('GET', PAGES, null, 'u1', 'm1', { tables: '1' })).body.items.map((x) => [x.id, x.title]), [[SOURCE, '회의록 모음']])
  app.server.intercept = (_method, path) =>
    path === '/databases/' + DATABASE ? reply(200, { data_sources: [{ id: SOURCE, name: '회의록 모음' }] }) : undefined
  assert.equal((await app.call('PUT', ME, { table: link(DATABASE) })).body.table.id, SOURCE)
  app.server.intercept = (_method, path) =>
    path === '/databases/' + DATABASE ? reply(200, { data_sources: [{ id: SOURCE }, { id: PAGE }] }) : undefined
  assert.match((await app.call('PUT', ME, { table: link(DATABASE) })).body.error, /여러 개/)
  app.server.intercept = undefined
  assert.equal((await app.call('PUT', ME, { table: link(PAGE).replace('notion.so', 'example.com') })).status, 400)
  assert.equal((await app.call('PUT', ME, { table: TEXT })).status, 400)
  assert.equal((await app.call('GET', ME)).body.table.id, SOURCE)
  assert.equal((await app.call('PUT', ME, { table: null })).body.table, undefined)
  assert.equal((await app.call('GET', ME)).body.table, undefined)
})

test('each meeting becomes one row, re-made summaries keep the row and what the user added', async () => {
  const app = await withTable()
  await app.call('PUT', ME, { autoExport: true })
  assert.deepEqual(await app.auto('m1'), { status: 'started' }) // 일정이 없어도 저장한다
  await app.work()
  const { saved, job } = (await app.call('GET', MEETING)).body
  assert.deepEqual([job.status, saved.kind, saved.tableId, app.rows().length], ['done', 'row', SOURCE, 1])
  const [row] = app.rows()
  assert.deepEqual(row.properties, {
    이름: { title: [{ type: 'text', text: { content: '주간 회의' } }] },
    날짜: { date: { start: '2026-12-29T16:30:00.000Z' } },
  })
  assert.match(app.words(row.id), /출시 연기/)
  // 사용자가 행 안에 메모를 적은 뒤 다시 요약한다
  app.server.blocks.get(row.id).kids.push(TEXT)
  app.meeting.summary = '# 결론\n\n- 출시 확정'
  await app.auto('m1')
  await app.work()
  assert.deepEqual(app.rows().map((r) => r.id), [row.id])
  assert.match(app.words(row.id), /출시 확정.*메모$/)
  assert.ok(!app.words(row.id).includes('출시 연기'))
  // 회의록을 더하면 같은 행에 이어 쓰고, 교체하면 회의록만 바뀐다
  const minutes = { ...doc, transcript: '', content: 'minutes', tableId: SOURCE }
  await app.call('POST', MEETING, { ...minutes, markdown: '회의록 본문' })
  await app.work()
  assert.match(app.words(row.id), /출시 확정.*메모\|\|회의록 본문$/)
  await app.call('POST', MEETING, { ...minutes, tableId: undefined, markdown: '고친 회의록', replace: true })
  await app.work()
  assert.match(app.words(row.id), /출시 확정.*메모\|\|고친 회의록$/)
  assert.equal(app.rows().length, 1)
  // 다른 회의는 새 행, 행을 지웠으면 다시 만든다
  await app.call('POST', MEETING, minutes, 'u1', 'm2')
  await app.work()
  assert.equal(app.rows().length, 2)
  app.server.blocks.get(row.id).in_trash = true
  await app.call('POST', MEETING, minutes)
  await app.work()
  assert.equal(app.rows().length, 2)
})

test('a chosen place wins over the table, and a changed or missing table is not written to', async () => {
  const app = await withTable()
  app.setSchedule('event', link(PAGE))
  await app.call('POST', MEETING, { ...doc, scheduleEntryId: 'event' })
  assert.equal(app.jobs[0].notionJob.target.pageId, PAGE)
  await app.work()
  await app.call('PUT', MEETING, { targetUrl: blockLink(TOGGLE) })
  await app.call('POST', MEETING, doc)
  assert.equal(app.jobs[0].notionJob.target.parentId, TOGGLE)
  await app.work()
  await app.call('PUT', MEETING, { targetUrl: null })
  assert.equal((await app.call('POST', MEETING, { ...doc, tableId: PAGE })).status, 409)
  app.server.sources.clear()
  const gone = await app.call('POST', MEETING, doc)
  assert.deepEqual([gone.status, app.rows().length], [400, 0])
  assert.match(gone.body.error, /테이블을 Notion에서 찾지/)
})

test('switching the default to a table leaves an earlier summary where it is', async () => {
  const app = await withTable()
  await app.call('PUT', ME, { table: null })
  await app.call('PUT', ME, { autoExport: true })
  app.setSchedule('event', link(PAGE))
  await app.auto('m1')
  await app.work()
  await app.call('PUT', ME, { table: SOURCE })
  await app.auto('m1')
  await app.work()
  assert.equal(app.rows().length, 0)
  assert.equal((await app.call('GET', MEETING)).body.saved.kind, 'inline')
})

test('a failed save removes a new row but only its own blocks from an existing one', async () => {
  const app = await withTable()
  const long = { ...doc, transcript: '', markdown: Array.from({ length: 250 }, (_, i) => `문단 ${i}`).join('\n\n') }
  let patches = 0
  const failSecond = (method) => method === 'PATCH' && ++patches === 2 ? reply(400, { code: 'validation_error' }) : undefined
  app.server.intercept = failSecond
  await app.call('POST', MEETING, long)
  await app.work()
  assert.equal(app.rows().length, 0)
  app.server.intercept = undefined
  await app.call('POST', MEETING, { ...long, markdown: '처음 내용' })
  await app.work()
  const [row] = app.rows()
  patches = 0
  app.server.intercept = failSecond
  await app.call('POST', MEETING, { ...long, replace: true })
  await app.work()
  assert.equal((await app.call('GET', MEETING)).body.job.status, 'failed')
  assert.deepEqual([app.rows().length, app.words(row.id)], [1, '처음 내용'])
})

test('without a meeting date column the row title keeps the date', async () => {
  const app = await withTable({ Name: { type: 'title' }, Due: { type: 'date' } })
  await app.call('POST', MEETING, doc)
  await app.work()
  assert.deepEqual(app.rows()[0].properties, { Name: { title: [{ type: 'text', text: { content: doc.label } }] } })
})
