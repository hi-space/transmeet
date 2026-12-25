'use client'

import { useState, useCallback, useEffect } from 'react'
import { isSignedInAs } from '@/lib/cognito'
import { readHistory, saveHistory, type TranslationRecord } from '@/lib/quickTranslateHistory'

const MAX_ITEMS = 20

export function useQuickTranslateHistory(owner: string | null) {
  const [history, setHistory] = useState<TranslationRecord[]>([])

  useEffect(() => {
    const load = () => setHistory(isSignedInAs(owner ?? '') ? readHistory(owner) : [])
    load()
    window.addEventListener('storage', load)
    return () => window.removeEventListener('storage', load)
  }, [owner])

  const persist = useCallback(
    (next: TranslationRecord[]) => {
      // A translation can finish after another tab has switched accounts.
      if (!isSignedInAs(owner ?? '')) return
      setHistory(next)
      saveHistory(owner, next)
    },
    [owner]
  )

  const addRecord = useCallback(
    (record: Omit<TranslationRecord, 'id' | 'createdAt'>) => {
      const entry = { ...record, id: crypto.randomUUID(), createdAt: new Date().toISOString() }
      persist([entry, ...history].slice(0, MAX_ITEMS))
    },
    [history, persist]
  )

  const deleteRecord = useCallback(
    (id: string) => persist(history.filter((r) => r.id !== id)),
    [history, persist]
  )

  const clearAll = useCallback(() => persist([]), [persist])
  return { history, addRecord, deleteRecord, clearAll }
}
