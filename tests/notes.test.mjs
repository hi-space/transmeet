import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

test('meeting reload preserves notes missing from a server snapshot, including failed saves', () => {
  const { mergeNotesAfterLoad } = loadTypeScript('src/lib/notes.ts')
  const failed = {
    id: 'failed',
    noteOnly: true,
    noteSaveState: 'error',
    timestamp: '2026-11-21T00:00:01Z',
  }
  const pending = {
    id: 'pending',
    noteOnly: true,
    noteSaveState: 'saving',
    timestamp: '2026-11-21T00:00:02Z',
  }
  const saved = { id: 'saved', noteOnly: true, timestamp: '2026-11-21T00:00:03Z' }
  const result = mergeNotesAfterLoad(
    [saved],
    [failed, pending, { ...saved, noteSaveState: 'error' }]
  )
  assert.deepEqual(result, [failed, pending, saved])
})

test('reopening a meeting preserves separate plain notes and their display mode', () => {
  const { toMeeting } = loadTypeScript('src/lib/api.ts', { '@/lib/cognito': {} })
  const meeting = toMeeting({
    meetingId: 'm1',
    title: 'Notes',
    createdAt: '2026-11-21T00:00:00Z',
    messages: [1, 2].map((i) => ({
      id: `note-${i}`,
      speaker: 'me',
      originalText: `메모 ${i}`,
      translatedText: '',
      noteOnly: true,
      timestamp: `2026-11-21T00:00:0${i}Z`,
    })),
  })
  assert.equal(meeting.messages.length, 2)
  assert.ok(meeting.messages.every((m) => m.noteOnly))
  assert.deepEqual(
    meeting.messages.map((m) => m.original),
    ['메모 1', '메모 2']
  )
})
