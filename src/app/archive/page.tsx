'use client'

import { Suspense, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import AuthScreen from '@/components/AuthScreen'
import BrandLogo from '@/components/BrandLogo'
import MeetingDigestCard from '@/components/MeetingDigestCard'
import TagEditor from '@/components/TagEditor'
import TagManager from '@/components/TagManager'
import Icon from '@/components/ui/Icon'
import { useAuth } from '@/context/AuthContext'
import { api, apiErrorMessage } from '@/lib/api'
import {
  archiveMeetingUrl,
  archiveView,
  buildArchiveDocument,
  canonicalTopics,
  dropWeakMatches,
  groupByName,
  groupByTopic,
  matchedParts,
  queryTerms,
  relatedCounts,
  searchArchive,
  topicLabels,
  topicUses,
  type ArchiveDocument,
  type ArchivePage,
  type ArchiveQuery,
  type ArchiveResult,
} from '@/lib/archive'
import { useArchiveLibrary } from '@/hooks/useArchiveLibrary'
import type { ArchiveEntries } from '@/lib/archiveLibrary'
import { isMeetingKind, MEETING_KINDS, type MeetingTags } from '@/lib/meetingTags'
import { groupKey, splitTitle, withGroup } from '@/lib/meetingTitle'
import { DEMO_TOPICS, MOCK_MEETINGS } from '@/lib/demoMeetings'

interface ArchiveFilter extends ArchiveQuery {
  group?: string
  kind?: string
  /** 빈 값: 그룹별 · topics: 주제별 · list: 전체 회의 목록 · tags: 태그 관리 */
  view?: string
}

function archiveUrl(query: ArchiveFilter) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, value)
  return params.size ? '/archive/?' + params : '/archive/'
}

const demoDocuments = () =>
  MOCK_MEETINGS.map((m) =>
    buildArchiveDocument(
      {
        meetingId: m.id,
        title: m.title,
        createdAt: m.startedAt,
        summary: m.summary,
        brief: m.brief,
      },
      m.messages.map((s) => ({ ...s, originalText: s.original, translatedText: s.translation })),
      canonicalTopics(m.title, DEMO_TOPICS[m.id] ?? [], [])
    )
  )
const DEMO: ArchiveEntries | undefined = process.env.NEXT_PUBLIC_API_ENDPOINT
  ? undefined
  : Object.fromEntries(demoDocuments().map((doc) => [doc.meetingId, { stamp: '', doc }]))

interface SearchResult {
  rows: ArchiveResult[]
  semanticStatus?: ArchivePage['semanticStatus']
}
const SEARCH_REUSE_MS = 5 * 60_000

async function searchAll(
  q: string,
  signal: AbortSignal,
  onPage: (result: SearchResult) => void
): Promise<SearchResult> {
  const rows = new Map<string, ArchiveResult>()
  const params = new URLSearchParams({ q })
  let semanticStatus: ArchivePage['semanticStatus']
  for (;;) {
    const page: ArchivePage = DEMO
      ? searchArchive(demoDocuments(), { q })
      : await api.archive(params, signal)
    signal.throwIfAborted()
    if (
      page.semanticStatus === 'unavailable' ||
      (page.semanticStatus === 'indexing' && semanticStatus !== 'unavailable')
    ) {
      semanticStatus = page.semanticStatus
    }
    for (const row of page.results) rows.set(row.meetingId, row)
    const result = { rows: dropWeakMatches(Array.from(rows.values())), semanticStatus }
    onPage(result)
    if (!page.nextCursor) return result
    params.set('cursor', page.nextCursor)
  }
}

