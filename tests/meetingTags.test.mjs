import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

const { groupChoices, isDefaultTitle, knownGroups, splitTitle, withGroup } =
  loadTypeScript('src/lib/meetingTitle.ts')
const startedAt = '2026-12-24T00:05:06Z'

test('choosing a group changes only the group part of the title', () => {
  const set = (title, group) =>
    withGroup({ title, group: splitTitle(title).group }, group, startedAt)
  assert.equal(set('2026. 12. 24. 오전 9:05:06', '한빛전자'), '[한빛전자]')
  assert.equal(set('출시 일정 확정', '한빛전자'), '[한빛전자] 출시 일정 확정')
  assert.equal(set('[한빛전자] 출시 일정', '새봄물산'), '[새봄물산] 출시 일정')
  assert.equal(set('[한빛전자]', '새봄물산'), '[새봄물산]')
  assert.equal(set('[한빛전자] 출시 일정', ''), '출시 일정')
  // 안건이 없으면 자동 제목 대상으로 되돌린다
  assert.ok(isDefaultTitle(set('[한빛전자]', '')))
})

test('known groups are the chosen ones, newest spelling first', () => {
  const meeting = (title, day) => ({
    title,
    group: splitTitle(title).group,
    startedAt: `2026-12-${day}T00:00:00Z`,
  })
  assert.deepEqual(
    knownGroups([
      meeting('[SK Ecoplant] 킥오프', '01'),
      meeting('[SKEcoplant]', '03'),
      meeting('[한빛전자] 리뷰', '02'),
      meeting('메모 [참고] 정리', '04'),
    ]),
    ['SKEcoplant', '한빛전자']
  )
  assert.deepEqual(splitTitle('제목만'), { group: '', rest: '제목만' })
})

test('typing finds existing names, including one-letter typos, before adding a new one', () => {
  const known = ['새봄물산건설', '새봄물산패션', 'S1', '한빛전자']
  const names = (input) => groupChoices(known, input).map((c) => (c.isNew ? `+${c.name}` : c.name))
  assert.deepEqual(names(''), known)
  assert.deepEqual(names('새봄물상건설'), ['새봄물산건설', '+새봄물상건설'])
  assert.deepEqual(names('패션'), ['새봄물산패션', '+패션'])
  assert.deepEqual(names('한빛 전자'), ['한빛전자'])
  assert.deepEqual(names('SK'), ['+SK'])
  assert.deepEqual(names('[새 회사]'), ['+새 회사'])
  assert.deepEqual(names('[]'), known)
})

const { groupByName, topicLabels } = loadTypeScript('src/lib/archive.ts')
const { kindFromTitle } = loadTypeScript('src/lib/meetingTags.ts')

test('meetings group by group, latest first, whatever the spacing of the name', () => {
  const doc = (meetingId, title, createdAt, labels = []) => ({
    meetingId,
    title,
    group: splitTitle(title).group,
    createdAt,
    topics: labels.map((label) => ({ key: label, label })),
  })
  const docs = [
    doc('1', '[새봄 물산] 킥오프', '2026-12-01', ['새봄 물산', '챗봇']),
    doc('2', '[한빛전자] 점검', '2026-12-02', ['챗봇']),
    doc('3', '[새봄물산] 오픈', '2026-12-03', ['게이트웨이']),
    doc('4', '제목만', '2026-12-04'),
  ]
  assert.deepEqual(
    groupByName(docs).map((g) => [g.name, g.docs.map((d) => d.meetingId)]),
    [
      ['새봄물산', ['3', '1']],
      ['한빛전자', ['2']],
    ]
  )
  assert.deepEqual(topicLabels(docs), ['챗봇', '게이트웨이'])
})

test('a kind written in the title wins over the model', () => {
  for (const title of ['[한빛] internal sync', '1:1 w/ 민수', '한빛 내부 회의'])
    assert.equal(kindFromTitle(title), 'internal')
  for (const title of ['한빛 11:15 시작', 'International 행사', '사내부터 확산'])
    assert.equal(kindFromTitle(title), undefined)
})

const { planTagChange } = loadTypeScript('src/lib/tagManagement.ts')
const { groupByTopic } = loadTypeScript('src/lib/archive.ts')

test('meetings also gather by topic, apart from the names of groups', () => {
  const doc = (meetingId, title, createdAt, labels) => ({
    meetingId,
    title,
    group: splitTitle(title).group,
    createdAt,
    topics: labels.map((label) => ({ key: label, label })),
  })
  const groups = groupByTopic([
    doc('1', '[플랫폼팀] 주간', '2026-12-01', ['플랫폼팀', '챗봇']),
    doc('2', '회고', '2026-12-03', ['챗봇', '플랫폼팀']),
    doc('3', '회고', '2026-12-02', ['예산']),
  ])
  assert.deepEqual(
    groups.map((g) => [g.name, g.docs.map((d) => d.meetingId)]),
    [
      ['챗봇', ['2', '1']],
      ['예산', ['3']],
    ]
  )
})

