import assert from 'node:assert/strict'
import test from 'node:test'
import * as crypto from 'node:crypto'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

class Command { constructor(input) { this.input = input } }
class GetCommand extends Command {}
class UpdateCommand extends Command {}
class TransactWriteCommand extends Command {}

const date = '2026-12-24T01:00:00.000Z'
const window = { start: date, end: '2026-12-24T01:01:00.000Z' }
const source = { kind: 'data_source', id: 'calendar', dateProperty: 'date' }
const a = { id: 'a', title: '제품 회의', startsAt: date, invitees: ['윤아'], purpose: '출시', url: 'https://www.notion.so/a', source }
const b = { ...a, id: 'b', title: '고객 회의' }

test('capture windows use web/native part starts and byte lengths and preserve pauses', () => {
  const { recordingWindows } = loadTypeScript('infra/lambda/notion/recordingWindows.ts', { '@aws-sdk/client-s3': { S3Client: class {} } })
  const parts = [
    { Key: 'meetings/m/parts/20261224T023000000000Z-chunk.pcm', Size: 32000 },
    { Key: 'meetings/m/parts/20261224T010000000000Z-conn.pcm', Size: 1920000 },
    { Key: 'meetings/m/audio.mp3', Size: 32000 },
  ]
  assert.deepEqual(recordingWindows(parts, [
    { start: window.end, end: '2026-12-24T01:01:10.000Z' },
  ]), [
    { start: date, end: '2026-12-24T01:01:10.000Z' },
    { start: '2026-12-24T02:30:00.000Z', end: '2026-12-24T02:30:01.000Z' },
  ])
  assert.deepEqual(recordingWindows([], []), [])
})

function session({ singleEvent = false, beforeDiscovery, storedWindows = [], initialSchedule, title = 'AI 제목' } = {}) {
  let saved = initialSchedule, learned
  const meeting = { title }
  const calls = []
  const store = loadTypeScript('infra/lambda/notion/scheduleStore.ts', {
    crypto, '@aws-sdk/lib-dynamodb': { GetCommand, UpdateCommand, TransactWriteCommand },
    './recordingWindows': {
      loadRecordingWindows: async (_id, live) => [...storedWindows, ...live],
      recordingWindows: (parts, live) => { assert.deepEqual(parts, []); return live },
    },
    './schedule': {
      sourceKey: JSON.stringify,
      confirmSource: s => ({ ...s, confirmed: true }),
      discoverSchedule: async (_notion, input, options) => {
        calls.push({ ...input, previewOnly: options.previewOnly })
        await beforeDiscovery?.(input)
        return { candidates: singleEvent ? [a] : [a, b], sources: [source],
          matchId: singleEvent || input.transcript ? a.id : undefined }
      },
      readSchedulePage: async () => b,
    },
  }).scheduleStore
  const ddb = { async send(cmd) {
    if (cmd instanceof GetCommand && cmd.input.Key.meetingId) return { Item: { ...meeting } }
    if (cmd instanceof GetCommand) return { Item: { schedule: saved, scheduleId: 'w1' } }
    if (cmd instanceof TransactWriteCommand) {
      const [owner, connection, update] = cmd.input.TransactItems
      assert.equal((owner.Update ?? owner.ConditionCheck).ExpressionAttributeValues[':u'], 'owner')
      assert.equal((connection.Update ?? connection.ConditionCheck).ExpressionAttributeValues[':cid'], 'w1')
      if (connection.Update) learned = connection.Update.ExpressionAttributeValues[':source']
      const data = update.Update.ExpressionAttributeValues
      if (data[':old'] !== saved?.revision) {
        throw Object.assign(new Error('stale revision'), { name: 'TransactionCanceledException' })
      }
      saved = data[':next']
      if (owner.Update) {
        const values = owner.Update.ExpressionAttributeValues
        if (values[':title']) {
          assert.equal(values[':before'], meeting.title)
          assert.match(owner.Update.ConditionExpression, /title = :before/)
          meeting.title = values[':title']
          meeting.notionScheduleTitle = values[':source']
        }
        if (owner.Update.UpdateExpression.includes('REMOVE notionScheduleTitle')) delete meeting.notionScheduleTitle
      }
    }
    return {}
  } }
  return {
    get: (id = 'w1', settings = {}) => store(ddb, 'owner', { ...settings, scheduleId: id }, async () => ({})),
    calls, meeting, learned: () => learned,
  }
}

