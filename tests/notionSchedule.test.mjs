import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

const { createNotion } = loadTypeScript('infra/lambda/notion/client.ts')
const { discoverSchedule, readSchedulePage } = loadTypeScript('infra/lambda/notion/schedule.ts')
const { instant, startWindows, timedLine } = loadTypeScript('infra/lambda/notion/scheduleTime.ts')
const modelOff = { extract: async () => undefined }
const rich = (t) => [{ plain_text: t }]
const page = (id, title, parent = 'root') => ({
  id,
  parent: { type: 'page_id', page_id: parent },
  properties: { 이름: { id: 'title', type: 'title', title: rich(title) } },
})
const schema = (id = 'calendar', date = 'abc') => ({
  id,
  title: rich('프로젝트 일정'),
  properties: {
    이름: { id: 'title', type: 'title' },
    '세션 시작': { id: date, type: 'date' },
    담당자: { id: 'owner', type: 'people' },
  },
})
const at = (h, m) => `2026-12-24T${h}:${m}:00+09:00`
const row = (id, title, start = at('14', '00'), end = at('15', '00'), date = 'abc') => ({
  ...page(id, title),
  parent: { type: 'data_source_id', data_source_id: 'calendar' },
  properties: {
    ...page(id, title).properties,
    '세션 시작': { id: date, type: 'date', date: { start, end } },
  },
})
const block = (id, type, text, kids = false) => ({
  id,
  type,
  has_children: kids,
  [type]: { rich_text: rich(text) },
})
const input = {
  windows: [{ start: at('14', '02'), end: at('14', '36') }],
  transcript: '',
  sources: [],
  timeZone: 'Asia/Seoul',
}
const paged = (results, cursor = null) => ({ results, next_cursor: cursor })

function workspace({ rows = [], blocks = {}, pages = [], sources = [schema()] } = {}) {
  const calls = []
  return {
    calls,
    async searchDataSources(cursor) {
      calls.push(['schemas', cursor])
      return paged(sources)
    },
    async queryDataSource(id, properties, filter, cursor) {
      calls.push(['query', id, properties, filter, cursor])
      return paged(rows)
    },
    async search(q, cursor) {
      calls.push(['search', q, cursor])
      return paged(
        pages.filter((p) => Object.values(p.properties)[0].title[0].plain_text.includes(q))
      )
    },
    async children(id, cursor) {
      calls.push(['children', id, cursor])
      return paged(blocks[id] || [])
    },
    async page(id, properties) {
      calls.push(['page', id, properties])
      return [...rows, ...pages].find((r) => r.id === id)
    },
    async dataSource(id) {
      return sources.find((s) => s.id === id)
    },
  }
}

test('uses arbitrary date-property IDs; reads invitation and purpose from the page body, then reuses the mapping', async () => {
  const calendar = workspace({
    rows: [
      row('meeting', '파트너 계약 협의'),
      row('other', '다른 날', at('09', '00'), at('10', '00')),
    ],
    blocks: {
      meeting: [block('t', 'toggle', '초대장', true)],
      t: [
        block('a', 'paragraph', '초대자: 유나, Alex'),
        block('p', 'paragraph', '회의 목적: 계약 갱신 조건 결정'),
      ],
    },
  })
  const result = await discoverSchedule(calendar, input, modelOff)
  assert.equal(result.matchId, 'meeting')
  assert.deepEqual(result.candidates[0], {
    id: 'meeting',
    title: '파트너 계약 협의',
    startsAt: '2026-12-24T05:00:00.000Z',
    endsAt: '2026-12-24T06:00:00.000Z',
    invitees: ['유나', 'Alex'],
    purpose: '계약 갱신 조건 결정',
    url: 'https://www.notion.so/meeting',
    source: result.sources[0],
  })
  assert.equal(result.sources[0].dateProperty, 'abc')
  assert.ok(!calendar.calls.some((c) => c[0] === 'children' && c[1] === 'other'))
  calendar.calls.length = 0
  assert.equal(
    (await discoverSchedule(calendar, { ...input, sources: result.sources }, modelOff)).matchId,
    'meeting'
  )
  assert.deepEqual(
    calendar.calls.map((c) => c[0]),
    ['query', 'children', 'children']
  )
})

