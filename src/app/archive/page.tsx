'use client'

import { Suspense, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import AuthScreen from '@/components/AuthScreen'
import ArchiveGraph from '@/components/ArchiveGraph'
import BrandLogo from '@/components/BrandLogo'
import Icon from '@/components/ui/Icon'
import { useAuth } from '@/context/AuthContext'
import { api, apiErrorMessage } from '@/lib/api'
import {
  archiveMeetingUrl,
  buildArchiveDocument,
  canonicalTopics,
  compareArchiveResults,
  dropWeakMatches,
  matchedParts,
  queryTerms,
  relatedCounts,
  rankRelated,
  searchArchive,
  type ArchivePage,
  type ArchiveQuery,
  type ArchiveResult,
} from '@/lib/archive'
import { DEMO_TOPICS, MOCK_MEETINGS } from '@/lib/demoMeetings'

function archiveUrl(query: ArchiveQuery, graph = false) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, value)
  if (graph) params.set('view', 'graph')
  return params.size ? '/archive/?' + params : '/archive/'
}

function demoPage(query: ArchiveQuery) {
  const docs = MOCK_MEETINGS.map((m) =>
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
  const source = docs.find((d) => d.meetingId === query.relatedTo)
  if (query.relatedTo && !source)
    throw new Error('API 404: {"error":"기준 회의를 찾을 수 없습니다."}')
  return searchArchive(docs, query, source)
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

function MeetingRow({
  item,
  query,
  related,
}: {
  item: ArchiveResult
  query: ArchiveQuery
  related?: number
}) {
  const matched = item.topics.filter((t) => item.matchedTopics.includes(t.key))
  const topics = query.relatedTo ? item.topics.filter((t) => !matched.includes(t)) : item.topics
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
      {topics.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {topics.slice(0, 5).map((t) => (
            <Link
              key={t.key}
              prefetch={false}
              aria-current={query.topic === t.key ? 'true' : undefined}
              className={`rounded-md px-2 py-1 text-xs ${query.topic === t.key ? 'bg-accent-100 font-medium text-accent-900 dark:bg-accent-900 dark:text-accent-100' : 'bg-subtle text-muted hover:text-ink'}`}
              href={archiveUrl({ ...query, topic: t.key })}
            >
              {t.label}
            </Link>
          ))}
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
  graph,
}: ArchiveQuery & { graph: boolean }) {
  const router = useRouter()
  const query = { q, topic, relatedTo }
  const [input, setInput] = useState(q)
  const [items, setItems] = useState<ArchiveResult[]>([])
  const [topics, setTopics] = useState<ArchivePage['topics']>([])
  const [source, setSource] = useState('')
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [semanticStatus, setSemanticStatus] = useState<ArchivePage['semanticStatus']>()
  const [topicsPending, setTopicsPending] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [allTopics, setAllTopics] = useState(false)
  const [topicFilter, setTopicFilter] = useState('')
  const [sort, setSort] = useState<'score' | 'date'>('score')
  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      setBusy(true)
      setError('')
      setItems([])
      setTopics([])
      setSemanticStatus(undefined)
      setTopicsPending(false)
      let semantic: ArchivePage['semanticStatus']
      const results = new Map<string, ArchiveResult>()
      const facets = new Map<string, ArchivePage['topics'][number]>()
      const corpus = { meetings: 0, counts: {} as Record<string, number> }
      const params = new URLSearchParams({ q, topic, relatedTo })
      do {
        const page = process.env.NEXT_PUBLIC_API_ENDPOINT
          ? await api.archive(params, controller.signal)
          : demoPage({ q, topic, relatedTo })
        if (controller.signal.aborted) return
        if (
          page.semanticStatus === 'unavailable' ||
          (page.semanticStatus === 'indexing' && semantic !== 'unavailable')
        ) {
          semantic = page.semanticStatus
        }
        setSemanticStatus(semantic)
        if (page.topicsPending) setTopicsPending(true)
        for (const row of page.results) results.set(row.meetingId, row)
        for (const t of page.topics) {
          facets.set(t.key, { ...t, count: (facets.get(t.key)?.count ?? 0) + t.count })
        }
        if (page.corpus) {
          corpus.meetings += page.corpus.meetings
          for (const [key, n] of Object.entries(page.corpus.counts))
            corpus.counts[key] = (corpus.counts[key] ?? 0) + n
        }
        const rows = dropWeakMatches(Array.from(results.values()))
        setItems(corpus.meetings ? rankRelated(rows, corpus) : rows.sort(compareArchiveResults))
        setTopics(
          Array.from(facets.values()).sort(
            (a, b) => b.count - a.count || a.label.localeCompare(b.label, 'ko')
          )
        )
        setSource(page.sourceTitle || '')
        if (!page.nextCursor) break
        params.set('cursor', page.nextCursor)
      } while (!controller.signal.aborted)
    }
    load()
      .catch((e) => {
        if (!controller.signal.aborted) setError(apiErrorMessage(e, '회의를 불러오지 못했습니다.'))
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => controller.abort()
  }, [q, topic, relatedTo, attempt])

  useEffect(() => {
    if (busy || error || (semanticStatus !== 'indexing' && !topicsPending) || attempt >= 3) return
    const timer = setTimeout(() => setAttempt((n) => n + 1), 4000 * (attempt + 1))
    return () => clearTimeout(timer)
  }, [busy, error, semanticStatus, topicsPending, attempt])

  // Counts need every meeting, so they are known only for the complete, unfiltered list.
  const complete = !busy && !error && !q && !topic && !relatedTo
  const related = useMemo(() => (complete ? relatedCounts(items) : undefined), [complete, items])
  const ranked = !!(q || relatedTo)
  const byDate = !ranked || sort === 'date'
  const groups = useMemo(() => {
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

  const topicLabel = topics.find((t) => t.key === topic)?.label || topic
  return (
    <main className="mx-auto max-w-5xl px-5 pb-20 pt-6 sm:px-10 sm:pt-10">
      <h1 className="text-2xl font-semibold tracking-tight text-ink sm:text-3xl">회의 보관함</h1>
      <form
        role="search"
        className="mt-4 flex items-center gap-3 rounded-lg border border-subtle bg-panel px-3 py-2 focus-within:ring-2 focus-within:ring-accent-500"
        onSubmit={(e) => {
          e.preventDefault()
          if (input.trim() === q) setAttempt((n) => n + 1)
          else router.push(archiveUrl({ ...query, q: input.trim() }, graph))
        }}
      >
        <Icon name="search" className="ml-1 h-5 w-5 text-muted" />
        <input
          aria-label="보관함 검색"
          type="search"
          maxLength={320}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="프로젝트, 주제, 질문 검색"
          className="min-w-0 flex-1 bg-transparent py-1.5 text-sm text-ink outline-none"
        />
        <button className="ui-button ui-button-primary min-h-9 px-4 text-xs">검색</button>
      </form>
      <div className="mt-6 grid min-w-0 gap-6 sm:mt-8 sm:grid-cols-[13rem_minmax(0,1fr)] sm:gap-8">
        <nav aria-label="주제별 회의" className="min-w-0 sm:border-r sm:border-subtle sm:pr-5">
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
                href={archiveUrl({ ...query, topic: t.key }, graph)}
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
        </nav>
        <section aria-label="검색 결과" className="min-w-0">
          {relatedTo && (
            <div className="mb-4 flex items-center justify-between gap-3 rounded-md bg-subtle px-3 py-2 text-xs text-ink">
              <span>기준 회의 · {source || '조회 중'}</span>
              <Link href={archiveUrl({ q, topic }, graph)} aria-label="관련 회의 조건 해제">
                <Icon name="close" />
              </Link>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-subtle pb-3">
            <h2 className="min-w-0 break-words text-base font-semibold text-ink">
              {topicLabel || (relatedTo ? '관련 회의' : q ? '검색 결과' : '전체 회의')}
              <span className="ml-2 text-sm font-normal tabular-nums text-muted">
                {items.length}
              </span>
              {(q || topic || relatedTo) && (
                <Link
                  href={archiveUrl({}, graph)}
                  className="ml-3 text-xs font-normal text-muted hover:underline"
                >
                  전체 보기
                </Link>
              )}
            </h2>
            <div className="flex items-center gap-2">
              {ranked && !graph && (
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
              <nav
                aria-label="보관함 보기"
                className="inline-flex shrink-0 gap-1 whitespace-nowrap rounded-lg border border-subtle bg-subtle p-1"
              >
                {[
                  { value: false, label: '목록', icon: 'archive' as const },
                  { value: true, label: '관계 그래프', icon: 'network' as const },
                ].map((v) => (
                  <Link
                    key={v.label}
                    href={archiveUrl(query, v.value)}
                    scroll={false}
                    prefetch={false}
                    aria-current={v.value === graph ? 'page' : undefined}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium ${v.value === graph ? 'bg-panel text-ink shadow-sm' : 'text-muted hover:text-ink'}`}
                  >
                    <Icon name={v.icon} className="h-3.5 w-3.5" />
                    {v.label}
                  </Link>
                ))}
              </nav>
            </div>
          </div>
          {busy && (
            <p role="status" className="mt-4 text-sm text-muted">
              회의 기록을 확인하고 있습니다…
            </p>
          )}
          {error && (
            <div role="alert" className="mt-5 text-sm text-ink">
              {error}
              <button
                className="ui-button ui-button-secondary ml-2"
                onClick={() => setAttempt((n) => n + 1)}
              >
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
              <button type="button" className="underline" onClick={() => setAttempt((n) => n + 1)}>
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
              <button type="button" className="underline" onClick={() => setAttempt((n) => n + 1)}>
                결과 새로고침
              </button>
            </div>
          )}
          {!busy && !error && !items.length && semanticStatus !== 'indexing' && (
            <p className="py-12 text-sm text-muted">
              {relatedTo
                ? '함께 다룬 주제가 있는 회의를 찾지 못했습니다.'
                : q || topic
                  ? '검색 조건에 맞는 회의가 없습니다.'
                  : '저장된 회의가 없습니다.'}
            </p>
          )}
          {graph ? (
            <ArchiveGraph rows={items} topic={topic} sourceId={relatedTo} sourceTitle={source} />
          ) : (
            groups.map(({ label, rows }) => (
              <section key={label} aria-label={label || undefined}>
                {label && <h3 className="pt-5 text-xs font-semibold text-muted">{label}</h3>}
                <ul>
                  {rows.map((item) => (
                    <MeetingRow
                      key={item.meetingId}
                      item={item}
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

function ArchiveRoute() {
  const params = useSearchParams()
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
      <ArchiveBrowser
        key={JSON.stringify([
          user?.getUsername(),
          params.get('q'),
          params.get('topic'),
          params.get('relatedTo'),
        ])}
        graph={params.get('view') === 'graph'}
        q={params.get('q') || ''}
        topic={params.get('topic') || ''}
        relatedTo={params.get('relatedTo') || ''}
      />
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