test('manual corrections are account-scoped and survive repeated summaries, stale editors, and unlinking', async () => {
  const s = session(), store = s.get()
  const input = { meetingId: 'm', live: [window], transcript: '출시일 논의' }
  assert.equal((await store.resolve(input)).selected.id, 'a')
  const state = await store.resolve(input)
  assert.equal(s.calls.length, 1)
  assert.equal(state.selected.source, undefined)
  const corrected = await store.choose('m', { revision: state.revision, id: 'b' })
  assert.equal(corrected.selected.id, 'b')
  assert.equal(s.learned().id, source.id)
  assert.equal((await store.resolve({ ...input, transcript: '추가 발언' })).selected.id, 'b')
  await assert.rejects(store.choose('m', { revision: state.revision, id: 'a' }), { status: 409 })
  await store.choose('m', { revision: corrected.revision, id: null })
  assert.equal((await store.resolve(input)).selected, undefined)
  assert.deepEqual((await s.get('different-workspace').get('m')).candidates, [])
})

test('no recording time never guesses from creation time, and a missed meeting accepts an explicit page link', async () => {
  const s = session(), store = s.get()
  assert.equal((await store.resolve({ meetingId: 'm', transcript: '말' })).selected, undefined)
  assert.equal(s.calls.length, 0)
  await assert.rejects(store.choose('m', { url: 'not a Notion link' }), { status: 400 })
  const chosen = await store.choose('m', { url: 'https://www.notion.so/11111111111141118111111111111111' })
  assert.equal(chosen.selected.id, 'b')
})

test('export discovers without a prior summary and reuses its linked event on subsequent saves', async () => {
  const s = session(), store = s.get()
  const input = { meetingId: 'm', live: [window], transcript: '출시일 논의' }
  assert.equal((await store.resolve(input, { reuseSelection: true })).selected.id, 'a')
  assert.equal((await store.resolve({ ...input, live: [], transcript: '' }, { reuseSelection: true })).selected.id, 'a')
  assert.equal(s.calls.length, 1)
})

test('a recording-start match is reused by summaries and exports before any audio is flushed', async () => {
  const s = session({ singleEvent: true }), store = s.get()
  const input = { meetingId: 'm', mode: 'recordingStart', transcript: '', live: [window] }
  const match = await store.resolve(input)
  assert.equal(match.selected.title, a.title)
  assert.deepEqual((await store.get('m')).selected.invitees, a.invitees)
  assert.equal((await store.resolve({ meetingId: 'm', transcript: 'hello' })).revision, match.revision)
  assert.equal((await store.resolve(input, { reuseSelection: true })).revision, match.revision)
  assert.equal(s.calls.length, 1)
})

test('ambiguous starts skip reconnect scans and remain eligible for transcript matching', async () => {
  const s = session(), store = s.get()
  const input = { meetingId: 'm', mode: 'recordingStart', transcript: '', live: [window] }
  assert.equal((await store.resolve(input)).selected, undefined)
  await store.resolve(input)
  assert.equal(s.calls.length, 1)
  assert.equal((await store.resolve({ ...input, mode: undefined, transcript: '출시일 논의' })).selected.id, a.id)
  assert.equal(s.calls.length, 2)
})

