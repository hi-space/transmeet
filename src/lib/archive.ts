import { groupKey, isGroupName, meetingGroup, splitTitle, type Grouped } from './meetingTitle'
import {
  isKindTag,
  kindFromTitle,
  MEETING_KINDS,
  type MeetingDigest,
  type MeetingKind,
  type MeetingTags,
} from './meetingTags'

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
  aliases?: string[]
  messageId?: string
}

export interface ArchiveDocument {
  meetingId: string
  title: string
  // Set by hand; '' means none. Absent: read from the title (see meetingGroup).
  group?: string
  createdAt: string
  overview: string
  topics: ArchiveTopic[]
  evidence: ArchiveEvidence[]
  digest?: MeetingDigest
  // What the owner set by hand. Anything absent follows the model.
  tags?: MeetingTags
  // What the meeting was about, as an int8 embedding in base64.
  vector?: string
  remainingVocabulary: string
  vocabularyTruncated: boolean
}

export interface SemanticMatch {
  similarity: number
  evidence: ArchiveEvidence[]
}

export interface ArchiveResult extends Omit<
  ArchiveDocument,
  'evidence' | 'remainingVocabulary' | 'vocabularyTruncated' | 'digest' | 'tags' | 'vector'
> {
  score: number
  semanticSimilarity?: number
  // False when only the meaning of the query led here.
  keywordMatch?: boolean
  matchedTopics: string[]
  evidence: ArchiveEvidence[]
}

export interface ArchivePage {
  results: ArchiveResult[]
  topics: { key: string; label: string; count: number }[]
  semanticStatus?: 'indexing' | 'ready' | 'unavailable'
  topicsPending?: boolean
  // How common the source meeting's topics are on this page, including unrelated meetings.
  corpus?: { meetings: number; counts: Record<string, number> }
  sourceTitle?: string
  nextCursor?: string
}

export interface ArchiveAnswerSource {
  /** utterance: 실제 발언, summary: AI가 정리한 회의 주제·결정 */
  kind: 'utterance' | 'summary'
  meetingId: string
  title: string
  createdAt: string
  messageId?: string
  timestamp?: string
  quote: string
}

export interface ArchiveAnswer {
  /** 근거 번호가 [1](#cite-1) 링크로 들어 있는 마크다운 */
  answer: string
  sources: ArchiveAnswerSource[]
  /** 살펴본 회의 수 */
  meetings: number
  /** 질문에서 읽은 기간 */
  from?: string
  to?: string
}

export interface GroupSuggestion {
  name: string
  reason: string
}

export interface ArchiveQuery {
  q?: string
  /** 여러 개면 하나라도 다룬 회의를 고른다. */
  topic?: string | string[]
  relatedTo?: string
}

export interface ArchiveFilter extends ArchiveQuery {
  group?: string
  /** 최근 일수(7d) 또는 한 달(2026-12) */
  period?: string
  /** 1: 검색어를 질문으로 보고 답한다 */
  ask?: string
  /** tags: 태그 관리. 나머지 값은 예전 주소라 회의 목록으로 연다. */
  view?: string
}

export const topicKeys = (topic: ArchiveQuery['topic']) => [topic ?? []].flat().filter(Boolean)

/** 고른 태그에 더하거나, 이미 골랐으면 뺀다. */
export function toggleTopic(topic: ArchiveQuery['topic'], key: string) {
  const keys = topicKeys(topic)
  return keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key]
}

const hasAnyTopic = (row: { topics: ArchiveTopic[] }, keys: string[]) =>
  !keys.length || row.topics.some((t) => keys.includes(t.key))

export function archiveUrl(query: ArchiveFilter) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query))
    for (const item of [value ?? []].flat()) if (item) params.append(key, item)
  return params.size ? '/archive/?' + params : '/archive/'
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

const compact = (text: string) => (normalize(text).match(wordPattern) ?? []).join('')