test('manual candidate previews skip timed row bodies and model extraction, then read only the chosen invitation', async () => {
  const source = schema()
  const rows = [row('a', '제품 회의'), row('b', '고객 회의'), row('c', '팀 회의')]
  for (const event of rows) event.properties.담당자 = { id: 'owner', type: 'people', people: [] }
  const calendar = workspace({ rows, sources: [source], blocks: {
    a: [block('people', 'paragraph', '참석자: 유나'), block('agenda', 'paragraph', '목적: 출시 범위 확인')],
  } })
  const hint = { kind: 'data_source', id: 'calendar', dateProperty: 'abc', titleProperty: 'title',
    metadataProperties: ['owner'], confirmed: true, calendar: true }
  const params = { ...input, sources: [hint], transcript: '제품 회의의 출시 범위' }
  let extractions = 0
  const extract = async () => { extractions++ }
  const full = await discoverSchedule(calendar, params, { extract })
  assert.equal(calendar.calls.filter(([method]) => method === 'children').length, 3)
  assert.equal(extractions, 1)
  calendar.calls.length = 0
  const preview = await discoverSchedule(calendar, params, { previewOnly: true, extract })
  const fields = (result) => result.candidates.map(({ id, title, startsAt, endsAt, url }) => ({ id, title, startsAt, endsAt, url }))
  assert.deepEqual(fields(preview), fields(full))
  assert.deepEqual(calendar.calls.map(([method]) => method), ['query'])
  assert.equal(extractions, 1)
  assert.equal(preview.matchId, undefined)
  const selected = await readSchedulePage(calendar, 'a', [hint], 'Asia/Seoul', { extract })
  assert.deepEqual(selected.invitees, ['유나'])
  assert.equal(selected.purpose, '출시 범위 확인')
  assert.deepEqual(calendar.calls.filter(([method]) => method === 'children'), [['children','a',undefined]])
  assert.equal(calendar.calls.filter(([method]) => method === 'page').length, 1)
})

test('overlapping calendar entries need distinguishing transcript evidence, even with a preferred source', async () => {
  const calendar = workspace({
    rows: [row('A', '결제 이관 회의'), row('B', '라벤더 계약 갱신')],
    blocks: {
      A: [block('a', 'paragraph', '안건: 정산 코드 점검')],
      B: [block('b', 'paragraph', '안건: 파트너 승인')],
    },
  })
  const ambiguous = await discoverSchedule(
    calendar,
    { ...input, transcript: '회의를 시작하겠습니다' },
    modelOff
  )
  assert.deepEqual(
    ambiguous.candidates.map((c) => c.id),
    ['A', 'B']
  )
  assert.equal(ambiguous.matchId, undefined)
  const decided = await discoverSchedule(
    calendar,
    {
      ...input,
      sources: ambiguous.sources,
      transcript: '라벤더 계약 갱신 관련해서 파트너 승인이 필요합니다.',
    },
    modelOff
  )
  assert.equal(decided.matchId, 'B')
})

test('a cached calendar with no events is rediscovered; missing fields are never supplied by the transcript', async () => {
  const calendar = workspace({
    sources: [schema('current', 'v2')],
    rows: [row('new', '초청 행사', undefined, undefined, 'v2')],
  })
  const original = calendar.queryDataSource
  calendar.queryDataSource = async (...args) =>
    args[0] === 'old' ? paged([]) : original.apply(calendar, args)
  const res = await discoverSchedule(
    calendar,
    {
      ...input,
      sources: [{ id: 'old', kind: 'data_source', dateProperty: 'v1' }],
      transcript: '김철수 참석',
    },
    modelOff
  )
  assert.equal(res.matchId, 'new')
  assert.deepEqual(res.candidates[0].invitees, [])
  assert.equal(res.candidates[0].purpose, '')
  assert.equal(res.sources[0].dateProperty, 'v2')
})

