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

function session() {
  let saved, learned
  const calls = []
  const store = loadTypeScript('infra/lambda/notion/scheduleStore.ts', {
    crypto, '@aws-sdk/lib-dynamodb': { GetCommand, UpdateCommand, TransactWriteCommand },
    './recordingWindows': { loadRecordingWindows: async (_id, live) => live },
    './schedule': {
      sourceKey: JSON.stringify,
      confirmSource: s => ({ ...s, confirmed: true }),
      discoverSchedule: async (_notion, input) => {
        calls.push(input)
        return { candidates: [a, b], sources: [source], matchId: input.transcript ? a.id : undefined }
      },
      readSchedulePage: async () => b,
    },
  }).scheduleStore
  const ddb = { async send(cmd) {
    if (cmd instanceof GetCommand) return { Item: { schedule: saved } }
    if (cmd instanceof TransactWriteCommand) {
      const [owner, connection, update] = cmd.input.TransactItems
      assert.equal((owner.Update ?? owner.ConditionCheck).ExpressionAttributeValues[':u'], 'owner')
      assert.equal((connection.Update ?? connection.ConditionCheck).ExpressionAttributeValues[':cid'], 'w1')
      if (connection.Update) learned = connection.Update.ExpressionAttributeValues[':source']
      const data = update.Update.ExpressionAttributeValues
      if (data[':old']) assert.equal(data[':old'], saved.revision)
      saved = data[':next']
    }
    return {}
  } }
  return {
    get: (id = 'w1') => store(ddb, 'owner', { scheduleId: id }, async () => ({})),
    calls, learned: () => learned,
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
