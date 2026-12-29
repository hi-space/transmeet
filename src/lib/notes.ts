import type { Message, NoteSource } from '@/types/meeting'

/** 내가 적은 글(메모·질문). 회의에서 나온 발언이 아니므로 요약·페이지·제목에 넣지 않는다. */
export const isNote = (message: Pick<Message, 'speaker'>) => message.speaker === 'me'

export const spokenMessages = (messages: Message[]) =>
  messages.filter((message) => !isNote(message))

/** 내가 쓴 한국어 원문. 번역해서 보낸 글은 original 이 영어 번역이다. */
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

export const formatTime = (iso: string) =>
  new Date(iso).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false })

/** 답변을 준비하며 무엇을 찾고 있는지 */
export function lookupLabel(tool?: string, query?: string): string {
  if (tool === 'aws_docs_read') return 'AWS 문서 읽는 중…'
  const where = tool === 'aws_docs_search' ? 'AWS 문서' : '웹'
  return query ? `${where}에서 찾는 중: ${query}` : `${where}에서 찾는 중…`
}

/** 쓰는 중인 답변에서 아직 링크로 바뀌지 않은 근거 번호([U3], 덜 온 [W)를 가린다. */
export const hideRawCitations = (text: string) =>
  text.replace(/[ \t]*\[[UW]\d[^\]\n]*\]/g, '').replace(/[ \t]*\[(?:[UW][^\]\n]*)?$/, '')

/** 근거 발언이 지금 어느 말풍선에 있는지. 다시 열면 발언이 합쳐져 id 가 달라지므로 시각으로도 찾는다. */
export function citedMessage(
  messages: Message[],
  source: Extract<NoteSource, { kind: 'meeting' }>
): Message | undefined {
  const spoken = spokenMessages(messages)
  const at = Date.parse(source.at)
  return (
    spoken.find(
      (message) => message.id === source.messageId || message.sourceIds?.includes(source.messageId)
    ) ??
    spoken.find(
      (message) =>
        Date.parse(message.startedAt ?? message.timestamp) <= at &&
        at <= Date.parse(message.timestamp)
    )
  )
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
    qaSources: undefined,
    qaSearch: undefined,
  }
}

/** A server snapshot may predate a save or omit failed notes that still need retrying. */
export function mergeNotesAfterLoad(loaded: Message[], current: Message[]): Message[] {
  const loadedIds = new Set(loaded.map((message) => message.id))
  return current
    .filter((message) => message.noteOnly && !loadedIds.has(message.id))
    .reduce(insertNote, loaded)
}