test('dated daily pages keep metadata within the selected timed section, preserving its anchor and cached title search', async () => {
  const daily = page('daily', '작업 노트 · 2026년 12월 24일', 'journal')
  const calendar = workspace({
    sources: [],
    pages: [daily],
    blocks: {
      daily: [
        block('breakfast', 'heading_2', '오전 8시 아침 회의'),
        block('x', 'paragraph', '참석자: 아침팀'),
        block('meeting', 'heading_2', '오후 2시 ~ 3시 폴라리스 점검'),
        block('details', 'bulleted_list_item', '참석자: 유나, Alex'),
        block('why', 'paragraph', '목적: 예산 승인'),
        block('next', 'heading_2', '16:00 팀 브리핑'),
        block('wrong', 'paragraph', '참석자: 다른 사람'),
      ],
    },
  })
  const result = await discoverSchedule(calendar, input, modelOff)
  const [selected] = result.candidates
  assert.equal(result.matchId, 'meeting')
  assert.equal(selected.title, '폴라리스 점검')
  assert.deepEqual(
    [selected.startsAt, selected.endsAt],
    ['2026-12-24T05:00:00.000Z', '2026-12-24T06:00:00.000Z']
  )
  assert.deepEqual(selected.invitees, ['유나', 'Alex'])
  assert.equal(selected.url, 'https://www.notion.so/daily#meeting')
  calendar.calls.length = 0
  assert.equal(
    (await discoverSchedule(calendar, { ...input, sources: result.sources }, modelOff)).matchId,
    'meeting'
  )
  assert.deepEqual(
    calendar.calls.map((c) => c.slice(0, 2)),
    [
      ['search', '2026년 12월 24일'],
      ['children', 'daily'],
    ]
  )
})

test('all-day database entries need a written clock; paused windows exclude the interval when the recorder was stopped', async () => {
  const calendar = workspace({
    rows: [
      row('all', '일일 노트', '2026-12-24', null),
      row('anniversary', '기념일', '2026-12-24', null),
      row('paused', '녹음이 없던 회의', at('11', '00'), at('11', '50')),
    ],
    blocks: { all: [block('slot', 'heading_3', '14:00 — 14:45 파트너 회의')] },
  })
  const r = await discoverSchedule(
    calendar,
    { ...input, windows: [{ start: at('08', '45'), end: at('09', '00') }, ...input.windows] },
    modelOff
  )
  assert.deepEqual(
    r.candidates.map((c) => c.id),
    ['slot']
  )
  calendar.calls.length = 0
  const preview = await discoverSchedule(calendar, input, { ...modelOff, previewOnly: true })
  assert.equal(preview.candidates[0].url, r.candidates[0].url)
  assert.ok(calendar.calls.some(([method, id]) => method === 'children' && id === 'all'))

})

test('invalid dates, nonexistent/ambiguous clocks and near misses never become confident time matches', async () => {
  assert.equal(instant('2026-02-30T12:00Z', 'UTC'), undefined)
  assert.equal(timedLine('02:30 Planning', '2026-03-08', 'America/New_York'), undefined)
  assert.equal(timedLine('01:30 Planning', '2026-11-01', 'America/New_York'), undefined)
  assert.equal(
    instant('2026-11-01T01:30-04:00', 'America/New_York'),
    Date.parse('2026-11-01T05:30Z')
  )
  const r = await discoverSchedule(
    workspace({ rows: [row('after', '다음 회의', at('14', '48'), at('15', '10'))] }),
    input,
    modelOff
  )
  assert.equal(r.matchId, undefined)
  assert.equal(r.candidates.length, 1)
})

test('one bounded extraction reads natural invitation wording and discards invented names and purposes', async () => {
  let calls = 0
  const calendar = workspace({
    rows: [row('one', '제휴 협의')],
    blocks: {
      one: [
        block(
          'f',
          'paragraph',
          '이번 자리는 수진님과 Omar를 모시고 연간 계약 가격을 확정하려고 마련했습니다.'
        ),
      ],
    },
  })
  const result = await discoverSchedule(
    calendar,
    { ...input, transcript: '민수님이 그랬어요.'.repeat(1000) },
    {
      extract: async (data) => {
        calls++
        assert.ok(data.transcript.length < 6100)
        assert.equal(data.records.length, 1)
        return {
          entries: [
            { id: 'one', invitees: ['수진', 'Omar', '민수'], purpose: '연간 계약 가격을 확정' },
          ],
        }
      },
    }
  )
  assert.equal(calls, 1)
  assert.deepEqual(result.candidates[0].invitees, ['수진', 'Omar'])
  assert.equal(result.candidates[0].purpose, '연간 계약 가격을 확정')
  const invented = await discoverSchedule(calendar, input, {
    extract: async () => ({ entries: [{ id: 'one', purpose: '지분 매각' }] }),
  })
  assert.equal(invented.candidates[0].purpose, '')
})

