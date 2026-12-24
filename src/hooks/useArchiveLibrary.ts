import { useCallback, useEffect, useRef, useState } from 'react'
import { api, apiErrorMessage } from '@/lib/api'
import { readArchive, saveArchive, syncArchive, type ArchiveEntries } from '@/lib/archiveLibrary'

const REFRESH_AFTER_MS = 5 * 60_000
const PENDING_RETRIES = 3

export function useArchiveLibrary(owner: string, demo?: ArchiveEntries) {
  const [entries, setEntries] = useState<ArchiveEntries>(demo ?? {})
  const [loaded, setLoaded] = useState(!!demo)
  const [syncing, setSyncing] = useState(!demo)
  const [error, setError] = useState('')
  const [retries, setRetries] = useState(0)
  const latest = useRef(entries)
  const running = useRef(false)
  const syncedAt = useRef(0)

  const sync = useCallback(async () => {
    if (demo || running.current) return
    running.current = true
    setSyncing(true)
    setError('')
    const update = (next: ArchiveEntries) => {
      latest.current = next
      setEntries(next)
    }
    try {
      await syncArchive(api.archiveLibrary, latest.current, update)
      syncedAt.current = Date.now()
      setLoaded(true)
    } catch (e) {
      setError(apiErrorMessage(e, '회의를 불러오지 못했습니다.'))
    } finally {
      // Keep what arrived even if a later part failed.
      saveArchive(owner, latest.current)
      running.current = false
      setSyncing(false)
    }
  }, [owner, demo])

  useEffect(() => {
    if (demo) return
    const saved = readArchive(owner)
    if (Object.keys(saved).length) {
      latest.current = saved
      setEntries(saved)
      setLoaded(true)
    }
    sync()
    const onFocus = () => {
      if (Date.now() - syncedAt.current > REFRESH_AFTER_MS) sync()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [owner, demo, sync])

  const topicsPending = Object.values(entries).some((e) => e.topicsPending)
  useEffect(() => {
    if (syncing || error || !topicsPending || retries >= PENDING_RETRIES) return
    const timer = setTimeout(
      () => {
        setRetries((n) => n + 1)
        sync()
      },
      4000 * (retries + 1)
    )
    return () => clearTimeout(timer)
  }, [syncing, error, topicsPending, retries, sync])

  return { entries, loaded, syncing, error, topicsPending, sync }
}
