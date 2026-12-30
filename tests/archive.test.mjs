import assert from 'node:assert/strict'
import test from 'node:test'
import crypto from 'node:crypto'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

const { readArchive, refreshArchive, syncArchive } = loadTypeScript('src/lib/archiveLibrary.ts')
const {
  archiveFacets,
  archiveOverview,
  inPeriod,
  archiveUrl,
  toggleTopic,
  parsePeriod,
  archiveView,
  libraryDocument,
  buildArchiveDocument,
  canonicalTopics,
  dropWeakMatches,
  matchedParts,
  relatedCounts,
  rankRelated,
  searchArchive,
  withTranscriptHits,
  needsTranscript,
} = loadTypeScript('src/lib/archive.ts')
const speaker = (id, originalText, extra = {}) => ({
  id,
  originalText,
  speaker: 'speaker1',
  timestamp: '2026-12-01T09:00:00Z',
  ...extra,
})
// A labelled fixture stands for a meeting whose group was chosen.
const groupOf = (title) => /^\[(.+?)\]/.exec(title)?.[1]
const meeting = (meetingId, title) => ({
  group: groupOf(title),
  meetingId,
  title,
  createdAt: '2026-12-01',
  messageCount: 1,
  userId: 'owner',
})

test('related meetings share normalized, possibly multiword topics and return original evidence', () => {
  const a = buildArchiveDocument(meeting('a', '[Pilot North] 일정'), [
    speaker('a1', 'Pilot North 일정을 검토합시다.'),
  ])
  const b = buildArchiveDocument(meeting('b', '[PILOT NORTH] 승인'), [
    speaker('b1', 'Pilot North 예산을 승인합니다.'),
    speaker('private', '인사평가 기밀', { speaker: 'me' }),
    speaker('private-flag', '인사평가 기밀', { noteOnly: true }),
  ])
  const c = buildArchiveDocument(meeting('c', '마케팅'), [speaker('c1', '광고를 집행합니다.')])
  const { results } = searchArchive([a, b, c], { relatedTo: 'a', topic: 'pilot north' }, a)
  assert.deepEqual(
    results.map((x) => x.meetingId),
    ['b']
  )
  assert.ok(results[0].matchedTopics.includes('pilot north'))
  assert.equal(results[0].evidence[0].messageId, 'b1')
  assert.equal(searchArchive([b], { q: '기밀' }).results.length, 0)
})

test('filler speech never becomes a topic or relates two meetings', () => {
  const filler = 'So uh like 이제 지금 그러니까 이런 있는 거죠'
  const docs = ['a', 'b'].map((id) =>
    buildArchiveDocument(
      meeting(id, '주간 점검'),
      Array.from({ length: 30 }, (_, i) => speaker(id + i, filler))
    )
  )
  assert.deepEqual(docs[0].topics, [])
  assert.deepEqual(searchArchive(docs, { relatedTo: 'a' }, docs[0]).results, [])
})

test('topics keep one key across spellings and cite only utterances that name them', () => {
  const vocabulary = [
    { key: 'physical ai', label: 'Physical AI' },
    { key: 'lg chem 엣지 배포', label: 'LG Chem 엣지 배포', aliases: ['LG화학'] },
  ]
  const topics = canonicalTopics(
    '[LG화학] 점검',
    [
      { label: 'LG 화학', aliases: ['LG Chem'] },
      { label: '피지컬 AI', aliases: ['physical-AI'] },
      { label: '예산 승인', aliases: [] },
      { label: 'LG', aliases: [] },
      { label: '로봇 데이터 파이프라인', aliases: [] },
    ],
    vocabulary,
    'LG화학'
  )
  assert.deepEqual(
    topics.map((t) => t.key),
    ['lg화학', 'physical ai', '예산 승인', 'lg', '로봇 데이터 파이프라인']
  )
  const doc = buildArchiveDocument(
    meeting('a', '[LG화학] 점검'),
    [
      speaker('algorithm', 'The algorithm works.'),
      speaker('chem', 'LG Chem 일정을 봅시다.'),
      speaker('partial', '데이터 정리'),
      speaker('words', '로봇에서 모은 데이터를 파이프라인에 올립니다.'),
      speaker('mine', '예산 승인', { speaker: 'me' }),
    ],
    topics
  )
  assert.deepEqual(
    doc.topics.map((t) => t.messageId),
    ['chem', undefined, undefined, 'chem', 'words']
  )
  assert.equal(searchArchive([doc], { q: '피지컬' }).results.length, 0)
  assert.equal(searchArchive([doc], { q: 'physical' }).results.length, 1)
})