test('database/schema/child pagination, explicit property projection and retry use the existing authenticated Notion client', async () => {
  const calls = []
  const api = createNotion('existing-token', {
    sleep: async () => {},
    fetch: async (raw, req) => {
      const url = new URL(raw),
        body = req.body && JSON.parse(req.body)
      assert.equal(req.headers.Authorization, 'Bearer existing-token')
      assert.equal(req.headers['Notion-Version'], '2026-12-01')
      calls.push({ url, body })
      let result
      if (url.pathname === '/v1/search') {
        if (body.filter.value === 'data_source')
          result = body.start_cursor ? paged([schema()]) : paged([], 'schema2')
        else result = paged([])
      } else if (url.pathname === '/v1/data_sources/calendar/query') {
        assert.deepEqual(url.searchParams.getAll('filter_properties'), ['title', 'abc', 'owner'])
        assert.equal(body.filter.and[0].property, 'abc')
        if (calls.filter((c) => c.url.pathname === url.pathname).length === 1)
          return new Response('{}', { status: 503 })
        result = body.start_cursor ? paged([row('one', '계약 검토')]) : paged([], 'row2')
      } else {
        assert.equal(url.pathname, '/v1/blocks/one/children')
        result = url.searchParams.has('start_cursor')
          ? paged([block('t', 'paragraph', '목적: 계약 검토')])
          : paged([], 'child2')
      }
      return new Response(JSON.stringify(result))
    },
  })
  const result = await discoverSchedule(api, input, modelOff)
  assert.equal(result.matchId, 'one')
  assert.equal(result.candidates[0].purpose, '계약 검토')
})

test('explicit page selection preserves an undated title and evidence; empty searches keep reusable schemas', async () => {
  const p = page('manual', '파트너 초대')
  const calendar = workspace({
    pages: [p],
    blocks: { manual: [block('p', 'paragraph', '초대자: Mina')] },
  })
  assert.deepEqual(await readSchedulePage(calendar, 'manual', [], 'Asia/Seoul', modelOff), {
    id: 'manual',
    title: '파트너 초대',
    url: 'https://www.notion.so/manual',
    startsAt: '',
    invitees: ['Mina'],
    purpose: '',
    source: { kind: 'page', id: 'manual' },
  })
  const res = await discoverSchedule(calendar, input, modelOff)
  assert.deepEqual(res.candidates, [])
  assert.equal(res.sources[0].id, 'calendar')
})

test('warm-up date columns alone cannot suppress discovery of timed daily pages; unrelated task rows need independent evidence', async () => {
  const taskSource = { ...schema(), title: rich('Task inventory') }
  const warm = await discoverSchedule(workspace({ sources: [taskSource] }), input, modelOff)
  assert.equal(warm.sources.length, 1)
  assert.ok(!warm.sources[0].confirmed)
  const task = row('task', 'Buy coffee beans')
  const noMeeting = await discoverSchedule(
    workspace({ sources: [taskSource], rows: [task] }),
    { ...input, sources: warm.sources },
    modelOff
  )
  assert.equal(noMeeting.matchId, undefined)
  assert.equal(noMeeting.candidates[0].id, 'task')
  const daily = page('daily', 'Daily · 2026-12-24')
  const calendar = workspace({
    sources: [taskSource],
    rows: [task],
    pages: [daily],
    blocks: {
      daily: [
        block('slot', 'heading_2', '14:00–15:00 Polaris licensing meeting'),
        block('agenda', 'paragraph', 'Agenda: Partner renewal'),
      ],
    },
  })
  const both = await discoverSchedule(
    calendar,
    {
      ...input,
      sources: warm.sources,
      transcript: 'Polaris licensing and the partner renewal are on the agenda.',
    },
    modelOff
  )
  assert.deepEqual(both.candidates.map((c) => c.id).sort(), ['slot', 'task'])
  assert.equal(both.matchId, 'slot')
})

test('high transcript similarity cannot select an adjacent event with zero actual overlap', async () => {
  const calendar = workspace({
    rows: [row('wrong', 'Polaris regional licensing', at('13', '30'), at('14', '02'))],
  })
  const r = await discoverSchedule(
    calendar,
    { ...input, transcript: 'Polaris regional licensing' },
    modelOff
  )
  assert.equal(r.candidates.length, 1)
  assert.equal(r.matchId, undefined)
})