test('a tag change edits only titles and lists set by hand; rules cover the rest', () => {
  const doc = (meetingId, title, labels, topics) => ({
    meetingId,
    title,
    group: splitTitle(title).group,
    createdAt: startedAt,
    topics: labels.map((label) => ({ key: label, label })),
    ...(topics && { tags: { topics } }),
  })
  const docs = [
    doc('1', '[새봄물상건설] 현장', ['AI Gateway']),
    doc(
      '2',
      '1:1',
      ['새봄물상건설', 'AI Gateway', 'AI 게이트웨이'],
      ['새봄물상건설', 'AI Gateway', 'AI 게이트웨이']
    ),
    doc('3', '[새봄물상건설]', []),
  ]
  assert.deepEqual(planTagChange(docs, 'group', [{ from: '새봄물상건설', to: '새봄물산건설' }]), [
    { meetingId: '1', title: '[새봄물산건설] 현장', group: '새봄물산건설' },
    { meetingId: '2', tags: { topics: ['새봄물산건설', 'AI Gateway', 'AI 게이트웨이'] } },
    { meetingId: '3', title: '[새봄물산건설]', group: '새봄물산건설' },
  ])
  const removed = planTagChange(docs, 'group', [{ from: '새봄물상건설', to: '' }])
  assert.deepEqual(
    removed.map((u) => u.meetingId),
    ['1', '3']
  )
  assert.equal(removed[0].title, '현장')
  assert.equal(removed[0].group, '')
  assert.ok(isDefaultTitle(removed[1].title))
  assert.deepEqual(
    planTagChange(docs, 'topic', [
      { from: 'AI Gateway', to: 'AI 게이트웨이' },
      { from: '새봄물상건설', to: '' },
    ]),
    [{ meetingId: '2', tags: { topics: ['AI 게이트웨이'] } }]
  )
})

const { applyTagRules, changeRules, currentTag, mergedInto, parseTagChanges } =
  loadTypeScript('src/lib/tagRules.ts')

test('tag rules follow later renames, can be undone and spare lists set by hand', () => {
  let rules = changeRules({}, [
    { from: 'Physical AI 파이프라인', to: '로봇 데이터' },
    { from: '잡담', to: '' },
  ])
  rules = changeRules(rules, [{ from: '로봇 데이터', to: '로봇 데이터 파이프라인' }])
  assert.equal(currentTag(rules, 'physical ai파이프라인'), '로봇 데이터 파이프라인')
  assert.equal(currentTag(rules, '로봇 데이터'), '로봇 데이터 파이프라인')
  assert.equal(currentTag(rules, '처음 보는 태그'), '처음 보는 태그')
  const back = changeRules(rules, [{ from: '로봇 데이터 파이프라인', to: '로봇 데이터' }])
  assert.equal(currentTag(back, '로봇 데이터'), '로봇 데이터')
  assert.equal(currentTag(changeRules(rules, [{ from: '메모', to: '잡담' }]), '잡담'), '잡담')

  // Splitting a merged name gives it back its own tag, whatever happens to the rest later.
  const split = changeRules(rules, [
    { from: 'Physical AI 파이프라인', to: 'Physical AI 파이프라인' },
  ])
  assert.deepEqual(mergedInto(rules, '로봇 데이터 파이프라인'), [
    'Physical AI 파이프라인',
    '로봇 데이터',
  ])
  assert.deepEqual(mergedInto(split, '로봇 데이터 파이프라인'), ['로봇 데이터'])
  assert.equal(currentTag(split, 'Physical AI 파이프라인'), 'Physical AI 파이프라인')
  assert.deepEqual(mergedInto(split, ''), ['잡담'])

  const topics = [
    { key: '한빛', label: '한빛' },
    { key: 'physical ai 파이프라인', label: 'Physical AI 파이프라인' },
    { key: '로봇 데이터', label: '로봇 데이터', messageId: 'm' },
    { key: '잡담', label: '잡담' },
  ]
  const doc = { title: '[한빛] 회의', group: '한빛', topics }
  const byName = changeRules(rules, [{ from: '한빛', to: '' }])
  assert.deepEqual(applyTagRules(doc, byName).topics, [
    { key: '한빛', label: '한빛' },
    { key: '로봇 데이터 파이프라인', label: '로봇 데이터 파이프라인', messageId: 'm' },
  ])
  const own = { ...doc, tags: { topics: ['잡담'] } }
  assert.equal(applyTagRules(own, byName), own)
})

test('tag changes from a request are bounded', () => {
  assert.deepEqual(parseTagChanges([{ from: ' a ', to: '' }]), [{ from: 'a', to: '' }])
  for (const bad of [
    null,
    [],
    {},
    [{ from: '', to: 'x' }],
    [{ from: 'a' }],
    [null],
    [{ from: 'a', to: 'x'.repeat(41) }],
    Array(401).fill({ from: 'a', to: 'b' }),
  ])
    assert.equal(parseTagChanges(bad), null)
})

const { relatedCounts, searchArchive } = loadTypeScript('src/lib/archive.ts')