test('subjects found across most of the archive do not relate meetings by themselves', () => {
  const docs = Array.from({ length: 12 }, (_, i) =>
    buildArchiveDocument(
      meeting('m' + i, '점검 ' + i),
      [],
      [
        { key: 'broad', label: 'broad' },
        ...(i < 2 ? [{ key: 'rare', label: 'rare' }] : []),
        ...(i < 3 ? [{ key: 'some', label: 'some' }] : []),
      ]
    )
  )
  const page = searchArchive(docs, { relatedTo: 'm0' }, docs[0])
  assert.equal(page.results.length, 11)
  const ranked = rankRelated(page.results, page.corpus)
  assert.deepEqual(
    ranked.map((r) => [r.meetingId, r.matchedTopics]),
    [
      ['m1', ['rare', 'some']],
      ['m2', ['some']],
    ]
  )
  // The count offered in the list equals what opening it shows.
  assert.equal(relatedCounts(docs).get('m0'), ranked.length)
  assert.equal(relatedCounts(docs).get('m5'), 0)
})

test('similar content orders tag matches and fills in only where tags lead to too few', () => {
  const pack = (...v) => Buffer.from(Int8Array.from(v)).toString('base64')
  const doc = (id, tags, vector) => ({
    ...buildArchiveDocument(
      meeting(id, '점검 ' + id),
      [],
      tags.map((key) => ({ key, label: key }))
    ),
    ...(vector && { vector }),
  })
  const near = pack(120, -40)
  const far = pack(-40, 120)
  const docs = [
    doc('source', ['a'], pack(127, -30)),
    doc('far', ['a'], far),
    doc('near', ['a'], near),
    doc('close', ['b'], near),
    doc('closer', ['c'], pack(127, -30)),
    doc('unrelated', ['d'], far),
    doc('unread', ['e']),
  ]
  const related = (list, topic) => archiveView(list, { relatedTo: 'source', topic }).items
  const rows = related(docs)
  const ids = rows.map((r) => r.meetingId)
  assert.ok(ids.indexOf('near') < ids.indexOf('far'))
  // Two share a tag, so one more is added: the closest.
  assert.deepEqual([...ids].sort(), ['closer', 'far', 'near'])
  assert.deepEqual(rows.find((r) => r.meetingId === 'closer').matchedTopics, [])
  assert.equal(relatedCounts(docs).get('source'), rows.length)
  // A tag filter narrows these results and never adds to them.
  assert.deepEqual(related(docs, 'b'), [])
  assert.deepEqual(
    related(docs, 'c').map((r) => [r.meetingId, r.matchedTopics]),
    [['closer', []]]
  )
  const enough = [...docs.slice(0, -1), doc('third', ['a'], far)]
  assert.ok(!related(enough).some((r) => r.meetingId === 'closer'))
  assert.equal(relatedCounts(enough).get('source'), 3)
})

test('search finds a late utterance and the matching passage beyond the initial quote', () => {
  const messages = Array.from({ length: 170 }, (_, i) =>
    speaker('id' + i, '파일럿 일정을 논의합니다.')
  )
  messages[81].originalText = 'Budget '.repeat(90) + 'ORBIT-X was approved.'
  const doc = buildArchiveDocument(meeting('a', '일정'), messages)
  assert.ok(needsTranscript(doc, 'ORBIT'))
  assert.equal(needsTranscript(doc, '인사기밀'), false)
  const { results } = searchArchive([withTranscriptHits(doc, 'ORBIT', messages)], { q: 'ORBIT' })
  assert.equal(results[0].evidence[0].messageId, 'id81')
  assert.match(results[0].evidence[0].quote, /ORBIT-X/)
})