test('truncated API results and unreadable blocks return candidates for manual review', async () => {
  const calendar = workspace({ rows: [row('one', 'Planning meeting')] })
  for (const cutoff of ['incomplete', 'cycle', 'unsupported', 'text']) {
    calendar.queryDataSource = async () => ({
      ...paged([row('one', 'Planning meeting')], cutoff === 'cycle' ? 'loop' : null),
      request_status: { type: cutoff === 'incomplete' ? 'incomplete' : 'complete' },
    })
    calendar.children = async () =>
      paged(
        cutoff === 'unsupported'
          ? [block('u', 'unsupported', '')]
          : cutoff === 'text'
            ? [block('u', 'paragraph', 'a'.repeat(5000))]
            : []
      )
    const r = await discoverSchedule(
      calendar,
      { ...input, transcript: 'Planning meeting' },
      modelOff
    )
    assert.equal(r.candidates[0].id, 'one')
    assert.equal(r.matchId, undefined, cutoff)
  }
})

test('the default Bedrock operation uses the configured model and validates its tool output', async () => {
  let request
  class BedrockRuntimeClient {
    async send(command, options) {
      request = command.input
      assert.ok(options.abortSignal instanceof AbortSignal)
      return {
        stopReason: 'tool_use',
        output: {
          message: {
            content: [
              {
                toolUse: {
                  name: 'read_entries',
                  input: {
                    entries: [
                      { id: 'one', invitees: ['Omar', 'Absent'], purpose: 'settle licensing' },
                    ],
                  },
                },
              },
            ],
          },
        },
      }
    }
    destroy() {}
  }
  const { discoverSchedule } = loadTypeScript('infra/lambda/notion/schedule.ts', {
    '@aws-sdk/client-bedrock-runtime': {
      BedrockRuntimeClient,
      ConverseCommand: class {
        constructor(input) {
          this.input = input
        }
      },
    },
  })
  const calendar = workspace({
    rows: [row('one', 'Partner session')],
    blocks: { one: [block('b', 'paragraph', 'Please join Omar to settle licensing on Thursday.')] },
  })
  const previous = process.env.BEDROCK_MODEL_ID
  process.env.BEDROCK_MODEL_ID = 'test-model'
  try {
    const r = await discoverSchedule(calendar, input)
    assert.equal(request.modelId, 'test-model')
    assert.equal(request.toolConfig.toolChoice.tool.name, 'read_entries')
    assert.deepEqual(r.candidates[0].invitees, ['Omar'])
    assert.equal(r.candidates[0].purpose, 'settle licensing')
  } finally {
    if (previous === undefined) delete process.env.BEDROCK_MODEL_ID
    else process.env.BEDROCK_MODEL_ID = previous
  }
})

test('sampling recent pages triggers exact date searches, while a large unrelated page inventory still allows a sole strong invitation', async () => {
  const calendar = workspace({ rows: [row('one', 'Partner contract meeting')] })
  const unrelated = Array.from({ length: 100 }, (_, i) => page('x' + i, 'Project docs ' + i))
  calendar.search = async (q) => {
    calendar.calls.push(['search', q])
    return q ? paged([]) : paged(unrelated, 'next100')
  }
  const result = await discoverSchedule(
    calendar,
    { ...input, transcript: 'Partner contract meeting' },
    modelOff
  )
  assert.equal(result.matchId, 'one')
  assert.ok(calendar.calls.some((c) => c[0] === 'search' && c[1] === '2026-12-24'))
  calendar.search = async (q) => (q ? paged([], 'more') : paged(unrelated, 'next100'))
  assert.equal((await discoverSchedule(calendar, input, modelOff)).matchId, undefined)
})

test('a yearless daily note needs a corroborating creation date, and midnight is computed in the recording zone', async () => {
  const current = { ...page('d1', '12월 24일 (목)'), created_time: at('01', '00') }
  const older = { ...page('d2', '12월 24일 (수)'), created_time: '2025-12-24T00:10:00Z' }
  const calendar = workspace({
    sources: [],
    pages: [current, older],
    blocks: {
      d1: [block('slot', 'heading_2', '00:10 자정 회의')],
      d2: [block('old', 'heading_2', '00:10 오래된 회의')],
    },
  })
  const r = await discoverSchedule(
    calendar,
    { ...input, windows: [{ start: at('00', '11'), end: at('00', '28') }] },
    modelOff
  )
  assert.equal(r.matchId, 'slot')
  assert.equal(r.candidates[0].startsAt, '2026-12-23T15:10:00.000Z')
})

