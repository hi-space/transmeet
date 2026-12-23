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

const at = (second) => `2026-11-21T00:00:${String(second).padStart(2, '0')}Z`
const said = (id, second, extra = {}) => ({
  id,
  speaker: 'speaker1',
  original: `발언 ${id}`,
  translation: '',
  timestamp: at(second),
  ...extra,
})
const memo = (second) => ({
  id: 'memo',
  speaker: 'me',
  noteOnly: true,
  original: '메모',
  translation: '',
  timestamp: at(second),
})

test('a note lands beside what was being said when writing began', () => {
  const { insertNote, noteAnchor } = loadTypeScript('src/lib/notes.ts')
  const talk = [said('a', 1), said('b', 10), said('c', 30)]
  const placed = insertNote(talk, memo(12))
  assert.deepEqual(
    placed.map((m) => m.id),
    ['a', 'b', 'memo', 'c']
  )
  assert.equal(noteAnchor(placed, 'memo').id, 'b')
  assert.equal(noteAnchor(insertNote(talk, memo(0)), 'memo'), undefined)
  // 여러 발언을 합친 말풍선은 끝난 시각이 메모보다 늦어도 먼저 시작했으면 그 말풍선에 붙는다
  const merged = [said('a', 1), said('b', 40, { startedAt: at(10) })]
  assert.equal(noteAnchor(insertNote(merged, memo(20)), 'memo').id, 'b')
})

test('editing a note turns it into a plain note without the old translation or answer', () => {
  const { applyNoteEdit, noteText, spokenMessages } = loadTypeScript('src/lib/notes.ts')
  const question = {
    ...memo(5),
    noteOnly: false,
    original: 'Who decided?',
    translation: '누가 정했지?',
    qaResponse: '답변',
  }
  assert.equal(noteText(question), '누가 정했지?')
  const edited = applyNoteEdit(question, '담당자 확인', at(9))
  assert.equal(noteText(edited), '담당자 확인')
  assert.equal(edited.translation, '')
  assert.equal(edited.qaResponse, undefined)
  assert.equal(edited.editedAt, at(9))
  assert.deepEqual(spokenMessages([said('a', 1), edited]).length, 1)
})
