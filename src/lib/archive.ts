// A meeting is adjacent to its topics. Topic keys are stable across meetings within one owner's archive.
export interface ArchiveEvidence {
  messageId: string
  timestamp: string
  quote: string
  translation?: string
}

export interface ArchiveTopic {
  key: string
  label: string
  messageId?: string
}

export interface ArchiveDocument {
  meetingId: string
  title: string
  createdAt: string
  overview: string
  topics: ArchiveTopic[]
  evidence: ArchiveEvidence[]
  remainingVocabulary: string
  vocabularyTruncated: boolean
}

export interface SemanticMatch {
  similarity: number
  evidence: ArchiveEvidence[]
}

export interface ArchiveResult extends Omit<
  ArchiveDocument,
  'evidence' | 'remainingVocabulary' | 'vocabularyTruncated'
> {
  score: number
  semanticSimilarity?: number
  matchedTopics: string[]
  evidence: ArchiveEvidence[]
}

export interface ArchivePage {
  results: ArchiveResult[]
  topics: { key: string; label: string; count: number }[]
  semanticStatus?: 'indexing' | 'ready' | 'unavailable'
  sourceTitle?: string
  nextCursor?: string
}

export interface ArchiveQuery {
  q?: string
  topic?: string
  relatedTo?: string
}

interface SourceMessage {
  id: string
  timestamp: string
  speaker: string
  originalText: string
  translatedText?: string
  translationEngine?: string
  noteOnly?: boolean
}

const stop = new Set(
  (
    '회의 미팅 주간 정기 오늘 내일 이번 지난 대한 관련 내용 논의 예정 결정 사항 주요 회의록 요약 ' +
    '오전 오후 언제 어디 어떤 어떻게 찾아줘 알려줘 했지 합니다 있습니다 그리고 그래서 저희 우리 ' +
    'the and are was were for from that this with will what when where how can you our have has into ' +
    'meeting meetings weekly sync discussion review agenda about would should could there they their ' +
    'we it to of in is on an as at be or by if do let my me us am pm'
  ).split(/\s+/)
)

const wordPattern = new RegExp('[\\p{L}\\p{N}]+', 'gu')
const normalize = (text: string) => text.normalize('NFKC').toLowerCase()

function words(text: string) {
  return (text.normalize('NFKC').match(wordPattern) ?? [])
    .map((word) => {
      // Strip common Korean case particles, retaining at least two stem characters.
      const label = word.replace(
        /^(.{2,}?)(?:에서|으로|에게|까지|부터|은|는|을|를|이|가|와|과|의|에|로|도|했지|했나)$/,
        '$1'
      )
      return { key: label.toLowerCase(), label }
    })
    .filter(
      ({ key }) => key.length >= 2 && key.length <= 48 && !/^\d+$/.test(key) && !stop.has(key)
    )
}

