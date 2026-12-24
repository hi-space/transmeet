import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

const { groupChoices, isDefaultTitle, knownGroups, splitTitle, withGroup } =
  loadTypeScript('src/lib/meetingTitle.ts')
const startedAt = '2026-12-24T00:05:06Z'

test('choosing a group changes only the group part of the title', () => {
  const set = (title, group) => withGroup(title, group, startedAt)
  assert.equal(set('2026. 12. 24. 오전 9:05:06', '한빛전자'), '[한빛전자]')
  assert.equal(set('출시 일정 확정', '한빛전자'), '[한빛전자] 출시 일정 확정')
  assert.equal(set('[한빛전자] 출시 일정', '새봄물산'), '[새봄물산] 출시 일정')
  assert.equal(set('[한빛전자]', '새봄물산'), '[새봄물산]')
  assert.equal(set('[한빛전자] 출시 일정', ''), '출시 일정')
  // 안건이 없으면 자동 제목 대상으로 되돌린다
  assert.ok(isDefaultTitle(set('[한빛전자]', '')))
})

test('known groups come from leading labels, newest spelling first', () => {
  const meeting = (title, day) => ({ title, startedAt: `2026-12-${day}T00:00:00Z` })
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

test('renaming, merging and deleting a tag touches only the meetings that carry it', () => {
  const doc = (meetingId, title, labels, tags) => ({
    meetingId,
    title,
    createdAt: startedAt,
    topics: labels.map((label) => ({ key: label, label })),
    ...(tags && { tags }),
  })
  const docs = [
    doc('1', '[새봄물상건설] 현장', ['새봄물상건설', 'AI Gateway', 'AI 게이트웨이']),
    doc('2', '[새봄물산건설]', ['내부', '새봄물산건설', '예산']),
    doc('3', '1:1', ['새봄물상건설', 'AI Gateway']),
    doc('4', '[새봄물상건설]', []),
  ]
  assert.deepEqual(
    planTagChange(docs, { type: 'group', from: '새봄물상건설', to: '새봄물산건설' }),
    [
      { meetingId: '1', title: '[새봄물산건설] 현장' },
      { meetingId: '3', tags: { topics: ['새봄물산건설', 'AI Gateway'] } },
      { meetingId: '4', title: '[새봄물산건설]' },
    ]
  )
  const removed = planTagChange(docs, { type: 'group', from: '새봄물상건설', to: '' })
  assert.deepEqual(
    removed.map((u) => u.meetingId),
    ['1', '4']
  )
  assert.equal(removed[0].title, '현장')
  assert.ok(isDefaultTitle(removed[1].title))
  assert.deepEqual(
    planTagChange(docs, { type: 'topic', from: 'AI Gateway', to: 'AI 게이트웨이' }),
    [
      { meetingId: '1', tags: { topics: ['AI 게이트웨이'] } },
      { meetingId: '3', tags: { topics: ['새봄물상건설', 'AI 게이트웨이'] } },
    ]
  )
  assert.deepEqual(planTagChange(docs, { type: 'topic', from: '예산', to: '' }), [
    { meetingId: '2', tags: { topics: ['내부'] } },
  ])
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