test('only confirmed events replace the stored title, including corrections after recording', async () => {
  const s = session({ title: '[영업] AI 제목' }), store = s.get()
  s.meeting.group = '영업'
  const input = { meetingId: 'm', live: [window], transcript: '' }
  const pending = await store.resolve({ ...input, mode: 'recordingStart' })
  assert.equal(pending.meetingTitle, undefined)
  assert.equal(s.meeting.title, '[영업] AI 제목')
  const matched = await store.resolve({ ...input, transcript: '출시' })
  assert.equal(matched.meetingTitle, '[영업] 제품 회의')
  assert.equal(s.meeting.title, matched.meetingTitle)
  const corrected = await store.choose('m', { revision: matched.revision, id: b.id })
  assert.equal(s.meeting.title, '[영업] 고객 회의')
  assert.equal(s.meeting.notionScheduleTitle, b.title)
  await store.choose('m', { revision: corrected.revision, id: null })
  assert.equal(s.meeting.notionScheduleTitle, undefined)
  assert.equal(s.meeting.title, corrected.meetingTitle)
})

test('a previously linked meeting adopts its schedule title once, allowing later edits', async () => {
  const s = session({ initialSchedule: { connectionId: 'w1', revision: 'old', selectedId: a.id, candidates: [a], manual: true } })
  const store = s.get()
  assert.equal((await store.get('m')).meetingTitle, a.title)
  assert.equal(s.meeting.title, a.title)
  s.meeting.title = '직접 편집한 제목'
  assert.equal((await store.resolve({ meetingId: 'm', transcript: '' })).meetingTitle, s.meeting.title)
  assert.equal((await store.get('m')).revision, 'old')
  assert.equal(s.calls.length, 0)
})

test('a transcript match survives a concurrent unresolved recording-start write', async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const s = session({ beforeDiscovery: async ({ transcript }) => {
    if (transcript) { entered.resolve(); await release.promise }
  } }), store = s.get()
  const input = { meetingId: 'm', live: [window], transcript: '출시일 논의' }
  const summary = store.resolve(input)
  await entered.promise
  const start = await store.resolve({ ...input, mode: 'recordingStart', transcript: '' })
  assert.equal(start.selected, undefined)
  release.resolve()
  assert.equal((await summary).selected.id, a.id)
  assert.equal((await store.get('m')).selected.id, a.id)
})

test('an explicit recording retry scans the same capture window again and preserves manual corrections', async () => {
  const s = session(), store = s.get()
  const input = { meetingId: 'm', mode: 'recordingStart', transcript: '', live: [window] }
  await store.resolve(input)
  const retried = await store.resolve({ ...input, mode: 'recordingRetry' })
  assert.equal(s.calls.length, 2)
  assert.equal(s.calls[1].windows[0].start, new Date(window.start).toISOString())
  assert.deepEqual(s.calls[1].windows, s.calls[0].windows)
  await store.choose('m', { id: 'b', revision: retried.revision })
  assert.equal((await store.resolve({ ...input, mode: 'recordingRetry' })).selected.id, 'b')
  assert.equal(s.calls.length, 2)
})

test('a past meeting search uses archived capture times first, then actual speech, and is read only', async () => {
  const s = session({ singleEvent: true, storedWindows: [window] }), store = s.get()
  const past = await store.findPast('m', '회고', 'Asia/Seoul', '2020-01-01T10:00:00Z', true)
  assert.equal(past.timeBasis, 'recording')
  assert.equal(s.calls[0].previewOnly, true)
  assert.equal(past.candidates[0].id, a.id)
  assert.deepEqual(s.calls[0].windows, [window])
  assert.equal((await store.get('m')).revision, undefined)
  const legacy = session(), first = '2020-01-01T10:00:00Z'
  assert.equal((await legacy.get().findPast('m', '회의', 'Asia/Seoul', first)).timeBasis, 'speech')
  assert.equal(legacy.calls[0].windows[0].start, '2020-01-01T10:00:00.000Z')
  assert.equal((await legacy.get().findPast('m', '')).timeBasis, 'none')
  assert.equal(legacy.calls.length, 1)
})

