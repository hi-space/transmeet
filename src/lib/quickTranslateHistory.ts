export interface TranslationRecord {
  id: string
  sourceText: string
  targetText: string
  sourceLang?: 'ko' | 'en'
  targetLang?: 'ko' | 'en'
  audioData?: string
  createdAt: string
}

const HISTORY_KEY = 'transmeet-quick-translate-history'

// The old array has no owner. It cannot be attributed to the account opening this browser.
export function readHistory(owner: string | null): TranslationRecord[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    if (!raw) return []
    const saved = JSON.parse(raw)
    if (saved?.owner === owner && Array.isArray(saved.records)) return saved.records
  } catch {
    // Discard corrupt legacy data as well.
  }
  saveHistory(owner, [])
  return []
}

export function saveHistory(owner: string | null, records: TranslationRecord[]) {
  try {
    if (records.length) localStorage.setItem(HISTORY_KEY, JSON.stringify({ owner, records }))
    else localStorage.removeItem(HISTORY_KEY)
  } catch {
    // The popup can still use its in-memory history when storage is full or disabled.
  }
}