test('a two-word search needs both words together, across the title and one utterance', () => {
  const build = (id, title, lines) =>
    buildArchiveDocument(
      meeting(id, title),
      lines.map((line, i) => speaker(id + i, line))
    )
  const docs = [
    build('together', '점검', ['에이전트 플랫폼을 열었습니다.']),
    build('titled', '한빛 에이전트', ['플랫폼을 열었습니다.']),
    build('scattered', '점검', ['에이전트를 봅시다.', '플랫폼을 봅시다.']),
    build('single', '점검', ['플랫폼만 봅시다.']),
  ]
  const found = (q, matches) =>
    searchArchive(docs, { q }, undefined, matches).results.map((r) => r.meetingId)
  assert.deepEqual(found('에이전트 플랫폼').sort(), ['titled', 'together'])
  const semantic = new Map([['single', { similarity: 0.5, evidence: [] }]])
  assert.ok(found('에이전트 플랫폼', semantic).includes('single'))
  semantic.set('scattered', { similarity: 0.37, evidence: [] })
  semantic.set('titled', { similarity: 0.37, evidence: [] })
  const page = searchArchive(docs, { q: '에이전트 플랫폼' }, undefined, semantic)
  // The keyword match stays; the distant meaning-only match goes.
  assert.deepEqual(
    dropWeakMatches(page.results)
      .map((r) => r.meetingId)
      .sort(),
    ['single', 'titled', 'together']
  )
})

test('a long quote is clipped around its match, which is marked literally', () => {
  const parts = matchedParts('가'.repeat(200) + ' C++ 도입 ' + '나'.repeat(200), ['c++'])
  assert.deepEqual(
    parts.filter((p) => p.match).map((p) => p.text),
    ['C++']
  )
  const text = parts.map((p) => p.text).join('')
  assert.ok(text.startsWith('…') && text.endsWith('…') && text.length <= 142)
  assert.deepEqual(matchedParts('짧은 말', []), [{ text: '짧은 말', match: false }])
})

class Command {
  constructor(input) {
    this.input = input
  }
}
class GetCommand extends Command {}
class QueryCommand extends Command {}
class TransactWriteCommand extends Command {}
class BatchGetCommand extends Command {}

function fixture() {
  Object.assign(process.env, {
    MEETINGS_TABLE: 'meetings',
    ARCHIVE_TABLE: 'archive',
    MESSAGES_TABLE: 'messages',
  })
  const meetings = new Map([
    ['a', meeting('a', '파일럿')],
    ['b', { ...meeting('b', '기밀'), userId: 'other' }],
  ])
  const cache = new Map()
  const loaded = []
  let conflict
  const ddb = {
    async send({ input }) {
      if (input.RequestItems) {
        const { Keys, ConsistentRead } = input.RequestItems.meetings
        assert.ok(ConsistentRead)
        return {
          Responses: { meetings: Keys.flatMap((k) => meetings.get(k.meetingId) ?? []) },
        }
      }
      if (input.TransactItems) {
        const [check, put] = input.TransactItems
        assert.equal(check.ConditionCheck.ExpressionAttributeValues[':owner'], 'owner')
        if (conflict) {
          conflict()
          conflict = undefined
          throw Object.assign(new Error(), {
            CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
          })
        }
        cache.set(put.Put.Item.meetingId, put.Put.Item)
        return {}
      }
      if (input.IndexName) {
        assert.equal(input.ExpressionAttributeValues[':owner'], 'owner')
        if (input.ExclusiveStartKey) {
          assert.deepEqual(input.ExclusiveStartKey, { userId: 'owner', meetingId: 'a' })
          return { Items: [{ meetingId: 'b' }] } // stale index entry after a change of owner
        }
        return {
          Items: [{ meetingId: 'a' }],
          LastEvaluatedKey: { userId: 'owner', meetingId: 'a' },
        }
      }
      if (input.TableName === 'messages') {
        loaded.push(input.ExpressionAttributeValues[':m'])
        return { Items: [speaker('proof', '파일럿을 연장합니다.')] }
      }
      const table = input.TableName === 'archive' ? cache : meetings
      assert.ok(input.ConsistentRead)
      return { Item: table.get(input.Key.meetingId) }
    },
  }
  const { handler } = loadTypeScript('infra/lambda/archive/index.ts', {
    '@aws-sdk/client-dynamodb': { DynamoDBClient: class {} },
    '@aws-sdk/client-bedrock-runtime': { BedrockRuntimeClient: class {} },
    '@aws-sdk/lib-dynamodb': {
      DynamoDBDocumentClient: { from: () => ddb },
      BatchGetCommand,
      GetCommand,
      QueryCommand,
      TransactWriteCommand,
    },
    'node:crypto': crypto,
  })
  const call = (queryStringParameters = {}, user = 'owner') =>
    handler({ queryStringParameters, requestContext: { authorizer: { claims: { sub: user } } } })
  return {
    call,
    loaded,
    meetings,
    cache,
    onWrite: (f) => {
      conflict = f
    },
  }
}