const day = new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: 'long', day: 'numeric' })
const month = new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: 'long' })
const time = new Intl.DateTimeFormat('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false })
function formatDate(value: string, formatter: Intl.DateTimeFormat) {
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? formatter.format(ms) : ''
}

function Quote({ text, terms }: { text: string; terms: string[] }) {
  let parts = matchedParts(text, terms)
  // The words of a name may be spread over the utterance. Its longest word locates them best.
  if (!parts.some((part) => part.match)) {
    const words = terms.map((t) => t.split(/\s+/).reduce((a, b) => (b.length > a.length ? b : a)))
    parts = matchedParts(text, words)
  }
  return (
    <>
      {parts.map((part, i) =>
        part.match ? (
          <strong key={i} className="font-semibold text-accent-700 dark:text-accent-300">
            {part.text}
          </strong>
        ) : (
          part.text
        )
      )}
    </>
  )
}

const chip = (active: boolean) =>
  `rounded-md px-2 py-1 text-xs ${active ? 'bg-accent-100 font-medium text-accent-900 dark:bg-accent-900 dark:text-accent-100' : 'bg-subtle text-muted hover:text-ink'}`

function MeetingRow({
  item,
  doc,
  query,
  related,
  editor,
}: {
  item: ArchiveResult
  doc?: ArchiveDocument
  query: ArchiveFilter
  related?: number
  editor?: React.ReactNode
}) {
  const matched = item.topics.filter((t) => item.matchedTopics.includes(t.key))
  const { group } = splitTitle(item.title)
  const topics = item.topics.filter(
    (t) => groupKey(t.label) !== groupKey(group) && !(query.relatedTo && matched.includes(t))
  )
  const terms = [
    ...queryTerms(query.q || ''),
    ...matched.flatMap((t) => [t.label, ...(t.aliases ?? [])]),
  ]
  return (
    <li className="border-b border-subtle py-5">
      <div className="flex items-center justify-between gap-4 text-xs text-muted">
        <time dateTime={item.createdAt}>{formatDate(item.createdAt, day) || '날짜 없음'}</time>
        {related !== 0 && (
          <Link
            prefetch={false}
            href={archiveUrl({ relatedTo: item.meetingId })}
            className="-my-2 inline-flex items-center gap-1 py-2 hover:underline"
          >
            관련 회의{related ? ` ${related}` : ''}
            <Icon name="arrowRight" className="h-3.5 w-3.5" />
          </Link>
        )}
      </div>
      <h3 className="mt-1.5 break-words text-base font-semibold leading-snug text-ink">
        <a href={archiveMeetingUrl(item.meetingId)} className="hover:underline">
          {item.title}
        </a>
      </h3>
      {query.relatedTo && matched.length > 0 && (
        <p className="mt-1.5 text-xs font-medium text-accent-700 dark:text-accent-300">
          함께 다룬 주제 · {matched.map((t) => t.label).join(', ')}
        </p>
      )}
      {item.semanticSimilarity !== undefined && (
        <p className="mt-1.5 text-xs font-medium text-accent-700 dark:text-accent-300">
          질문과 의미가 가까운 발언
        </p>
      )}
      {item.overview && (
        <p className="mt-1.5 line-clamp-2 break-words text-sm leading-relaxed text-muted">
          {item.overview}
        </p>
      )}
      {(group || doc?.kind || topics.length > 0 || editor) && (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          {group && (
            <Link
              prefetch={false}
              className={`${chip(groupKey(query.group ?? '') === groupKey(group))} font-medium !text-ink`}
              href={archiveUrl({ group })}
            >
              {group}
            </Link>
          )}
          {doc?.kind && (
            <Link
              prefetch={false}
              className={chip(query.kind === doc.kind)}
              href={archiveUrl({ ...query, kind: doc.kind, view: 'list' })}
            >
              {MEETING_KINDS[doc.kind]}
            </Link>
          )}
          {topics.slice(0, 5).map((t) => (
            <Link
              key={t.key}
              prefetch={false}
              aria-current={query.topic === t.key ? 'true' : undefined}
              className={chip(query.topic === t.key)}
              href={archiveUrl({ ...query, topic: t.key })}
            >
              {t.label}
            </Link>
          ))}
          {editor}
        </div>
      )}
      {item.evidence.length > 0 && (
        <ul className="mt-3 space-y-2 border-l-2 border-accent-300 pl-3">
          {item.evidence.map((e) => (
            <li key={e.messageId}>
              <a
                href={archiveMeetingUrl(item.meetingId, e.messageId)}
                className="group block rounded-sm text-sm leading-relaxed text-ink"
                aria-label={`근거 발언 열기 · ${e.quote}`}
              >
                <span className="mr-2 text-xs tabular-nums text-muted">
                  {formatDate(e.timestamp, time)}
                </span>
                <span className="break-words group-hover:underline">
                  <Quote text={e.quote} terms={terms} />
                </span>
                {/* Korean speech is stored with itself as its Korean translation. */}
                {e.translation && e.translation.trim() !== e.quote.trim() && (
                  <span className="mt-0.5 block break-words text-xs text-muted">
                    <Quote text={e.translation} terms={terms} />
                  </span>
                )}
              </a>
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}

function ArchiveBrowser({
  q = '',
  topic = '',
  relatedTo = '',
  group = '',
  kind = '',
  view: viewMode = '',
  library,
  searches,
}: ArchiveFilter & {
  library: ReturnType<typeof useArchiveLibrary>
  searches: Map<string, SearchResult & { at: number }>
}) {
  const router = useRouter()
  const query = { q, topic, relatedTo, group, kind, view: viewMode }
  const [input, setInput] = useState(q)
  const [found, setFound] = useState<SearchResult | undefined>()
  const [searching, setSearching] = useState(!!q)
  const [searchError, setSearchError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [allTopics, setAllTopics] = useState(false)
  const [topicFilter, setTopicFilter] = useState('')
  const [sort, setSort] = useState<'score' | 'date'>('score')
  useEffect(() => {
    if (!q) return
    const reusable = searches.get(q)
    if (!attempt && reusable && Date.now() - reusable.at < SEARCH_REUSE_MS) {
      setFound(reusable)
      setSearching(false)
      return
    }
    const controller = new AbortController()
    setSearching(true)
    setSearchError('')
    searchAll(q, controller.signal, setFound)
      .then((result) => {
        // Results still being indexed will improve, so ask again next time.
        if (!result.semanticStatus) searches.set(q, { ...result, at: Date.now() })
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setSearchError(apiErrorMessage(e, '회의를 불러오지 못했습니다.'))
      })
      .finally(() => {
        if (!controller.signal.aborted) setSearching(false)
      })
    return () => controller.abort()
  }, [q, attempt, searches])

  const semanticStatus = found?.semanticStatus
  useEffect(() => {
    if (searching || searchError || semanticStatus !== 'indexing' || attempt >= 3) return
    const timer = setTimeout(() => setAttempt((n) => n + 1), 4000 * (attempt + 1))
    return () => clearTimeout(timer)
  }, [searching, searchError, semanticStatus, attempt])

  const docs = useMemo(
    () => Object.values(library.entries).flatMap((e) => (e.doc ? [e.doc] : [])),
    [library.entries]
  )
  // Related meetings are ranked against the whole archive, so tags do not narrow them.
  const tagged = useMemo(
    () =>
      relatedTo
        ? docs
        : docs.filter(
            (doc) =>
              (!kind || doc.kind === kind) &&
              (!group || groupKey(splitTitle(doc.title).group) === groupKey(group))
          ),
    [docs, relatedTo, kind, group]
  )
  const view = useMemo(
    () => archiveView(tagged, { topic, relatedTo }, q ? (found?.rows ?? []) : undefined),
    [tagged, topic, relatedTo, q, found]
  )
  const byId = useMemo(() => new Map(docs.map((doc) => [doc.meetingId, doc])), [docs])
  const allGroups = useMemo(() => groupByName(docs), [docs])
  const groups = useMemo(() => groupByName(tagged), [tagged])
  const knownTopics = useMemo(() => topicLabels(docs), [docs])
  const missing = !!relatedTo && library.loaded && !library.syncing && !view.source
  // Without its source meeting a related search would list everything.
  const items = useMemo(() => (relatedTo && !view.source ? [] : view.items), [relatedTo, view])
  const groupKeys = new Set(allGroups.map((g) => g.key))
  const topics =
    relatedTo && !view.source ? [] : view.topics.filter((t) => !groupKeys.has(groupKey(t.label)))
  const source = view.source?.title ?? ''
  const { topicsPending } = library
  // A saved list is shown at once and refreshed quietly.
  const busy = searching || (library.syncing && !library.loaded)
  const error = library.error || searchError || (missing ? '기준 회의를 찾을 수 없습니다.' : '')
  function refresh() {
    library.sync()
    if (q) setAttempt((n) => n + 1)
  }

  // Counts need every meeting, whatever the current filter.
  const related = useMemo(
    () => (library.loaded ? relatedCounts(docs) : undefined),
    [library.loaded, docs]
  )
  const ranked = !!(q || relatedTo)
  const byDate = !ranked || sort === 'date'
  const sections = useMemo(() => {
    if (!byDate) return [{ label: '', rows: items }]
    const result: { label: string; rows: ArchiveResult[] }[] = []
    const rows = [...items].sort(
      (a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)
    )
    for (const row of rows) {
      const label = formatDate(row.createdAt, month) || '날짜 없음'
      if (result.at(-1)?.label !== label) result.push({ label, rows: [] })
      result.at(-1)!.rows.push(row)
    }
    return result
  }, [items, byDate])

  // A topic seen once leads nowhere new. Offer recurring topics first.
  const recurring = topics.filter((t) => t.count > 1)
  const leading = (recurring.length ? recurring : topics).slice(0, 10)
  const active = topics.find((t) => t.key === topic)
  if (active && !leading.includes(active)) leading.push(active)
  const hiddenTopics = topics.length - leading.length
  const shownTopics = allTopics
    ? topics.filter((t) => t.label.toLowerCase().includes(topicFilter.trim().toLowerCase()))
    : leading

  const filtered = !!(q || topic || relatedTo || group)
  const managing = viewMode === 'tags' && !filtered
  // Without named sections there is nothing to list first.
  const landing = viewMode || (allGroups.length ? '' : 'list')
  // A topic seen once has no history yet. The side list still leads to it.
  const topicGroups = useMemo(() => {
    const all = groupByTopic(tagged)
    const recurring = all.filter((g) => g.docs.length > 1)
    return recurring.length ? recurring : all
  }, [tagged])
  const cards =
    filtered || managing || landing === 'list'
      ? undefined
      : landing === 'topics'
        ? topicGroups.map((g) => ({ ...g, href: { topic: g.key, view: 'topics' } }))
        : groups.map((g) => ({ ...g, href: { group: g.name } }))
  // One group or topic is a history to read rather than a list to scan.
  const showHistory =
    !q && !relatedTo && (topic ? viewMode === 'topics' : !!group && viewMode !== 'list')
  const tagUses = useMemo(
    () => ({
      groups: allGroups.map((g) => ({ name: g.name, count: g.docs.length })),
      topics: topicUses(docs),
    }),
    [allGroups, docs]
  )
  const shown = managing
    ? tagUses.groups.length + tagUses.topics.length
    : (cards?.length ?? items.length)

  const [saveError, setSaveError] = useState('')
  // Shown until the archive has them, so quick edits build on each other.
  const [edits, setEdits] = useState<Record<string, MeetingTags>>({})
  async function save(request: Promise<unknown>) {
    setSaveError('')
    try {
      await request
      await library.resync()
    } catch (e) {
      setSaveError(apiErrorMessage(e, '태그를 저장하지 못했습니다.'))
    }
  }
  async function saveTags(id: string, tags: MeetingTags) {
    setEdits((prev) => ({ ...prev, [id]: tags }))
    await save(api.meetings.updateTags(id, tags))
    setEdits(({ [id]: latest, ...rest }) => (latest === tags ? rest : { ...rest, [id]: latest }))
  }
  function editor(doc?: ArchiveDocument) {
    if (!doc || DEMO) return
    const edited = edits[doc.meetingId]
    return (
      <TagEditor
        align="right"
        group={splitTitle(doc.title).group}
        knownGroups={allGroups.map((g) => g.name)}
        kind={edited?.kind ?? doc.kind}
        topics={edited?.topics ?? topicLabels([doc])}
        tags={edited ?? doc.tags}
        knownTopics={knownTopics}
        onGroup={(name) =>
          save(api.meetings.updateTitle(doc.meetingId, withGroup(doc.title, name, doc.createdAt)))
        }
        onTags={(tags) => void saveTags(doc.meetingId, tags)}
      >
        태그 편집
      </TagEditor>
    )
  }

  const topicLabel = topics.find((t) => t.key === topic)?.label || topic
  return (
    <main className="mx-auto max-w-5xl px-5 pb-20 pt-6 sm:px-10 sm:pt-10">
      <h1 className="text-2xl font-semibold tracking-tight text-ink sm:text-3xl">회의 보관함</h1>
      <form
        role="search"
        className="mt-4 flex items-center gap-3 rounded-lg border border-subtle bg-panel px-3 py-2 focus-within:ring-2 focus-within:ring-accent-500"
        onSubmit={(e) => {
          e.preventDefault()
          if (input.trim() === q) refresh()
          else router.push(archiveUrl({ ...query, q: input.trim() }))
        }}
      >
        <Icon name="search" className="ml-1 h-5 w-5 text-muted" />
        <input
          aria-label="보관함 검색"
          type="search"
          maxLength={320}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="그룹, 주제, 질문 검색"
          className="min-w-0 flex-1 bg-transparent py-1.5 text-sm text-ink outline-none"
        />
        <button className="ui-button ui-button-primary min-h-9 px-4 text-xs">검색</button>
      </form>
      <div className="mt-6 grid min-w-0 gap-6 sm:mt-8 sm:grid-cols-[13rem_minmax(0,1fr)] sm:gap-8">
        <div className="min-w-0 space-y-5 sm:border-r sm:border-subtle sm:pr-5">
          {allGroups.length > 0 && (
            <nav aria-label="그룹별 회의">
              <h2 className="mb-2 text-xs font-semibold text-muted sm:mb-3">그룹</h2>
              <div className="flex gap-1 overflow-x-auto pb-1 sm:max-h-72 sm:flex-col sm:overflow-y-auto">
                {allGroups.map((g) => {
                  const active = groupKey(group) === g.key
                  return (
                    <Link
                      key={g.key}
                      href={archiveUrl({ group: active ? '' : g.name, kind })}
                      prefetch={false}
                      aria-current={active ? 'true' : undefined}
                      className={`flex shrink-0 items-baseline justify-between gap-2 rounded-md px-2.5 py-1.5 text-sm ${active ? 'bg-accent-100 font-medium text-accent-900 dark:bg-accent-900 dark:text-accent-100' : 'text-muted hover:bg-subtle hover:text-ink'}`}
                    >
                      <span className="min-w-0 break-keep [overflow-wrap:anywhere]">{g.name}</span>
                      <span className="shrink-0 text-xs tabular-nums">{g.docs.length}</span>
                    </Link>
                  )
                })}
              </div>
            </nav>
          )}
          <nav aria-label="주제별 회의">
            <h2 className="mb-2 text-xs font-semibold text-muted sm:mb-3">주제별 보기</h2>
            {allTopics && (
              <input
                type="search"
                aria-label="주제 찾기"
                placeholder="주제 찾기"
                value={topicFilter}
                onChange={(e) => setTopicFilter(e.target.value)}
                className="ui-input mb-2 w-full py-1.5 text-sm"
              />
            )}
            <div
              className={`flex items-start gap-1 sm:flex-col sm:items-stretch ${allTopics ? 'max-h-96 flex-wrap overflow-y-auto sm:max-h-[60vh] sm:flex-nowrap' : 'overflow-x-auto pb-1 sm:overflow-visible sm:pb-0'}`}
            >
              {[{ key: '', label: '전체 주제', count: 0 }, ...shownTopics].map((t) => (
                <Link
                  key={t.key}
                  href={archiveUrl({ ...query, topic: t.key })}
                  prefetch={false}
                  aria-current={topic === t.key ? 'true' : undefined}
                  className={`flex shrink-0 items-baseline justify-between gap-2 rounded-md px-2.5 py-1.5 text-sm ${topic === t.key ? 'bg-accent-100 font-medium text-accent-900 dark:bg-accent-900 dark:text-accent-100' : 'text-muted hover:bg-subtle hover:text-ink'}`}
                >
                  <span className="min-w-0 break-keep [overflow-wrap:anywhere]">{t.label}</span>
                  {!!t.count && <span className="shrink-0 text-xs tabular-nums">{t.count}</span>}
                </Link>
              ))}
            </div>
            {hiddenTopics > 0 && (
              <button
                type="button"
                className="mt-1 px-2.5 py-1.5 text-xs text-muted hover:underline"
                aria-expanded={allTopics}
                onClick={() => {
                  setAllTopics(!allTopics)
                  setTopicFilter('')
                }}
              >
                {allTopics ? '주제 접기' : `주제 ${hiddenTopics}개 더 보기`}
              </button>
            )}
            {!DEMO && (
              <Link
                href={archiveUrl({ view: 'tags' })}
                prefetch={false}
                aria-current={managing ? 'page' : undefined}
                className="mt-3 block px-2.5 py-1.5 text-xs text-muted underline hover:text-ink"
              >
                태그 관리
              </Link>
            )}
          </nav>
        </div>
        <section aria-label="검색 결과" className="min-w-0">
          {relatedTo && (
            <div className="mb-4 flex items-center justify-between gap-3 rounded-md bg-subtle px-3 py-2 text-xs text-ink">
              <span>기준 회의 · {source || '조회 중'}</span>
              <Link
                href={archiveUrl({ q, topic, group, kind, view: viewMode })}
                aria-label="관련 회의 조건 해제"
              >
                <Icon name="close" />
              </Link>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-subtle pb-3">
            <h2 className="min-w-0 break-words text-base font-semibold text-ink">
              {[group, topicLabel].filter(Boolean).join(' · ') ||
                (relatedTo
                  ? '관련 회의'
                  : q
                    ? '검색 결과'
                    : managing
                      ? '태그 관리'
                      : !cards
                        ? '전체 회의'
                        : landing === 'topics'
                          ? '주제별 회의'
                          : '그룹별 회의')}
              <span className="ml-2 text-sm font-normal tabular-nums text-muted">{shown}</span>
              {(q || topic || relatedTo || group || managing) && (
                <Link
                  href={archiveUrl({})}
                  className="ml-3 text-xs font-normal text-muted hover:underline"
                >
                  전체 보기
                </Link>
              )}
            </h2>
            <div className="flex items-center gap-2">
              {ranked && (
                <select
                  aria-label="정렬"
                  value={sort}
                  onChange={(e) => setSort(e.target.value as typeof sort)}
                  className="ui-input !w-auto shrink-0 py-1 text-xs"
                >
                  <option value="score">관련순</option>
                  <option value="date">최신순</option>
                </select>
              )}
              {!relatedTo && !managing && (
                <select
                  aria-label="구분"
                  value={kind}
                  onChange={(e) => router.push(archiveUrl({ ...query, kind: e.target.value }))}
                  className="ui-input !w-auto shrink-0 py-1 text-xs"
                >
                  <option value="">모든 구분</option>
                  {Object.entries(MEETING_KINDS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              )}
              {!managing && !q && !topic && !relatedTo && !group && docs.length > 0 && (
                <nav
                  aria-label="보관함 보기"
                  className="inline-flex shrink-0 gap-1 whitespace-nowrap rounded-lg border border-subtle bg-subtle p-1"
                >
                  {[
                    ...(allGroups.length ? [{ value: '', label: '그룹별' }] : []),
                    { value: 'topics', label: '주제별' },
                    { value: 'list', label: '전체 회의' },
                  ].map((v) => (
                    <Link
                      key={v.label}
                      href={archiveUrl({ kind, view: v.value })}
                      scroll={false}
                      prefetch={false}
                      aria-current={v.value === landing ? 'page' : undefined}
                      className={`rounded-md px-2.5 py-1.5 text-xs font-medium ${v.value === landing ? 'bg-panel text-ink shadow-sm' : 'text-muted hover:text-ink'}`}
                    >
                      {v.label}
                    </Link>
                  ))}
                </nav>
              )}
            </div>
          </div>
          {saveError && (
            <p role="alert" className="mt-4 text-sm text-ink">
              {saveError}
            </p>
          )}
          {busy && (
            <p role="status" className="mt-4 text-sm text-muted">
              회의 기록을 확인하고 있습니다…
            </p>
          )}
          {error && (
            <div role="alert" className="mt-5 text-sm text-ink">
              {error}
              <button className="ui-button ui-button-secondary ml-2" onClick={refresh}>
                다시 시도
              </button>
            </div>
          )}
          {!busy && !error && topicsPending && (
            <div
              role="status"
              className="mt-4 flex flex-wrap items-center gap-2 text-sm text-muted"
            >
              일부 회의의 주제를 아직 정리하고 있습니다.
              <button type="button" className="underline" onClick={refresh}>
                주제 새로고침
              </button>
            </div>
          )}
          {!busy && !error && semanticStatus && (
            <div
              role="status"
              className="mt-4 flex flex-wrap items-center gap-2 text-sm text-muted"
            >
              {semanticStatus === 'indexing'
                ? '일부 회의의 의미 검색을 준비하고 있습니다.'
                : '일부 회의에서 의미 검색을 사용할 수 없습니다. 키워드 검색 결과를 표시합니다.'}
              <button type="button" className="underline" onClick={refresh}>
                결과 새로고침
              </button>
            </div>
          )}
          {!busy && !error && !shown && semanticStatus !== 'indexing' && (
            <p className="py-12 text-sm text-muted">
              {relatedTo
                ? '함께 다룬 주제가 있는 회의를 찾지 못했습니다.'
                : q || topic || group || kind
                  ? '검색 조건에 맞는 회의가 없습니다.'
                  : '저장된 회의가 없습니다.'}
            </p>
          )}
          {managing ? (
            library.loaded &&
            !DEMO && <TagManager docs={docs} {...tagUses} resync={library.resync} />
          ) : cards ? (
            <ul>
              {cards.map((g) => {
                const [latest] = g.docs
                const { digest } = latest
                const line = digest?.decisions[0] ?? digest?.topics[0]?.point ?? latest.overview
                return (
                  <li key={g.key} className="border-b border-subtle">
                    <Link
                      prefetch={false}
                      href={archiveUrl({ ...g.href, kind })}
                      className="group block py-4"
                    >
                      <span className="flex items-baseline justify-between gap-4">
                        <span className="min-w-0 break-words text-base font-semibold text-ink group-hover:underline">
                          {g.name}
                        </span>
                        <span className="shrink-0 text-xs tabular-nums text-muted">
                          회의 {g.docs.length}건 · {formatDate(latest.createdAt, day)}
                        </span>
                      </span>
                      <span className="mt-1 block break-words text-sm text-ink">
                        {splitTitle(latest.title).rest || latest.title}
                      </span>
                      {line && (
                        <span className="mt-0.5 line-clamp-2 break-words text-sm text-muted">
                          {line}
                        </span>
                      )}
                    </Link>
                  </li>
                )
              })}
            </ul>
          ) : showHistory ? (
            sections
              .flatMap(({ rows }) => rows)
              .flatMap((row) => byId.get(row.meetingId) ?? [])
              .map((doc) => (
                <MeetingDigestCard
                  key={doc.meetingId}
                  doc={doc}
                  defaultOpen
                  showGroup={!group}
                  actions={editor(doc)}
                />
              ))
          ) : (
            sections.map(({ label, rows }) => (
              <section key={label} aria-label={label || undefined}>
                {label && <h3 className="pt-5 text-xs font-semibold text-muted">{label}</h3>}
                <ul>
                  {rows.map((item) => (
                    <MeetingRow
                      key={item.meetingId}
                      item={item}
                      doc={byId.get(item.meetingId)}
                      editor={editor(byId.get(item.meetingId))}
                      query={query}
                      related={related?.get(item.meetingId)}
                    />
                  ))}
                </ul>
              </section>
            ))
          )}
        </section>
      </div>
    </main>
  )
}

function ArchiveScreen({ owner }: { owner: string }) {
  const params = useSearchParams()
  // Held above the keyed browser so that changing a filter keeps the list and past searches.
  const library = useArchiveLibrary(owner, { demo: DEMO })
  const [searches] = useState(() => new Map<string, SearchResult & { at: number }>())
  return (
    <ArchiveBrowser
      key={JSON.stringify(
        ['q', 'topic', 'relatedTo', 'group', 'kind', 'view'].map((name) => params.get(name))
      )}
      group={params.get('group')?.trim() || ''}
      kind={isMeetingKind(params.get('kind')) ? params.get('kind')! : ''}
      view={['list', 'topics', 'tags'].find((v) => v === params.get('view')) ?? ''}
      q={params.get('q')?.trim() || ''}
      topic={params.get('topic') || ''}
      relatedTo={params.get('relatedTo') || ''}
      library={library}
      searches={searches}
    />
  )
}

function ArchiveRoute() {
  const { user, isLoading, setUser } = useAuth()
  if (process.env.NEXT_PUBLIC_COGNITO_USER_POOL_ID) {
    if (isLoading)
      return (
        <p role="status" className="p-8 text-muted">
          로그인 상태 확인 중…
        </p>
      )
    if (!user) return <AuthScreen onAuth={setUser} />
  }
  return (
    <div className="h-dvh overflow-y-auto bg-panel">
      <header className="flex h-16 items-center justify-between gap-4 border-b border-subtle px-5 sm:px-10">
        <BrandLogo />
        <a href="/?from=archive" className="ui-button ui-button-secondary text-xs">
          <Icon name="mic" />
          녹음 화면
        </a>
      </header>
      <ArchiveScreen key={user?.getUsername() ?? ''} owner={user?.getUsername() ?? 'local'} />
    </div>
  )
}

export default function Archive() {
  return (
    <Suspense
      fallback={
        <p role="status" className="p-8 text-muted">
          보관함을 여는 중…
        </p>
      }
    >
      <ArchiveRoute />
    </Suspense>
  )
}