test('manual confirmation reuses a source without allowing history alone to identify a concurrent event', async () => {
  const { confirmSource } = loadTypeScript('infra/lambda/notion/schedule.ts')
  const calendar = workspace({ rows: [row('a', 'Alpha meeting'), row('b', 'Beta meeting')] })
  const cold = await discoverSchedule(calendar, input, modelOff)
  calendar.calls.length = 0
  const cached = await discoverSchedule(
    calendar,
    { ...input, sources: [confirmSource(cold.candidates[0].source)] },
    modelOff
  )
  assert.equal(cached.matchId, undefined)
  assert.ok(!calendar.calls.some((c) => c[0] === 'schemas'))
})

test('synced data sources project their actual title property ID on queries and explicit page reads', async () => {
  const synced = schema(),
    r = row('one', 'Demo meeting')
  synced.properties.이름.id = 'external_title'
  r.properties.이름.id = 'external_title'
  const notion = workspace({ rows: [r], sources: [synced] })
  const matched = await discoverSchedule(notion, input, modelOff)
  assert.equal(matched.sources[0].titleProperty, 'external_title')
  assert.deepEqual(notion.calls.find((c) => c[0] === 'query')[2], [
    'external_title',
    'abc',
    'owner',
  ])
  const manual = await readSchedulePage(notion, 'one', [], 'Asia/Seoul', modelOff)
  assert.equal(manual.title, 'Demo meeting')
  assert.deepEqual(notion.calls.filter((c) => c[0] === 'page').at(-1)[2], [
    'external_title',
    'abc',
    'owner',
  ])
})

test('short Latin names require token boundaries in transcript and extracted fields', async () => {
  const calendar = workspace({ rows: [row('a', 'IT HR'), row('b', 'Polaris renewal')] })
  const r = await discoverSchedule(
    calendar,
    { ...input, transcript: 'The committee works through a proposal.' },
    modelOff
  )
  assert.equal(r.matchId, undefined)
  assert.equal(
    (await discoverSchedule(calendar, { ...input, transcript: 'We need IT and HR.' }, modelOff))
      .matchId,
    'a'
  )
})

test('partially represented windows or local days permit only manual selection', async () => {
  const calendar = workspace({ rows: [row('a', 'Partner contract meeting')] })
  for (const windows of [
    Array.from({ length: 81 }, () => input.windows[0]),
    [{ start: '2026-12-03T00:00Z', end: '2026-12-29T00:00Z' }],
    [...input.windows, { start: 'invalid', end: 'invalid' }],
  ]) {
    const r = await discoverSchedule(calendar, { ...input, windows }, modelOff)
    assert.equal(r.candidates[0].id, 'a')
    assert.equal(r.matchId, undefined)
  }
})

test('a pasted daily page asks for its timed block; its own block URL reads only that invitation', async () => {
  const daily = page('daily', '데일리 2026. 12. 24.')
  const lines = [
    block('slot-a', 'heading_2', '10:00–11:00 디자인 리뷰'),
    block('names-a', 'paragraph', '초대자: 유나'),
    block('slot-b', 'heading_2', '14:00–15:00 가격 협의'),
    block('names-b', 'paragraph', '초대자: Alex'),
    block('why', 'paragraph', '목적: 구독 가격 확정'),
  ]
  const calendar = workspace({ pages: [daily], sources: [], blocks: { daily: lines } })
  await assert.rejects(
    readSchedulePage(calendar, 'daily', [], 'Asia/Seoul', modelOff),
    (e) => e.status === 400 && e.message.includes('블록')
  )
  const r = await readSchedulePage(calendar, 'slot-b', [], 'Asia/Seoul', {
    ...modelOff,
    pageId: 'daily',
  })
  assert.equal(r.startsAt, '2026-12-24T05:00:00.000Z')
  assert.equal(r.title, '가격 협의')
  assert.equal(r.url, 'https://www.notion.so/daily#slotb')
  assert.deepEqual(r.invitees, ['Alex'])
  assert.equal(r.purpose, '구독 가격 확정')
  await assert.rejects(
    readSchedulePage(calendar, 'elsewhere', [], 'Asia/Seoul', { ...modelOff, pageId: 'daily' }),
    (e) => e.status === 400
  )
  const one = workspace({ pages: [daily], blocks: { daily: lines.slice(0, 2) } })
  assert.equal((await readSchedulePage(one, 'daily', [], 'Asia/Seoul', modelOff)).id, 'slot-a')
})