test('cold and warm search, revision invalidation, owner isolation, pagination and missing meetings', async () => {
  const { call, loaded, meetings, cache } = fixture()
  assert.equal((await call({}, '')).statusCode, 401)
  const first = JSON.parse((await call({ q: '파일럿' })).body)
  assert.equal(first.nextCursor, 'a')
  assert.equal(first.results[0].evidence[0].messageId, 'proof')
  assert.equal((await call({ relatedTo: 'b' })).statusCode, 404)
  assert.deepEqual(JSON.parse((await call({ cursor: 'a' })).body).results, [])
  await call()
  assert.deepEqual(loaded, ['a'])
  meetings.get('a').title = '수정된 제목'
  assert.equal(JSON.parse((await call()).body).results[0].title, '수정된 제목')
  assert.deepEqual(loaded, ['a', 'a'])
  meetings.delete('a')
  assert.ok(cache.has('a'))
  assert.equal((await call({ relatedTo: 'a' })).statusCode, 404)
  assert.equal(JSON.parse((await call()).body).results.length, 0)
})

test('stamps reveal only owned meetings and change with their content; ids check the owner', async () => {
  const { call, meetings } = fixture()
  const stamps = async () => JSON.parse((await call({ stamps: '1' })).body).stamps
  const before = await stamps()
  assert.deepEqual(Object.keys(before), ['a'])
  assert.deepEqual(await stamps(), before)
  const { entries } = JSON.parse((await call({ ids: 'a,b' })).body)
  assert.deepEqual(Object.keys(entries), ['a'])
  assert.equal(entries.a.stamp, before.a)
  assert.equal(entries.a.topicsPending, true)
  assert.equal(entries.a.doc.remainingVocabulary, '')
  meetings.get('a').brief = '새 요약'
  assert.notEqual((await stamps()).a, before.a)
  assert.equal(
    (
      await call({
        ids: Array(13)
          .fill(0)
          .map((_, i) => i)
          .join(),
      })
    ).statusCode,
    400
  )
})

test('a return visit asks once and downloads only changed or unfinished meetings', async () => {
  const stamps = Object.fromEntries(Array.from({ length: 30 }, (_, i) => ['m' + i, 'v1']))
  const requests = []
  const client = {
    stamps: async () => ({ stamps: { ...stamps } }),
    documents: async (ids) => {
      requests.push(ids)
      const shown = ids.filter((id) => id !== 'm29')
      return {
        entries: Object.fromEntries(
          shown.map((id) => [
            id,
            {
              stamp: stamps[id],
              doc: { meetingId: id },
              ...(id === 'm1' && { topicsPending: true }),
            },
          ])
        ),
      }
    },
  }
  const first = await syncArchive(client, {})
  assert.deepEqual(requests.map((r) => r.length).sort(), [12, 12, 6])
  assert.equal(first.m29.doc, null)
  requests.length = 0
  stamps.m5 = 'v2'
  delete stamps.m6
  const second = await syncArchive(client, first)
  assert.deepEqual(requests, [['m1', 'm5']])
  assert.equal(second.m6, undefined)
  assert.equal(second.m5.stamp, 'v2')
})

