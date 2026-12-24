import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

const { customerChoices, isDefaultTitle, knownCustomers, splitTitle, withCustomer } =
  loadTypeScript('src/lib/meetingTitle.ts')
const startedAt = '2026-12-24T00:05:06Z'

test('choosing a customer changes only the customer part of the title', () => {
  const set = (title, customer) => withCustomer(title, customer, startedAt)
  assert.equal(set('2026. 12. 24. 오전 9:05:06', '한빛전자'), '[한빛전자]')
  assert.equal(set('출시 일정 확정', '한빛전자'), '[한빛전자] 출시 일정 확정')
  assert.equal(set('[한빛전자] 출시 일정', '새봄물산'), '[새봄물산] 출시 일정')
  assert.equal(set('[한빛전자]', '새봄물산'), '[새봄물산]')
  assert.equal(set('[한빛전자] 출시 일정', ''), '출시 일정')
  // 안건이 없으면 자동 제목 대상으로 되돌린다
  assert.ok(isDefaultTitle(set('[한빛전자]', '')))
})

test('known customers come from leading labels, newest spelling first', () => {
  const meeting = (title, day) => ({ title, startedAt: `2026-12-${day}T00:00:00Z` })
  assert.deepEqual(
    knownCustomers([
      meeting('[SK Ecoplant] 킥오프', '01'),
      meeting('[SKEcoplant]', '03'),
      meeting('[한빛전자] 리뷰', '02'),
      meeting('메모 [참고] 정리', '04'),
    ]),
    ['SKEcoplant', '한빛전자']
  )
  assert.deepEqual(splitTitle('제목만'), { customer: '', rest: '제목만' })
})

test('typing finds existing names, including one-letter typos, before adding a new one', () => {
  const known = ['새봄물산건설', '새봄물산패션', 'S1', '한빛전자']
  const names = (input) =>
    customerChoices(known, input).map((c) => (c.isNew ? `+${c.name}` : c.name))
  assert.deepEqual(names(''), known)
  assert.deepEqual(names('새봄물상건설'), ['새봄물산건설', '+새봄물상건설'])
  assert.deepEqual(names('패션'), ['새봄물산패션', '+패션'])
  assert.deepEqual(names('한빛 전자'), ['한빛전자'])
  assert.deepEqual(names('SK'), ['+SK'])
  assert.deepEqual(names('[새 회사]'), ['+새 회사'])
  assert.deepEqual(names('[]'), known)
})

const { groupByCustomer, topicLabels } = loadTypeScript('src/lib/archive.ts')
const { kindFromTitle } = loadTypeScript('src/lib/meetingTags.ts')

test('meetings group by customer, latest first, whatever the spacing of the name', () => {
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
    groupByCustomer(docs).map((g) => [g.name, g.docs.map((d) => d.meetingId)]),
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
