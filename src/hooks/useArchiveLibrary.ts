import { useCallback, useEffect, useRef, useState } from 'react'
import { api, apiErrorMessage } from '@/lib/api'
import { readArchive, refreshArchive, type ArchiveEntries } from '@/lib/archiveLibrary'
import { isSignedInAs } from '@/lib/cognito'

const REFRESH_AFTER_MS = 5 * 60_000
const PENDING_RETRIES = 3

interface Options {
  demo?: ArchiveEntries
  /** 켜질 때까지 아무것도 받지 않는다 */
  enabled?: boolean
  /** 녹음 화면은 다른 탭에서 로그아웃해도 새로고침하지 않고 받은 내용만 비운다 */
  keepPage?: boolean
}

export function useArchiveLibrary(
  owner: string,
  { demo, enabled = true, keepPage = false }: Options = {}
) {
  const [entries, setEntries] = useState<ArchiveEntries>(demo ?? {})
  const [loaded, setLoaded] = useState(!!demo)
  const [syncing, setSyncing] = useState(!demo && enabled)
  const [error, setError] = useState('')
  const [retries, setRetries] = useState(0)
  const latest = useRef(entries)
  const running = useRef<Promise<void> | null>(null)
  const again = useRef(false)
  const syncedAt = useRef(0)

  const refresh = useCallback(async () => {
    setSyncing(true)
    setError('')
    const update = (next: ArchiveEntries) => {
      latest.current = next
      setEntries(next)
    }
    try {
      await refreshArchive(
        owner,
        api.archiveLibrary,
        latest.current,
        () => isSignedInAs(owner),
        update
      )
      syncedAt.current = Date.now()
      setLoaded(true)
    } catch (e) {
      setError(apiErrorMessage(e, '회의를 불러오지 못했습니다.'))
    } finally {
      setSyncing(false)
    }
  }, [owner])

  const sync = useCallback(() => {
    if (demo) return Promise.resolve()
    if (!running.current)
      running.current = (async () => {
        do {
          again.current = false
          await refresh()
        } while (again.current)
        running.current = null
      })()
    return running.current ?? Promise.resolve()
  }, [demo, refresh])

  // A change made during a sync may be too late for it, so go once more before reporting done.
  const resync = useCallback(() => {
    again.current = true
    return sync()
  }, [sync])

  useEffect(() => {
    if (demo || !enabled || !isSignedInAs(owner)) return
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
    // Another tab signed out or switched accounts. Reload only here: a recording tab must keep going.
    const onStorage = () => {
      if (isSignedInAs(owner)) return
      if (!keepPage) return window.location.reload()
      latest.current = {}
      setEntries({})
      setLoaded(false)
    }
    window.addEventListener('focus', onFocus)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('storage', onStorage)
    }
  }, [owner, demo, enabled, keepPage, sync])

  const topicsPending = Object.values(entries).some((e) => e.topicsPending)
  useEffect(() => {
    if (!enabled || syncing || error || !topicsPending || retries >= PENDING_RETRIES) return
    const timer = setTimeout(
      () => {
        setRetries((n) => n + 1)
        sync()
      },
      4000 * (retries + 1)
    )
    return () => clearTimeout(timer)
  }, [enabled, syncing, error, topicsPending, retries, sync])

  return { entries, loaded, syncing, error, topicsPending, sync, resync }
}