test('who a meeting was with is a filter, not a reason to call two meetings related', () => {
  const doc = (meetingId, labels) => ({
    meetingId,
    title: meetingId,
    createdAt: startedAt,
    overview: '',
    evidence: [],
    topics: labels.map((label) => ({ key: label, label })),
  })
  const docs = [doc('a', ['행사', '챗봇']), doc('b', ['행사']), doc('c', ['고객', '챗봇'])]
  assert.deepEqual(Array.from(relatedCounts(docs)), [
    ['a', 1],
    ['b', 0],
    ['c', 1],
  ])
  const ids = (query, source) => searchArchive(docs, query, source).results.map((r) => r.meetingId)
  assert.deepEqual(ids({ relatedTo: 'a' }, docs[0]), ['c'])
  assert.deepEqual(ids({ topic: '행사' }).sort(), ['a', 'b'])
  assert.deepEqual(ids({ q: '고객' }), [])
})

test('states and our own name in a title are neither a group nor a tag', async () => {
  const { splitTitle, withGroup, groupChoices } = loadTypeScript('src/lib/meetingTitle.ts')
  const { namedTopics } = loadTypeScript('src/lib/archive.ts')
  const cases = [
    ['[Meeting] SK Intellix - 워크샵', '', 'SK Intellix - 워크샵'],
    ['[Internal Sync] 온보딩 논의', '', '온보딩 논의'],
    ['[확정][한빛전자] 착수', '한빛전자', '착수'],
    ['[한빛전자-AWS] 기술협력', '한빛전자', '기술협력'],
    ['[AWS] 발표 준비', '', '발표 준비'],
    ['[한빛전자] 착수 [2차]', '한빛전자', '착수 [2차]'],
  ]
  for (const [title, group, rest] of cases) {
    assert.deepEqual(splitTitle(title), { group, rest }, title)
    assert.deepEqual(
      namedTopics(title).map((t) => t.label),
      []
    )
  }
  const started = performance.now()
  splitTitle('[a' + ' '.repeat(200_000) + 'b]')
  splitTitle('[회의]'.repeat(50_000))
  assert.ok(performance.now() - started < 500, 'A long title must stay cheap')
  assert.equal(withGroup({ title: '[Meeting] 착수' }, '한빛전자', '2026-12-01'), '[한빛전자] 착수')
  assert.deepEqual(groupChoices(['한빛전자'], 'meeting'), [])
})

test('a group set by hand stands whatever the title says', () => {
  const { groupedTitle, meetingGroup } = loadTypeScript('src/lib/meetingTitle.ts')
  const { groupByName, inGroup, namedTopics } = loadTypeScript('src/lib/archive.ts')
  const cases = [
    // [제목, 정한 그룹, 그룹, 나머지 제목, 그룹을 붙인 제목]
    ['[한빛전자] 착수', undefined, '', '[한빛전자] 착수', '[한빛전자] 착수'],
    ['[한빛 전자] 착수', '한빛전자', '한빛전자', '착수', '[한빛 전자] 착수'],
    ['착수', '한빛전자', '한빛전자', '착수', '[한빛전자] 착수'],
    ['[새봄물산] 착수', '한빛전자', '한빛전자', '[새봄물산] 착수', '[한빛전자] [새봄물산] 착수'],
    ['[2차] 착수', '', '', '[2차] 착수', '[2차] 착수'],
  ]
  for (const [title, group, name, rest, full] of cases) {
    assert.deepEqual(meetingGroup({ title, group }), { group: name, rest })
    assert.equal(groupedTitle({ title, group }), full)
    assert.equal(namedTopics(title, group)[0]?.label ?? '', name)
  }
  const doc = (meetingId, title, group) => ({ meetingId, title, group, createdAt: startedAt, topics: [] })
  const docs = [doc('1', '착수', '한빛전자'), doc('2', '[한빛전자] 점검', ''), doc('3', '[새봄물산] 점검', '한빛전자'), doc('4', '[한빛전자] 회고')]
  assert.deepEqual(groupByName(docs).map((g) => [g.name, g.docs.length]), [['한빛전자', 2]])
  assert.deepEqual(docs.map((d) => inGroup(d, '한빛전자')), [true, false, true, false])
  assert.deepEqual(knownGroups(docs.map((d) => ({ ...d, startedAt }))), ['한빛전자'])
  // 고른 그룹이 아닌 이름 말머리는 제목에 남긴다
  assert.equal(withGroup({ title: '[2차] 착수' }, '한빛전자', startedAt), '[한빛전자] [2차] 착수')
  assert.equal(withGroup({ title: '[한빛전자] 착수' }, '한빛전자', startedAt), '[한빛전자] 착수')
  assert.equal(withGroup({ title: '[2차] 착수', group: '한빛전자' }, '', startedAt), '[2차] 착수')
  // 이름을 바꿔도 일정 제목에 적힌 다른 말머리는 그대로 둔다
  assert.deepEqual(planTagChange(docs, 'group', [{ from: '한빛전자', to: '한빛' }]), [
    { meetingId: '1', title: '착수', group: '한빛' },
    { meetingId: '3', title: '[새봄물산] 점검', group: '한빛' },
  ])
})