// Word frequency cannot tell a topic from filler speech, so only explicit names are derived here.
export function namedTopics(title: string, chosenGroup?: string) {
  const named: ArchiveTopic[] = []
  // Only the leading label is a name. Other brackets hold dates, places and states.
  const { group } = meetingGroup({ title, group: chosenGroup })
  const tags = Array.from(title.matchAll(/(?:^|\s)#([^\s#]{2,48})/g), (match) => match[1])
  for (const label of [group, ...tags]) {
    const key = normalize(label)
    if (key.length < 2 || !isGroupName(label) || named.some((t) => t.key === key)) continue
    named.push({ key, label })
    if (named.length === 5) break
  }
  return named
}

// One subject keeps one key across meetings, whatever its spacing or language.
export function canonicalTopics(
  title: string,
  extracted: { label: string; aliases: string[] }[],
  vocabulary: ArchiveTopic[],
  group?: string
) {
  const topics = namedTopics(title, group)
  for (const { label, aliases } of extracted) {
    // Match names only. An alias of an existing topic may be loose enough to join two subjects.
    const known = [label, ...aliases]
      .map((name) => [...topics, ...vocabulary].find((t) => compact(t.label) === compact(name)))
      .find(Boolean)
    const key = known?.key ?? normalize(label)
    const existing = topics.find((t) => t.key === key)
    if (existing) existing.aliases = aliases
    else if (compact(label)) topics.push({ key, label: known?.label ?? label, aliases })
  }
  // A full list of tags and the names in the title
  return topics.slice(0, 13)
}

function wordTest(word: string) {
  // Latin names need word boundaries; Korean names may be followed by a particle.
  const latin = /^[a-z0-9]+$/.test(word)
  return new RegExp(latin ? '(?<![a-z0-9])' + word + '(?![a-z0-9])' : word)
}

// The cited utterance always names the topic. Prefer the exact phrase to its scattered words.
function locateTopics(topics: ArchiveTopic[], spoken: SourceMessage[]): ArchiveTopic[] {
  const texts = spoken.map((m) => {
    const text = normalize(
      m.originalText + ' ' + (m.translationEngine === 'device' ? '' : m.translatedText || '')
    )
    return { text, joined: (text.match(wordPattern) ?? []).join(' ') }
  })
  return topics.map(({ key, label, aliases }) => {
    const names = [label, ...(aliases ?? [])]
      .map((name) => normalize(name).match(wordPattern) ?? [])
      .filter((parts) => parts.join('').length >= 2)
      .map((parts) => ({ phrase: parts.join(' '), tests: parts.map(wordTest) }))
    let best = 0
    let messageId: string | undefined
    texts.forEach(({ text, joined }, i) => {
      let score = 0
      for (const { phrase, tests } of names) {
        if (tests.every((test) => test.test(text))) score += joined.includes(phrase) ? 3 : 1
      }
      if (score > best) {
        best = score
        messageId = spoken[i].id
      }
    })
    return { key, label, ...(aliases?.length && { aliases }), ...(messageId && { messageId }) }
  })
}

export function buildArchiveDocument(
  meeting: {
    meetingId: string
    title: string
    group?: string
    createdAt: string
    brief?: string
    summary?: string
  },
  messages: SourceMessage[],
  topicList = namedTopics(meeting.title, meeting.group)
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
  const topics = locateTopics(topicList, spoken)
  // Keep every topic's evidence, then cover the whole timeline. Bound item and response sizes.
  const selected = new Set(
    ranked
      .slice(0, 48)
      .map(([, value]) => value.source)
      .filter((i) => i >= 0)
  )
  const namedEvidence = new Set(topics.map((t) => t.messageId))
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
    ...(meeting.group !== undefined && { group: meeting.group }),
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

// What the model read from a meeting, kept apart from the owner's own tags.
export interface ExtractedTags {
  // name: a customer or an event. These are never merged into broader tags.
  topics: (ArchiveTopic & { name?: boolean })[]
  kind?: MeetingKind
  digest?: MeetingDigest
  vector?: string
}

/** 내용이 비슷한 회의를 찾을 때 비교하는 글. 요약 전문보다 제목과 주요 주제가 더 잘 가린다. */
export function subjectText(title: string, digest?: MeetingDigest) {
  if (!digest?.topics.length) return ''
  const topics = digest.topics.map(({ name, point }) => `${name}: ${point}`)
  return [splitTitle(title).rest, ...topics].join('\n')
}

export const needsVector = (extracted?: ExtractedTags) =>
  !!extracted?.digest?.topics.length && !extracted.vector

export function buildTaggedDocument(
  meeting: Parameters<typeof buildArchiveDocument>[0] & { tags?: MeetingTags },
  messages: SourceMessage[],
  extracted?: ExtractedTags
): ArchiveDocument {
  const { title, group, tags } = meeting
  const known = extracted?.topics ?? []
  const kind = kindFromTitle(title) ?? extracted?.kind
  const labels = tags?.topics ?? [
    ...(kind ? [MEETING_KINDS[kind]] : []),
    ...known.map((t) => t.label),
  ]
  const chosen = labels
    .filter((label) => !isKindTag(label))
    .map((label) => ({
      label,
      aliases: known.find((t) => compact(t.label) === compact(label))?.aliases ?? [],
    }))
  const document = buildArchiveDocument(
    meeting,
    messages,
    canonicalTopics(title, chosen, known, group)
  )
  // Kinds are added last: an utterance that says "고객" is no evidence of anything.
  const kinds = labels.filter(isKindTag).map((label) => ({ key: normalize(label), label }))
  return {
    ...document,
    topics: [...kinds, ...document.topics],
    ...(extracted?.digest && { digest: extracted.digest }),
    ...(extracted?.vector && { vector: extracted.vector }),
    ...(tags && { tags }),
  }
}

export function queryTerms(q: string) {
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
  const chosen = topicKeys(query.topic)
  const sourceKeys = new Set(source?.topics.filter((t) => !isKindTag(t.label)).map((t) => t.key))
  const corpus = { meetings: documents.length, counts: {} as Record<string, number> }
  for (const { key } of documents.flatMap((doc) => doc.topics)) {
    if (sourceKeys.has(key)) corpus.counts[key] = (corpus.counts[key] ?? 0) + 1
  }
  const facets = new Map<string, ArchivePage['topics'][number]>()
  const results: ArchiveResult[] = []
  for (const doc of documents) {
    if (query.relatedTo === doc.meetingId) continue
    const shared = doc.topics.filter((t) => sourceKeys.has(t.key))
    if (query.relatedTo && !shared.length) continue
    const subjects = doc.topics.filter((t) => !isKindTag(t.label))
    const topicMatch = subjects.filter((t) =>
      terms.some((term) => normalize([t.label, ...(t.aliases ?? [])].join(' ')).includes(term))
    )
    const scoreText = (value: string) => {
      const text = value.normalize('NFKC').toLowerCase()
      return terms.reduce((hits, term) => hits + Number(text.includes(term)), 0)
    }
    const links = [...shared, ...topicMatch, ...doc.topics.filter((t) => chosen.includes(t.key))]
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
    // Words must meet in the summary or in one utterance. Scattered across an hour they mean little.
    const head = [doc.title, ...subjects.flatMap((t) => [t.label, ...(t.aliases ?? [])])].join(' ')
    const coverage = Math.max(
      scoreText(head + ' ' + doc.overview),
      ...quotes.map(({ e }) => scoreText(head + ' ' + e.quote + ' ' + (e.translation ?? '')))
    )
    const needed = terms.length <= 2 ? terms.length : Math.ceil(terms.length / 2)
    const keywordMatch = coverage >= needed
    if (!keywordMatch && !semantic) continue
    for (const { key, label } of doc.topics) {
      facets.set(key, { key, label, count: (facets.get(key)?.count ?? 0) + 1 })
    }
    if (!hasAnyTopic(doc, chosen)) continue
    results.push({
      meetingId: doc.meetingId,
      title: doc.title,
      ...(doc.group !== undefined && { group: doc.group }),
      createdAt: doc.createdAt,
      overview: doc.overview.slice(0, 240),
      topics: doc.topics,
      score: queryScore + shared.length * 3 + (semantic?.similarity ?? 0) * 5,
      ...(semantic && { semanticSimilarity: semantic.similarity }),
      ...(terms.length && { keywordMatch }),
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
    ...(source && { sourceTitle: source.title, corpus }),
  }
}

// A subject found in most of an archive says little about how two of its meetings relate.
const BROAD_TOPIC_SHARE = 0.25
const BROAD_TOPIC_MIN_MEETINGS = 8

const isSpecific = (count: number, meetings: number) =>
  meetings < BROAD_TOPIC_MIN_MEETINGS || count <= Math.max(2, meetings * BROAD_TOPIC_SHARE)

// Measured on real meetings: this weight orders tag matches best, and below this similarity most
// meetings without a shared tag are unrelated. Even above it about half are, so they only fill gaps.
const SIMILARITY_WEIGHT = 30
const MIN_CONTENT_SIMILARITY = 0.52
const ENOUGH_RELATED = 3

type Comparable = Pick<ArchiveDocument, 'meetingId' | 'vector'>
const unitVectors = new WeakMap<Comparable, number[]>()

function unitVector(doc: Comparable) {
  let unit = unitVectors.get(doc)
  if (!unit) {
    // Stored bytes are signed.
    const values = Array.from(atob(doc.vector ?? ''), (c) => (c.charCodeAt(0) << 24) >> 24)
    const length = Math.hypot(...values) || 1
    unit = values.map((v) => v / length)
    unitVectors.set(doc, unit)
  }
  return unit
}

export function contentSimilarity(a: Comparable, b: Comparable) {
  if (!a.vector || !b.vector) return 0
  const other = unitVector(b)
  return unitVector(a).reduce((sum, v, i) => sum + v * (other[i] ?? 0), 0)
}

// Meetings on the same matter whose tags differ, only where tags lead to too few.
function closeInContent<T extends Comparable>(source: Comparable, docs: T[], linked: Set<string>) {
  if (linked.size >= ENOUGH_RELATED) return []
  return docs
    .filter((doc) => doc.meetingId !== source.meetingId && !linked.has(doc.meetingId))
    .map((doc) => ({ doc, similarity: contentSimilarity(source, doc) }))
    .filter(({ similarity }) => similarity >= MIN_CONTENT_SIMILARITY)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, ENOUGH_RELATED - linked.size)
    .map(({ doc }) => doc)
}

// How many related meetings each row leads to. Rows must be the whole, unfiltered archive.
export function relatedCounts(rows: Pick<ArchiveDocument, 'meetingId' | 'topics' | 'vector'>[]) {
  const members = new Map<string, string[]>()
  for (const { meetingId, topics } of rows)
    for (const { key, label } of topics)
      if (!isKindTag(label)) members.set(key, [...(members.get(key) ?? []), meetingId])
  return new Map(
    rows.map((row) => {
      const { meetingId, topics } = row
      const related = new Set(
        topics
          .map((t) => members.get(t.key) ?? [])
          .filter((ids) => isSpecific(ids.length, rows.length))
          .flat()
      )
      related.delete(meetingId)
      return [meetingId, related.size + closeInContent(row, rows, related).length]
    })
  )
}

// Similarity runs higher for some questions than others, so judge it against the closest meeting.
const SIMILARITY_SPREAD = 0.12

export function dropWeakMatches(results: ArchiveResult[]) {
  const closest = Math.max(0, ...results.map((r) => r.semanticSimilarity ?? 0))
  return results.filter(
    (r) => r.keywordMatch !== false || (r.semanticSimilarity ?? 0) >= closest - SIMILARITY_SPREAD
  )
}

// Show the part of a long utterance that matched, split so the match can be emphasized.
export function matchedParts(text: string, terms: string[], length = 140) {
  const escaped = terms
    .filter((term) => term.trim().length >= 2)
    .sort((a, b) => b.length - a.length)
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = escaped.length ? new RegExp('(' + escaped.join('|') + ')', 'gi') : null
  const at = pattern ? text.search(pattern) : -1
  const start = at > 40 && text.length > length ? at - 40 : 0
  const clip =
    (start ? '…' : '') +
    text.slice(start, start + length).trim() +
    (start + length < text.length ? '…' : '')
  // Splitting on one capture entry puts every match at an odd index.
  return (pattern ? clip.split(pattern) : [clip]).map((part, i) => ({
    text: part,
    match: i % 2 === 1,
  }))
}

export function rankRelated(
  results: ArchiveResult[],
  { meetings, counts }: NonNullable<ArchivePage['corpus']>,
  similarity: (meetingId: string) => number = () => 0
) {
  const ranked: ArchiveResult[] = []
  for (const row of results) {
    const specific = row.matchedTopics.filter((key) => isSpecific(counts[key] ?? 0, meetings))
    if (!specific.length) continue
    const rarity = specific.reduce(
      (sum, key) => sum + Math.log((meetings + 1) / (counts[key] || 1)),
      0
    )
    ranked.push({
      ...row,
      matchedTopics: specific,
      score:
        row.score +
        3 * (rarity - row.matchedTopics.length) +
        SIMILARITY_WEIGHT * similarity(row.meetingId),
    })
  }
  return ranked.sort(compareArchiveResults)
}

// Everything browsing needs: the topics of a meeting and the utterances that name them.
export function libraryDocument(doc: ArchiveDocument): ArchiveDocument {
  const cited = new Set(doc.topics.map((t) => t.messageId))
  return {
    ...doc,
    overview: doc.overview.slice(0, 240),
    evidence: doc.evidence.filter((e) => cited.has(e.messageId)),
    remainingVocabulary: '',
    vocabularyTruncated: false,
  }
}

// Text search rows come from the server. Topic and related conditions apply here to either list.
export function archiveView(
  docs: ArchiveDocument[],
  { topic, relatedTo }: ArchiveQuery,
  found?: ArchiveResult[]
) {
  const source = relatedTo ? docs.find((doc) => doc.meetingId === relatedTo) : undefined
  const byId = new Map(docs.map((doc) => [doc.meetingId, doc]))
  const similarity = (id: string) => (source ? contentSimilarity(source, byId.get(id)!) : 0)
  function tagged(topicKey?: ArchiveQuery['topic']) {
    const page = searchArchive(docs, { topic: topicKey, relatedTo }, source)
    return page.corpus ? rankRelated(page.results, page.corpus, similarity) : page.results
  }
  // Chosen before the topic filter, so a filter never brings in meetings of its own.
  const close = source
    ? closeInContent(source, docs, new Set(tagged().map((row) => row.meetingId)))
    : []
  function rowsFor(topicKey?: ArchiveQuery['topic']) {
    const rows = [
      ...tagged(topicKey),
      ...searchArchive(close, { topic: topicKey }).results.map((row) => ({
        ...row,
        matchedTopics: [],
        score: SIMILARITY_WEIGHT * similarity(row.meetingId),
      })),
    ].sort(compareArchiveResults)
    if (!found) return rows
    const allowed = new Map(rows.map((row) => [row.meetingId, row]))
    return found.flatMap((row) => {
      const match = allowed.get(row.meetingId)
      if (!match) return []
      return [{ ...row, matchedTopics: match.matchedTopics, score: row.score + match.score }]
    })
  }
  const all = rowsFor()
  const topics = new Map<string, ArchivePage['topics'][number]>()
  for (const { key, label } of all.flatMap((row) => row.topics))
    topics.set(key, { key, label, count: (topics.get(key)?.count ?? 0) + 1 })
  return {
    all,
    items: (topicKeys(topic).length ? rowsFor(topic) : all).sort(compareArchiveResults),
    topics: Array.from(topics.values()).sort(
      (a, b) => b.count - a.count || a.label.localeCompare(b.label, 'ko')
    ),
    source,
  }
}

/** 그룹 이름을 뺀 주제. 그룹은 따로 보여 준다. 많이 나온 것부터. */
export const topicLabels = (docs: Pick<ArchiveDocument, 'title' | 'group' | 'topics'>[]) =>
  topicUses(docs).map(({ name }) => name)

export function topicUses(docs: Pick<ArchiveDocument, 'title' | 'group' | 'topics'>[]) {
  const counts = new Map<string, number>()
  const groups = new Set(docs.map((doc) => groupKey(meetingGroup(doc).group)))
  for (const { label } of docs.flatMap((doc) => doc.topics))
    if (!groups.has(groupKey(label))) counts.set(label, (counts.get(label) ?? 0) + 1)
  return Array.from(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({ name, count }))
}

export interface MeetingGroup {
  key: string
  name: string
  docs: ArchiveDocument[] // newest first
}

/** 그룹별로 묶는다. 최근에 만난 그룹부터, 이름은 최근 표기를 쓴다. */
export function groupByName(docs: ArchiveDocument[]): MeetingGroup[] {
  const groups = new Map<string, MeetingGroup>()
  const recent = [...docs].sort(
    (a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)
  )
  for (const doc of recent) {
    const name = meetingGroup(doc).group
    if (!name) continue
    const key = groupKey(name)
    const entry = groups.get(key) ?? { key, name, docs: [] }
    entry.docs.push(doc)
    groups.set(key, entry)
  }
  return Array.from(groups.values())
}

/** 주제별로 묶는다. 많이 나온 주제부터. 그룹 이름과 같은 주제는 그룹에서 보므로 뺀다. */
export function groupByTopic(docs: ArchiveDocument[]): MeetingGroup[] {
  const names = new Set(docs.map((doc) => groupKey(meetingGroup(doc).group)))
  const groups = new Map<string, MeetingGroup>()
  const recent = [...docs].sort(
    (a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)
  )
  for (const doc of recent)
    for (const { key, label } of doc.topics) {
      if (names.has(groupKey(label))) continue
      const entry = groups.get(key) ?? { key, name: label, docs: [] }
      entry.docs.push(doc)
      groups.set(key, entry)
    }
  return Array.from(groups.values()).sort((a, b) => b.docs.length - a.docs.length)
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

export const inGroup = (row: Grouped, group: string) =>
  groupKey(meetingGroup(row).group) === groupKey(group)

export const ARCHIVE_PERIODS = [
  { key: '7d', label: '7일' },
  { key: '30d', label: '30일' },
  { key: '90d', label: '90일' },
]

const monthKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`

/** 주소에서 읽은 기간. 모르는 값은 버린다. */
export const parsePeriod = (value: string | null) =>
  ARCHIVE_PERIODS.some((p) => p.key === value) || /^\d{4}-(0[1-9]|1[0-2])$/.test(value ?? '')
    ? value!
    : ''

export function periodLabel(period: string) {
  const recent = ARCHIVE_PERIODS.find((p) => p.key === period)
  if (recent) return `최근 ${recent.label}`
  const [year, month] = period.split('-')
  return `${year}년 ${Number(month)}월`
}

/** 날짜를 모르는 회의는 어느 기간에도 들지 않는다. */
export function inPeriod(row: { createdAt: string }, period: string, now: Date) {
  if (!period) return true
  const at = Date.parse(row.createdAt)
  if (!Number.isFinite(at)) return false
  if (!period.endsWith('d')) return monthKey(new Date(at)) === period
  // 오늘을 포함해 날짜 단위로 센다.
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - parseInt(period) + 1)
  return at >= from.getTime()
}

export interface ArchiveFacet {
  key: string
  label: string
  count: number
}

/** 그룹과 태그는 서로 독립이다. 목록은 전체 회의에서, 건수는 반대쪽 조건만 적용해 센다. */
export function archiveFacets(
  docs: ArchiveDocument[],
  rows: Pick<ArchiveResult, 'title' | 'topics'>[],
  { group, topic }: Pick<ArchiveFilter, 'group' | 'topic'>
) {
  const forGroups = rows.filter((r) => hasAnyTopic(r, topicKeys(topic)))
  const forTopics = group ? rows.filter((r) => inGroup(r, group)) : rows
  const facet = ({ key, name }: MeetingGroup, count: number): ArchiveFacet => ({
    key,
    label: name,
    count,
  })
  return {
    groups: groupByName(docs).map((g) =>
      facet(g, forGroups.filter((r) => inGroup(r, g.name)).length)
    ),
    topics: groupByTopic(docs).map((t) =>
      facet(t, forTopics.filter((r) => r.topics.some(({ key }) => key === t.key)).length)
    ),
    groupTotal: forGroups.length,
  }
}

const OVERVIEW_DECISIONS = 5
const OVERVIEW_TOPICS = 6
const OVERVIEW_MONTHS = 6

const byNewest = (a: { createdAt: string }, b: { createdAt: string }) =>
  (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)

/** 최근 결정. 한 회의가 자리를 다 차지하지 않게 회의마다 두 개까지만 뽑는다. */
export const recentDecisions = (docs: ArchiveDocument[]) =>
  [...docs]
    .sort(byNewest)
    .flatMap((doc) => (doc.digest?.decisions ?? []).slice(0, 2).map((text) => ({ text, doc })))
    .slice(0, OVERVIEW_DECISIONS)

/** 지금 거른 회의를 한눈에 보는 값. 월별 건수는 기간을 고르는 데 쓰므로 기간으로 거르기 전 회의에서 센다. */
export function archiveOverview(
  docs: ArchiveDocument[],
  topics: ArchiveFacet[],
  now: Date,
  anyPeriod: Pick<ArchiveDocument, 'createdAt'>[] = docs
) {
  return {
    decisions: recentDecisions(docs),
    topics: topics
      .filter((t) => !isKindTag(t.label))
      .map((t) => ({
        ...t,
        count: docs.filter((doc) => doc.topics.some(({ key }) => key === t.key)).length,
      }))
      .filter((t) => t.count)
      .sort((a, b) => b.count - a.count)
      .slice(0, OVERVIEW_TOPICS),
    months: Array.from({ length: OVERVIEW_MONTHS }, (_, i) => {
      const month = new Date(now.getFullYear(), now.getMonth() - OVERVIEW_MONTHS + 1 + i, 1)
      const key = monthKey(month)
      return {
        key,
        label: `${month.getMonth() + 1}월`,
        count: anyPeriod.filter((doc) => inPeriod(doc, key, now)).length,
      }
    }),
  }
}
