import type { ArchiveDocument } from './archive'

// The browser keeps each meeting's topics and asks only which meetings changed. Browsing by topic or
// related meeting then needs no request. Only a text search reads transcripts on the server.
export interface ArchiveEntry {
  stamp: string
  doc: ArchiveDocument | null // null: the meeting has nothing to show
  topicsPending?: boolean
}
export type ArchiveEntries = Record<string, ArchiveEntry>

export interface ArchiveClient {
  stamps(): Promise<{ stamps: Record<string, string> }>
  documents(ids: string[]): Promise<{ entries: ArchiveEntries }>
}

const PREFIX = 'transmeet-archive:'
const VERSION = 1
const CHUNK = 12
const PARALLEL = 3

export function readArchive(owner: string): ArchiveEntries {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFIX + owner) || 'null')
    return saved?.version === VERSION ? saved.entries : {}
  } catch {
    return {}
  }
}

export function saveArchive(owner: string, entries: ArchiveEntries) {
  try {
    clearArchive(owner)
    localStorage.setItem(PREFIX + owner, JSON.stringify({ version: VERSION, entries }))
  } catch {
    // Full or blocked storage costs speed on the next visit, nothing else.
  }
}

function removeArchive(owner: string) {
  try {
    localStorage.removeItem(PREFIX + owner)
  } catch {
    // Storage is blocked, so nothing was saved.
  }
}

// Meeting content must not outlive the session of the person it belongs to.
export function clearArchive(exceptOwner?: string) {
  try {
    for (const key of Object.keys(localStorage))
      if (key.startsWith(PREFIX) && key !== PREFIX + exceptOwner) localStorage.removeItem(key)
  } catch {
    // Storage is blocked, so nothing was saved.
  }
}

// Another tab can sign out or switch accounts during a sync. Requests carry the account signed in at
// that moment, so accept and save a response only while it is still the owner's.
export async function refreshArchive(
  owner: string,
  client: ArchiveClient,
  known: ArchiveEntries,
  isOwner: () => boolean,
  onUpdate: (entries: ArchiveEntries) => void
) {
  let latest: ArchiveEntries | undefined
  let denied = false
  function check() {
    if (!isOwner()) throw new Error('Signed-in account changed')
  }
  try {
    check()
    await syncArchive(client, known, (entries) => {
      check()
      latest = entries
      onUpdate(entries)
    })
  } catch (error) {
    denied = /^API 40[13]\b/.test((error as Error).message)
    throw error
  } finally {
    // Keep what arrived even if a later part failed.
    if (denied || !isOwner()) removeArchive(owner)
    else if (latest) saveArchive(owner, latest)
  }
}

export async function syncArchive(
  client: ArchiveClient,
  known: ArchiveEntries,
  onUpdate: (entries: ArchiveEntries) => void = () => {}
): Promise<ArchiveEntries> {
  const { stamps } = await client.stamps()
  let entries: ArchiveEntries = Object.fromEntries(
    Object.entries(known).filter(([id]) => Object.hasOwn(stamps, id))
  )
  const stale = Object.keys(stamps).filter(
    (id) => entries[id]?.stamp !== stamps[id] || entries[id].topicsPending
  )
  onUpdate(entries)
  const chunks: string[][] = []
  for (let i = 0; i < stale.length; i += CHUNK) chunks.push(stale.slice(i, i + CHUNK))
  async function work() {
    for (let ids = chunks.shift(); ids; ids = chunks.shift()) {
      const page = await client.documents(ids)
      entries = { ...entries }
      for (const id of ids) entries[id] = page.entries[id] ?? { stamp: stamps[id], doc: null }
      onUpdate(entries)
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, work))
  return entries
}