test('Meeting Notes heading blocks supply the invitation without a model or a transcript', async () => {
  const title = '[테스트] Atlas 파일럿 킥오프'
  const calendar = workspace({
    rows: [row('atlas', title)],
    blocks: { atlas: [
      block('host', 'bulleted_list_item', '👤 초대자 김서윤'),
      block('people', 'heading_2', 'Attendees'),
      block('p1', 'bulleted_list_item', '김서윤'),
      block('p2', 'bulleted_list_item', '이도현'),
      block('agenda', 'heading_2', 'Agenda'),
      block('prev', 'paragraph', '↩ 지난 회차: 이전 회의'),
      block('invite', 'paragraph', '📨 초대 내용'),
      block('body', 'paragraph', 'Atlas 파일럿의 영문 자막과 용어집을 검토합니다.'),
      block('notes', 'heading_2', 'Notes'),
      block('private', 'paragraph', '별도 메모'),
    ] },
  })
  const result = await discoverSchedule(calendar, { ...input, windows: [
    { start: at('14','02'), end: '2026-12-24T14:02:00.001+09:00' },
  ] }, { extract: () => { throw new Error('unexpected model call') } })
  assert.equal(result.matchId, 'atlas')
  assert.deepEqual(result.candidates[0].invitees, ['김서윤', '이도현'])
  assert.equal(result.candidates[0].purpose, 'Atlas 파일럿의 영문 자막과 용어집을 검토합니다.')
})

test('a recording started shortly before the event links to it, but two events in reach stay undecided until the end', async () => {
  const started = (h, m) => {
    const start = new Date(at(h, m)).toISOString()
    return startWindows([{ start, end: new Date(Date.parse(start) + 1).toISOString() }])
  }
  const sync = row('sync', 'RAINBOW ROBOTICS 온보딩 회의', at('14', '00'), at('14', '30'))
  const before = row('before', '앞 회의', at('13', '00'), at('14', '00'))
  const find = async (rows, h, m) =>
    (await discoverSchedule(workspace({ rows }), { ...input, transcript: '', starting: true, windows: started(h, m) }, modelOff)).matchId
  assert.equal(await find([sync], '13', '57'), 'sync')
  assert.equal(await find([sync], '14', '05'), 'sync')
  for (const m of ['48', '57']) assert.equal(await find([before, sync], '13', m), undefined)
  const recorded = async (from, to) =>
    (await discoverSchedule(workspace({ rows: [before, sync] }), { ...input, windows: [{ start: at(...from), end: at(...to) }] }, modelOff)).matchId
  assert.equal(await recorded(['13', '48'], ['14', '35']), 'sync')
  assert.equal(await recorded(['13', '05'], ['14', '04']), 'before')
  assert.equal(await find([before, sync], '13', '20'), 'before')
  assert.equal(await find([sync], '13', '46'), undefined) // 너무 이르면 끝난 뒤 녹음 구간으로 다시 찾는다
})