export function buildArchiveDocument(
  meeting: {
    meetingId: string
    title: string
    createdAt: string
    brief?: string
    summary?: string
  },
  messages: SourceMessage[]
): ArchiveDocument {
  const spoken = messages.filter(
    (m) => m.id && m.speaker !== 'me' && !m.noteOnly && m.originalText?.trim()
  )
  const weights = new Map<string, { label: string; score: number; source: number }>()
  function count(text: string, weight: number, source = -1) {
    const seen = new Set<string>()
    for (const { key, label } of words(text)) {
      if (seen.has(key)) continue
      seen.add(key)
      const entry = weights.get(key) ?? { label, score: 0, source: -1 }
      entry.score += weight
      if (entry.source < 0) entry.source = source
      weights.set(key, entry)
    }
  }
  count(meeting.title, 12)
  count(meeting.brief ?? '', 6)
  count(meeting.summary ?? '', 2)
  spoken.forEach((m, i) =>
    count(
      m.originalText + ' ' + (m.translationEngine === 'device' ? '' : m.translatedText || ''),
      1,
      i
    )
  )
  const ranked = Array.from(weights).sort(
    (a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0])
  )
  const named: ArchiveTopic[] = []
  const names = meeting.title.matchAll(/\[([^\]\n]{2,48})\]|(?:^|\s)#([^\s#]{2,48})/g)
  for (const match of Array.from(names)) {
    const label = (match[1] || match[2]).trim()
    const key = normalize(label)
    if (!key || named.some((t) => t.key === key)) continue
    const source = spoken.findIndex((m) => normalize(m.originalText).includes(key))
    named.push({ key, label, ...(source >= 0 && { messageId: spoken[source].id }) })
    if (named.length === 5) break
  }
  const keywords = ranked.filter(([key]) => !named.some((t) => t.key === key))
  const topics = named.concat(
    keywords.slice(0, 10 - named.length).map(([key, { label, source }]) => ({
      key,
      label,
      ...(source >= 0 && { messageId: spoken[source].id }),
    }))
  )

  // Keep every topic's evidence, then cover the whole timeline. Bound item and response sizes.
  const selected = new Set(
    ranked
      .slice(0, 48)
      .map(([, value]) => value.source)
      .filter((i) => i >= 0)
  )
  const namedEvidence = new Set(named.map((t) => t.messageId))
  spoken.forEach((m, i) => {
    if (namedEvidence.has(m.id)) selected.add(i)
  })
  const slots = Math.min(48, spoken.length)
  for (let i = 0; i < slots; i++)
    selected.add(Math.round((i * (spoken.length - 1)) / Math.max(1, slots - 1)))
  const evidence = Array.from(selected)
    .sort((a, b) => a - b)
    .map((i) => {
      const m = spoken[i]
      return {
        messageId: m.id,
        timestamp: m.timestamp,
        quote: m.originalText.slice(0, 240),
        ...(m.translationEngine !== 'device' &&
          m.translatedText && { translation: m.translatedText.slice(0, 240) }),
      }
    })
  const remaining = new Set<string>()
  for (let i = 0; i < spoken.length; i++) {
    const m = spoken[i]
    const translation = m.translationEngine === 'device' ? '' : m.translatedText || ''
    if (selected.has(i) && m.originalText.length <= 240 && translation.length <= 240) continue
    for (const word of normalize(m.originalText + ' ' + translation).match(wordPattern) ?? []) {
      remaining.add(word)
    }
  }
  const vocabulary = Array.from(remaining).join(' ')
  return {
    remainingVocabulary: vocabulary.slice(0, 20000),
    vocabularyTruncated: vocabulary.length > 20000,
    meetingId: meeting.meetingId,
    title: meeting.title.slice(0, 320),
    createdAt: meeting.createdAt,
    overview: (meeting.brief || meeting.summary || '')
      .replace(/^#+\s+.*$/gm, '')
      .replace(/[*#|`]/g, '')
      .trim()
      .slice(0, 1600),
    topics,
    evidence,
  }
}

function queryTerms(q: string) {
  const terms = Array.from(new Set(words(q).map((t) => t.key)))
  if (!terms.length && q.trim()) terms.push(normalize(q.trim()))
  return terms
}

// Vocabulary narrows full-transcript reads to meetings that could contain an unindexed hit.
export function needsTranscript(doc: ArchiveDocument, q: string) {
  return (
    !!q.trim() &&
    (doc.vocabularyTruncated ||
      queryTerms(q).some((term) =>
        term.split(/\s+/).some((word) => doc.remainingVocabulary.includes(word))
      ))
  )
}

function excerpt(text: string, terms: string[]) {
  const normalized = normalize(text)
  const positions = terms.map((term) => normalized.indexOf(term)).filter((i) => i >= 0)
  const start = positions.length ? Math.max(0, Math.min(...positions) - 60) : 0
  return (start ? '…' : '') + text.slice(start, start + 240)
}

export function withTranscriptHits(doc: ArchiveDocument, q: string, messages: SourceMessage[]) {
  const terms = queryTerms(q)
  const hits = messages
    .filter((m) => m.id && m.speaker !== 'me' && !m.noteOnly && m.originalText?.trim())
    .map((m) => {
      const translation = m.translationEngine === 'device' ? '' : m.translatedText || ''
      const text = normalize(m.originalText + ' ' + translation)
      return { m, translation, score: terms.filter((term) => text.includes(term)).length }
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
  const evidence = new Map(doc.evidence.map((e) => [e.messageId, e]))
  for (const { m, translation } of hits) {
    evidence.set(m.id, {
      messageId: m.id,
      timestamp: m.timestamp,
      quote: excerpt(m.originalText, terms),
      ...(translation && { translation: excerpt(translation, terms) }),
    })
  }
  return { ...doc, evidence: Array.from(evidence.values()) }
}

export function searchArchive(
  documents: ArchiveDocument[],
  query: ArchiveQuery,
  source?: ArchiveDocument,
  semanticMatches?: ReadonlyMap<string, SemanticMatch>
): ArchivePage {
  const terms = queryTerms(query.q || '')
  const sourceKeys = new Set(source?.topics.map((t) => t.key))
  const facets = new Map<string, ArchivePage['topics'][number]>()
  const results: ArchiveResult[] = []
  for (const doc of documents) {
    if (query.relatedTo === doc.meetingId) continue
    const shared = doc.topics.filter((t) => sourceKeys.has(t.key))
    if (query.relatedTo && !shared.length) continue
    const topicMatch = doc.topics.filter((t) => terms.includes(t.key))
    const scoreText = (value: string) => {
      const text = value.normalize('NFKC').toLowerCase()
      return terms.reduce((hits, term) => hits + Number(text.includes(term)), 0)
    }
    const links = [...shared, ...topicMatch, ...doc.topics.filter((t) => t.key === query.topic)]
    const ids = new Set(links.map((t) => t.messageId))
    const quotes = doc.evidence
      .map((e) => ({ e, hits: scoreText(e.quote + ' ' + (e.translation ?? '')) }))
      .filter(({ e, hits }) => hits || ids.has(e.messageId))
      .sort((a, b) => b.hits - a.hits)
    const queryScore =
      5 * scoreText(doc.title) +
      3 * topicMatch.length +
      2 * scoreText(doc.overview) +
      (quotes[0]?.hits ?? 0)
    const semantic = semanticMatches?.get(doc.meetingId)
    if (terms.length && !queryScore && !semantic) continue
    for (const { key, label } of doc.topics) {
      facets.set(key, { key, label, count: (facets.get(key)?.count ?? 0) + 1 })
    }
    if (query.topic && !doc.topics.some((t) => t.key === query.topic)) continue
    results.push({
      meetingId: doc.meetingId,
      title: doc.title,
      createdAt: doc.createdAt,
      overview: doc.overview.slice(0, 240),
      topics: doc.topics,
      score: queryScore + shared.length * 3 + (semantic?.similarity ?? 0) * 5,
      ...(semantic && { semanticSimilarity: semantic.similarity }),
      matchedTopics: Array.from(new Set((query.relatedTo ? shared : links).map((t) => t.key))),
      evidence: semantic
        ? [
            ...semantic.evidence,
            ...quotes
              .map(({ e }) => e)
              .filter((e) => !semantic.evidence.some((s) => s.messageId === e.messageId)),
          ].slice(0, 3)
        : quotes.slice(0, 3).map(({ e }) => e),
    })
  }
  return {
    results: results.sort(compareArchiveResults),
    topics: Array.from(facets.values()),
    ...(source && { sourceTitle: source.title }),
  }
}

export function compareArchiveResults(a: ArchiveResult, b: ArchiveResult) {
  return (
    b.score - a.score ||
    (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) ||
    a.meetingId.localeCompare(b.meetingId)
  )
}

export function archiveMeetingUrl(meetingId: string, messageId?: string) {
  const params = new URLSearchParams({ meeting: meetingId, from: 'archive' })
  if (messageId) params.set('message', messageId)
  return '/?' + params.toString()
}
