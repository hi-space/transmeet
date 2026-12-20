import type { Message } from '@/types/meeting'

/** A server snapshot may predate a save or omit failed notes that still need retrying. */
export function mergeNotesAfterLoad(loaded: Message[], current: Message[]): Message[] {
  const loadedIds = new Set(loaded.map((message) => message.id))
  return [
    ...loaded,
    ...current.filter((message) => message.noteOnly && !loadedIds.has(message.id)),
  ].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
}