test('a recording-start pick is replaced when the finished recording fits another event, but a manual one is not', async () => {
  // a 는 녹음 앞부분에만 걸친다
  const early = new Date(Date.parse(a.startsAt) + 50 * 60_000).toISOString()
  const late = new Date(Date.parse(early) + 90 * 60_000).toISOString()
  const picked = { ...a, endsAt: new Date(Date.parse(a.startsAt) + 3600_000).toISOString() }
  const base = { connectionId: 'w1', revision: 'old', selectedId: a.id, candidates: [picked], titleApplied: true }
  const input = { meetingId: 'm', transcript: '', live: [{ start: early, end: late }] }
  const changed = session({ initialSchedule: { ...base, atRecordingStart: true } })
  await changed.get().resolve(input)
  assert.equal(changed.calls.length, 1)
  assert.equal((await changed.get().get('m')).selected, undefined) // 둘 중 정할 수 없으면 후보로 둔다
  const only = session({ singleEvent: true, initialSchedule: { ...base, atRecordingStart: true } })
  assert.equal((await only.get().resolve(input)).selected.id, a.id)
  const fits = session({ initialSchedule: { ...base, atRecordingStart: true } })
  assert.equal((await fits.get().resolve({ ...input, live: [{ start: date, end: early }] })).selected.id, a.id)
  assert.equal(fits.calls.length, 0) // 실제 녹음과 맞으면 다시 찾지 않는다
  const manual = session({ initialSchedule: { ...base, manual: true } })
  assert.equal((await manual.get().resolve(input)).selected.id, a.id)
  assert.equal(manual.calls.length, 0)
})

test('only a picked event, or one the finished recording fits, is trusted for automatic saving', async () => {
  const at = (minutes) => new Date(Date.parse(date) + minutes * 60_000).toISOString()
  const event = { ...a, endsAt: at(60) }
  const trusted = (saved, storedWindows) => session({ storedWindows, initialSchedule: {
    connectionId: 'w1', revision: 'r', selectedId: a.id, candidates: [event], titleApplied: true, ...saved } }).get().trusted('m')
  assert.equal(await trusted({ atRecordingStart: true }, [{ start: at(-3), end: at(55) }]), true)
  assert.equal(await trusted({ atRecordingStart: true }, [{ start: at(50), end: at(140) }]), false)
  assert.equal(await trusted({ atRecordingStart: true }, []), false)
  assert.equal(await trusted({ manual: true }, []), true)
  assert.equal(await trusted({ manual: true, selectedId: undefined }, []), false)
})

test('the export table is left out of the schedule search unless it is also the calendar', async () => {
  for (const calendar of [undefined, true]) {
    const s = session()
    const store = s.get('w1', { scheduleSources: [source], table: { id: source.id, calendar } })
    await store.resolve({ meetingId: 'm', live: [window], transcript: '출시일 논의' })
    assert.deepEqual([s.calls[0].exclude, s.calls[0].sources.length], calendar ? [undefined, 1] : [source.id, 0])
  }
})

test('a linked schedule title never replaces the group set by hand', async () => {
  const cases = [
    [{ title: '[한빛전자]', group: '한빛전자' }, '[한빛전자] 제품 회의'],
    [{ title: '착수', group: '한빛전자' }, '[한빛전자] 제품 회의'],
    [{ title: '[한빛전자] 착수', group: '' }, '제품 회의'],
    [{ title: '[한빛전자] 착수' }, '제품 회의'],
  ]
  for (const [before, title] of cases) {
    const s = session({ singleEvent: true })
    Object.assign(s.meeting, before)
    await s.get().resolve({ meetingId: 'm', live: [window], transcript: '출시일 논의' })
    assert.equal(s.meeting.title, title)
    assert.equal(s.meeting.group, before.group)
  }
})