test('after the meeting, competing entries are compared by the large model over the whole transcript', async () => {
  const requests = []
  const reply = { entries: [], match: { id: 'B', facts: [
    { entryQuote: '라벤더 계약 갱신', transcriptQuote: '라벤다 계약 건부터 보시죠' },
    { entryQuote: '파트너 승인', transcriptQuote: '협력사 결재가 남았습니다' },
  ] } }
  const { discoverSchedule } = loadTypeScript('infra/lambda/notion/schedule.ts', {
    '@aws-sdk/client-bedrock-runtime': {
      BedrockRuntimeClient: class {
        async send(command) {
          requests.push(command.input)
          return { stopReason: 'tool_use', output: { message: { content: [{ toolUse: { name: 'read_entries', input: reply } }] } } }
        }
        destroy() {}
      },
      ConverseCommand: class { constructor(value) { this.input = value } },
    },
  })
  const rows = [row('A', '결제 이관 회의'), row('B', '라벤더 계약 갱신')]
  const blocks = { A: [block('a', 'paragraph', '안건: 정산 코드 점검')], B: [block('b', 'paragraph', '안건: 파트너 승인')] }
  const filler = '네 그렇군요. '.repeat(1200)
  // 단서가 예전에 보내던 처음·중간·끝 표본 밖에 있다
  const transcript = filler + '라벤다 계약 건부터 보시죠. 협력사 결재가 남았습니다. ' + filler.repeat(3)
  const before = [process.env.BEDROCK_MODEL_ID, process.env.SCHEDULE_MODEL_ID]
  Object.assign(process.env, { BEDROCK_MODEL_ID: 'small', SCHEDULE_MODEL_ID: 'large' })
  try {
    const found = await discoverSchedule(workspace({ rows, blocks }), { ...input, transcript, thorough: true })
    assert.equal(found.matchId, 'B')
    assert.equal(requests[0].modelId, 'large')
    assert.equal(JSON.parse(requests[0].messages[0].content[0].text).transcript, transcript)
    assert.equal(requests[0].toolConfig.toolChoice, undefined)
    assert.deepEqual(requests[0].additionalModelRequestFields, { output_config: { effort: 'low' } })
    assert.equal((await discoverSchedule(workspace({ rows, blocks }), { ...input, transcript })).matchId, undefined)
    assert.equal(requests[1].modelId, 'small')
    await discoverSchedule(workspace({ rows: [row('A', '주간 회의')], blocks }), { ...input, transcript, thorough: true })
    assert.equal(requests[2]?.modelId ?? 'small', 'small') // 후보가 하나면 작은 모델
  } finally {
    ;['BEDROCK_MODEL_ID', 'SCHEDULE_MODEL_ID'].forEach((k, i) => {
      if (before[i] === undefined) delete process.env[k]
      else process.env[k] = before[i]
    })
  }
})

test('rows saved in the export table are never taken for the event', async () => {
  const table = workspace({ rows: [row('saved', '주간 회의')] })
  assert.equal((await discoverSchedule(table, input, modelOff)).candidates.length, 1)
  table.calls.length = 0
  const result = await discoverSchedule(table, { ...input, exclude: 'calendar' }, modelOff)
  assert.deepEqual(result.candidates, [])
  assert.ok(!table.calls.some(([method]) => method === 'query'))
})

test('clock times in the notes of a date-only calendar page are not taken for separate events', async () => {
  const notes = [
    block('people', 'heading_2', 'Attendees'),
    block('p1', 'bulleted_list_item', '김서윤'),
    block('notes', 'heading_2', 'Notes'),
    block('when', 'paragraph', '일시 | 2026.12.24(목) 14:00–15:00'),
    block('n1', 'bulleted_list_item', '한국 팀 시간대: Office Hours가 2 PM(최악의 시간)으로 재검토 필요'),
    block('n2', 'bulleted_list_item', '14시 별도 회의에서 정리된 내용 공유 예정'),
  ]
  const calendar = workspace({
    rows: [row('kickoff', 'Atlas 파일럿 킥오프', '2026-12-24', null)],
    blocks: { kickoff: notes },
  })
  const picked = await readSchedulePage(calendar, 'kickoff', [], 'Asia/Seoul', modelOff)
  assert.equal(picked.id, 'kickoff')
  assert.equal(picked.title, 'Atlas 파일럿 킥오프')
  assert.equal(picked.startsAt, '')
  assert.equal(picked.url, 'https://www.notion.so/kickoff')
  assert.deepEqual(picked.invitees, ['김서윤'])

  const found = await discoverSchedule(calendar, input, modelOff)
  assert.deepEqual(found.candidates, [])
  assert.equal(found.matchId, undefined)

  // A block link still picks one timed entry on such a page.
  const slot = workspace({
    rows: [row('day', '일일 노트', '2026-12-24', null)],
    blocks: { day: [block('slot', 'bulleted_list_item', '14:00–14:45 파트너 회의')] },
  })
  const entry = await readSchedulePage(slot, 'slot', [], 'Asia/Seoul', { ...modelOff, pageId: 'day' })
  assert.equal(entry.title, '파트너 회의')
  assert.deepEqual((await discoverSchedule(slot, input, modelOff)).candidates.map((c) => c.id), ['slot'])
})
