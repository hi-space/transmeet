import { createHash } from 'node:crypto'
import type { StoredMessage } from '../shared/messages'
import { VECTOR_VERSION } from './vectorConfig'

export interface PassageRef {
  id: string
  timestamp: string
  start: number
  end: number
}

// DynamoDB maps have no field order. Hash an ordered tuple for each reference.
export function passageId(refs: PassageRef[], text: string) {
  const coordinates = refs.map(({ id, timestamp, start, end }) => [id, timestamp, start, end])
  return createHash('sha256')
    .update(JSON.stringify([VECTOR_VERSION, coordinates, text]))
    .digest('hex')
}

export function passages(messages: StoredMessage[]) {
  const result: { chunkId: string; text: string; refs: PassageRef[] }[] = []
  let refs: PassageRef[] = []
  let parts: string[] = []
  function flush() {
    if (!refs.length) return
    const text = parts.join('\n')
    const chunkId = passageId(refs, text)
    result.push({ chunkId, text, refs })
    refs = []
    parts = []
  }
  for (const m of messages) {
    if (m.speaker === 'me' || m.noteOnly || !m.id || !m.timestamp || !m.originalText?.trim())
      continue
    const previous = refs.at(-1)
    if (previous && Date.parse(m.timestamp) - Date.parse(previous.timestamp) > 120_000) flush()
    let start = 0
    while (start < m.originalText.length) {
      let end = Math.min(start + 480, m.originalText.length)
      if (end < m.originalText.length) {
        const space = m.originalText.lastIndexOf(' ', end)
        if (space > start + 240) end = space
        else if (/[\uD800-\uDBFF]/.test(m.originalText[end - 1])) end--
      }
      const part = m.originalText.slice(start, end).trim()
      if (part) {
        parts.push(part)
        refs.push({ id: m.id, timestamp: m.timestamp, start, end })
      }
      start = end
      // Keep split spans individually addressable even when they share a message ID.
      if (refs.length === 3 || end < m.originalText.length) flush()
    }
  }
  flush()
  return result
}