test('a sign-out or account switch in another tab cannot write meetings back', async (t) => {
  const storage = Object.create({
    getItem(key) {
      return this[key] ?? null
    },
    setItem(key, value) {
      this[key] = value
    },
    removeItem(key) {
      delete this[key]
    },
  })
  globalThis.localStorage = storage
  t.after(() => delete globalThis.localStorage)
  let account = 'alice'
  let onDownload = () => {}
  const client = {
    stamps: async () => ({ stamps: { m1: 'v1' } }),
    documents: async () => {
      onDownload()
      return { entries: { m1: { stamp: 'v1', doc: { title: 'secret' } } } }
    },
  }
  const shown = []
  const refresh = () =>
    refreshArchive(
      'alice',
      client,
      {},
      () => account === 'alice',
      (e) => shown.push(e)
    )

  await refresh()
  assert.equal(readArchive('alice').m1.doc.title, 'secret')
  for (const next of [null, 'bob']) {
    account = 'alice'
    shown.length = 0
    onDownload = () => {
      account = next
    }
    await assert.rejects(refresh(), /account changed/)
    assert.deepEqual(Object.keys(storage), [])
    assert.ok(shown.every((e) => !e.m1))
  }
  account = 'alice'
  onDownload = () => {}
  await refresh()
  onDownload = () => {
    throw new Error('API 401: expired')
  }
  await assert.rejects(refresh(), /401/)
  assert.deepEqual(Object.keys(storage), [])
  onDownload = () => {
    throw new Error('API 503: busy')
  }
  await assert.rejects(refresh(), /503/)
  assert.deepEqual(Object.keys(storage), ['transmeet-archive:alice'])
})

test('browsing the downloaded library matches the server, with evidence and combined search', () => {
  const build = (id, topics) =>
    buildArchiveDocument(
      meeting(id, '점검 ' + id),
      [speaker(id + '1', '인사말'), speaker(id + '2', '한빛 도입을 검토합니다.')],
      topics.map((label) => ({ key: label, label }))
    )
  const full = [build('a', ['한빛', '예산']), build('b', ['한빛']), build('c', ['예산'])]
  const docs = full.map(libraryDocument)
  assert.deepEqual(
    docs[0].evidence.map((e) => e.messageId),
    ['a2']
  )
  const view = archiveView(docs, { relatedTo: 'a', topic: '한빛' })
  assert.deepEqual(
    view.items.map((r) => [r.meetingId, r.evidence[0].messageId]),
    [['b', 'b2']]
  )
  assert.deepEqual(view.topics.map((t) => t.key).sort(), ['예산', '한빛'])
  const found = searchArchive(full, { q: '점검' }).results
  assert.deepEqual(
    archiveView(docs, { topic: '예산' }, found)
      .items.map((r) => r.meetingId)
      .sort(),
    ['a', 'c']
  )
})

test('concurrent deletion during first index build cannot recreate searchable memory', async () => {
  const { call, cache, meetings, onWrite } = fixture()
  onWrite(() => meetings.delete('a'))
  assert.deepEqual(JSON.parse((await call()).body).results, [])
  assert.equal(cache.size, 0)
})

const tagged = (id, title, labels, createdAt = '2026-12-01T09:00:00Z', decisions) => ({
  ...buildArchiveDocument(
    { meetingId: id, title, group: groupOf(title), createdAt },
    [],
    labels.map((label) => ({ key: label.toLowerCase(), label }))
  ),
  ...(decisions && { digest: { topics: [], decisions } }),
})

test('groups and tags are counted under each other without shrinking either list', () => {
  const docs = [
    tagged('a', '[한빛 전자] 가', ['RAG', '평가'], '2026-12-03T09:00:00Z'),
    tagged('b', '[한빛전자] 나', ['RAG'], '2026-12-02T09:00:00Z'),
    tagged('c', '[누리은행] 다', ['평가'], '2026-12-01T09:00:00Z'),
    tagged('d', '라', ['보안'], '2026-11-01T09:00:00Z'),
  ]
  const { all } = archiveView(docs, {})
  const plain = archiveFacets(docs, all, {})
  const both = archiveFacets(docs, all, { group: '한빛전자', topic: '평가' })
  const counts = (facets) => facets.map((f) => [f.label, f.count])
  assert.deepEqual(counts(plain.groups), [
    ['한빛 전자', 2],
    ['누리은행', 1],
  ])
  assert.deepEqual(counts(both.groups), [
    ['한빛 전자', 1],
    ['누리은행', 1],
  ])
  assert.deepEqual(
    both.topics.map((t) => t.key),
    plain.topics.map((t) => t.key)
  )
  assert.deepEqual(Object.fromEntries(counts(both.topics)), { RAG: 2, 평가: 1, 보안: 0 })
  assert.equal(both.groupTotal, 2)
})

