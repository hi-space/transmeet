import type { Message } from '@/types/meeting'

/** 내가 적은 글(메모·질문). 회의에서 나온 발언이 아니므로 요약·페이지·제목에 넣지 않는다. */
export const isNote = (message: Pick<Message, 'speaker'>) => message.speaker === 'me'

export const spokenMessages = (messages: Message[]) =>
  messages.filter((message) => !isNote(message))

/** 내가 쓴 한국어 원문. 답변받기로 보낸 글은 original 이 영어 번역이다. */
export const noteText = (note: Message) =>
  note.noteOnly ? note.original : note.translation || note.original

/** 메모를 그 순간의 자리(먼저 시작한 마지막 말풍선 뒤)에 끼워 넣는다. */
export function insertNote(messages: Message[], note: Message): Message[] {
  const at = Date.parse(note.timestamp)
  let index = messages.length
  while (
    index > 0 &&
    Date.parse(messages[index - 1].startedAt ?? messages[index - 1].timestamp) > at
  )
    index--
  return [...messages.slice(0, index), note, ...messages.slice(index)]
}

/** 메모를 남길 때 나온 말 — 바로 앞 발언. 대화 전에 쓴 메모면 없다. */
export function noteAnchor(messages: Message[], noteId: string): Message | undefined {
  const index = messages.findIndex((message) => message.id === noteId)
  return messages.slice(0, Math.max(index, 0)).findLast((message) => !isNote(message))
}

/** 메모 직전의 말이 보이도록 긴 발언은 앞이 아니라 뒤쪽을 남긴다. */
export function anchorSnippet(message: Message, max = 80): string {
  const text = (message.translation || message.original).replace(/\s+/g, ' ').trim()
  return text.length > max ? `…${text.slice(-max).trimStart()}` : text
}

/** 수정한 글은 순수 메모가 된다 — 예전 영어 번역과 답변은 새 글과 맞지 않는다. */
export function applyNoteEdit(note: Message, text: string, editedAt: string): Message {
  return {
    ...note,
    original: text,
    translation: '',
    detectedLanguage: undefined,
    noteOnly: true,
    editedAt,
    qaResponse: undefined,
    qaStreamPhase: undefined,
  }
}

/** A server snapshot may predate a save or omit failed notes that still need retrying. */
export function mergeNotesAfterLoad(loaded: Message[], current: Message[]): Message[] {
  const loadedIds = new Set(loaded.map((message) => message.id))
  return current
    .filter((message) => message.noteOnly && !loadedIds.has(message.id))
    .reduce(insertNote, loaded)
}