test('several tags gather the meetings that carry any of them', () => {
  const docs = [
    tagged('a', '가', ['RAG', '평가']),
    tagged('b', '나', ['RAG']),
    tagged('c', '다', ['평가', '보안']),
  ]
  const ids = (topic) => archiveView(docs, { topic }).items.map((r) => r.meetingId)
  assert.deepEqual(ids(['평가', '보안']).sort(), ['a', 'c'])
  assert.deepEqual(ids(['rag', '보안']).sort(), ['a', 'b', 'c'])
  assert.equal(ids([]).length, 3)
  assert.deepEqual(toggleTopic(toggleTopic('rag', '평가'), 'rag'), ['평가'])
  const url = new URL(archiveUrl({ topic: ['a,b', 'c'], group: '' }), 'http://x')
  assert.deepEqual(url.searchParams.getAll('topic'), ['a,b', 'c'])
  assert.equal(archiveUrl({ topic: [] }), '/archive/')
})

test('a group filter leaves the ranking of related meetings to the whole archive', () => {
  const docs = [
    tagged('a', '[한빛] 가', ['RAG', '평가']),
    tagged('b', '[누리] 나', ['RAG', '평가']),
    tagged('c', '[한빛] 다', ['평가']),
  ]
  const { all } = archiveView(docs, { relatedTo: 'a' })
  assert.deepEqual(
    all.map((r) => r.meetingId),
    ['b', 'c']
  )
  assert.deepEqual(
    archiveFacets(docs, all, {}).groups.map((g) => g.count),
    [1, 1]
  )
})

test('a period is recent days or one month, and unknown values are dropped', () => {
  const now = new Date(2026, 11, 25, 15)
  const at = (...date) => ({ createdAt: new Date(...date).toISOString() })
  assert.equal(inPeriod(at(2026, 11, 19, 0, 1), '7d', now), true)
  assert.equal(inPeriod(at(2026, 11, 18, 23, 59), '7d', now), false)
  assert.equal(inPeriod(at(2026, 10, 30, 23), '2026-11', now), true)
  assert.equal(inPeriod(at(2026, 11, 1), '2026-11', now), false)
  assert.equal(inPeriod({ createdAt: '' }, '90d', now), false)
  assert.equal(inPeriod({ createdAt: '' }, '', now), true)
  assert.deepEqual(['30d', '2026-12', '2026-13', '5d', null].map(parsePeriod), [
    '30d',
    '2026-12',
    '',
    '',
    '',
  ])
})

test('month counts ignore the chosen month so another can be picked', () => {
  const docs = [
    tagged('a', '가', [], new Date(2026, 11, 5).toISOString()),
    tagged('b', '나', [], new Date(2027, 0, 5).toISOString()),
  ]
  const { months } = archiveOverview([docs[1]], [], new Date(2027, 0, 25), docs)
  assert.deepEqual(
    months.slice(-2).map((m) => [m.key, m.label, m.count]),
    [
      ['2026-12', '12월', 1],
      ['2027-01', '1월', 1],
    ]
  )
})

test('the overview gathers recent decisions, subjects and six months', () => {
  const docs = [
    tagged('old', '[한빛] 가', ['RAG'], '2026-07-01T09:00:00Z', ['오래된 결정']),
    tagged('bad', '날짜 없음', ['RAG'], '', ['날짜 없는 결정']),
    tagged('new', '[한빛] 나', ['내부', 'RAG', '평가'], '2026-12-20T09:00:00Z', ['1', '2', '3']),
    tagged('mid', '[누리] 다', ['평가'], '2026-11-20T09:00:00Z', ['4']),
  ]
  const { topics } = archiveFacets(docs, archiveView(docs, {}).all, {})
  const view = archiveOverview(docs, topics, new Date(2026, 11, 25))
  assert.deepEqual(
    view.decisions.map((d) => d.text),
    ['1', '2', '4', '오래된 결정', '날짜 없는 결정']
  )
  assert.deepEqual(
    view.topics.map((t) => [t.label, t.count]),
    [
      ['RAG', 3],
      ['평가', 2],
    ]
  )
  assert.deepEqual(
    view.months.map((m) => [m.label, m.count]),
    [
      ['7월', 1],
      ['8월', 0],
      ['9월', 0],
      ['10월', 0],
      ['11월', 1],
      ['12월', 1],
    ]
  )
})
