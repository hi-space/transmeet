'use client'

import { Suspense, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import AuthScreen from '@/components/AuthScreen'
import BrandLogo from '@/components/BrandLogo'
import TagEditor from '@/components/TagEditor'
import TagManager from '@/components/TagManager'
import ArchiveAnswerCard from '@/components/archive/ArchiveAnswer'
import ArchiveFilters from '@/components/archive/ArchiveFilters'
import ArchiveMeetingCard from '@/components/archive/ArchiveMeetingCard'
import PanelResizer from '@/components/archive/PanelResizer'
import ArchiveOverview, { SelectedMeeting } from '@/components/archive/ArchiveOverview'
import Icon from '@/components/ui/Icon'
import { useAuth } from '@/context/AuthContext'
import { api, apiErrorMessage } from '@/lib/api'
import {
  archiveFacets,
  archiveOverview,
  archiveUrl,
  archiveView,
  dropWeakMatches,
  groupByName,
  inGroup,
  inPeriod,
  parsePeriod,
  periodLabel,
  relatedCounts,
  searchArchive,
  toggleTopic,
  topicLabels,
  topicUses,
  type ArchiveAnswer,
  type ArchiveDocument,
  type ArchiveFilter,
  type ArchivePage,
  type ArchiveResult,
} from '@/lib/archive'
import { useArchivePanels } from '@/hooks/useArchivePanels'
import { useArchiveLibrary } from '@/hooks/useArchiveLibrary'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { demoArchive, demoDocuments } from '@/lib/demoArchive'
import type { MeetingTags } from '@/lib/meetingTags'
import { meetingGroup, titleForGroup } from '@/lib/meetingTitle'

const DEMO = demoArchive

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
    const page: ArchivePage = demoArchive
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

function ArchiveBrowser({
  q = '',
  topic,
  relatedTo = '',
  group = '',
  period = '',
  ask = '',
  view: viewMode = '',
  library,
  panels,
  searches,
  answers,
}: Omit<ArchiveFilter, 'topic'> & {
  topic: string[]
  library: ReturnType<typeof useArchiveLibrary>
  panels: ReturnType<typeof useArchivePanels>
  searches: Map<string, SearchResult & { at: number }>
  answers: Map<string, ArchiveAnswer>
}) {
  const router = useRouter()
  const query = { q, ask, topic, relatedTo, group, period, view: viewMode }
  const [input, setInput] = useState(q)
  const [found, setFound] = useState<SearchResult | undefined>()
  const [searching, setSearching] = useState(!!q)
  const [searchError, setSearchError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [selectedId, setSelectedId] = useState('')
  const wide = useMediaQuery('(min-width: 1280px)')
  const resultsRef = useRef<HTMLElement>(null)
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
  // Everything is ranked against the whole archive first. The group narrows the outcome.
  const view = useMemo(
    () => archiveView(docs, { topic, relatedTo }, q ? (found?.rows ?? []) : undefined),
    [docs, topic, relatedTo, q, found]
  )
  const byId = useMemo(() => new Map(docs.map((doc) => [doc.meetingId, doc])), [docs])
  const allGroups = useMemo(() => groupByName(docs), [docs])
  const knownTopics = useMemo(() => topicLabels(docs), [docs])
  const missing = !!relatedTo && library.loaded && !library.syncing && !view.source
  // Without its source meeting a related search would list everything.
  const unknown = !!relatedTo && !view.source
  const anyPeriod = useMemo(
    () => (unknown ? [] : view.items.filter((row) => !group || inGroup(row, group))),
    [unknown, view, group]
  )
  // A question looks through every meeting the other conditions allow, whatever the search found.
  const narrowed = !!(topic.length || relatedTo || group || period)
  const scope = useMemo(() => {
    if (!ask || !narrowed) return
    const now = new Date()
    return archiveView(docs, { topic, relatedTo })
      .items.filter((row) => (!group || inGroup(row, group)) && inPeriod(row, period, now))
      .map((row) => row.meetingId)
  }, [ask, narrowed, docs, topic, relatedTo, group, period])
  const items = useMemo(() => {
    const now = new Date()
    return anyPeriod.filter((row) => inPeriod(row, period, now))
  }, [anyPeriod, period])
  const facets = useMemo(() => {
    const now = new Date()
    const all = unknown ? [] : view.all.filter((row) => inPeriod(row, period, now))
    return archiveFacets(docs, all, { group, topic })
  }, [docs, unknown, view, group, topic, period])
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
  const rows = useMemo(
    () =>
      ranked && sort === 'score'
        ? items
        : [...items].sort(
            (a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)
          ),
    [items, ranked, sort]
  )
  const shownDocs = useMemo(
    () => items.flatMap((row) => byId.get(row.meetingId) ?? []),
    [items, byId]
  )
  const overview = useMemo(
    () => archiveOverview(shownDocs, facets.topics, new Date(), anyPeriod),
    [shownDocs, facets, anyPeriod]
  )
  // A filter may take the selected card away.
  const selected = items.some((row) => row.meetingId === selectedId)
    ? byId.get(selectedId)
    : undefined
  const similar = useMemo(
    () => (selected ? archiveView(docs, { relatedTo: selected.meetingId }).items : []),
    [docs, selected]
  )
  useEffect(() => {
    resultsRef.current?.scrollTo({ top: 0 })
  }, [topic, relatedTo, group, period, viewMode])

  const filtered = !!(q || topic.length || relatedTo || group || period)
  const managing = viewMode === 'tags' && !filtered
  const tagUses = useMemo(
    () => ({
      groups: allGroups.map((g) => ({ name: g.name, count: g.docs.length })),
      topics: topicUses(docs),
    }),
    [allGroups, docs]
  )
  const shown = managing ? tagUses.groups.length + tagUses.topics.length : items.length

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
    if (!doc || demoArchive) return
    const edited = edits[doc.meetingId]
    return (
      <TagEditor
        align="right"
        group={meetingGroup(doc).group}
        suggestFor={doc.meetingId}
        knownGroups={allGroups.map((g) => g.name)}
        topics={edited?.topics ?? topicLabels([doc])}
        tags={edited ?? doc.tags}
        knownTopics={knownTopics}
        onGroup={(name) =>
          save(
            api.meetings.updateGroup(doc.meetingId, name, titleForGroup(doc, name, doc.createdAt))
          )
        }
        onTags={(tags) => void saveTags(doc.meetingId, tags)}
      >
        태그 편집
      </TagEditor>
    )
  }

  const chosenTopics = topic.map((key) => ({
    key,
    label: facets.topics.find((t) => t.key === key)?.label || key,
  }))
  const conditions = [
    ...(q ? [{ name: '검색', label: `‘${q}’`, without: { q: '', ask: '' } }] : []),
    ...(relatedTo
      ? [
          {
            name: '관련 회의',
            label: `기준 회의 · ${source || '조회 중'}`,
            without: { relatedTo: '' },
          },
        ]
      : []),
    ...(period ? [{ name: '기간', label: periodLabel(period), without: { period: '' } }] : []),
    ...(group ? [{ name: '그룹', label: group, without: { group: '' } }] : []),
    ...chosenTopics.map(({ key, label }) => ({
      name: '태그',
      label,
      without: { topic: toggleTopic(topic, key) },
    })),
  ]
  const detail = selected && (
    <SelectedMeeting
      separate={wide}
      doc={selected}
      related={similar}
      byId={byId}
      sameGroup={docs.filter(
        (doc) => doc.meetingId !== selected.meetingId && inGroup(doc, meetingGroup(selected).group)
      )}
    />
  )
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-canvas font-sans">
      <header className="app-header relative z-20 flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-subtle bg-panel px-3 py-2 lg:h-14 lg:px-4 lg:py-0">
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- 회의 화면은 새로 불러와 연다 */}
        <a
          href="/?from=archive"
          aria-label="TransMeet 회의 화면으로 이동"
          className="inline-flex shrink-0 rounded-md py-1"
        >
          <BrandLogo />
        </a>
        <h1 className="text-sm font-semibold text-ink">회의 보관함</h1>
        <form
          role="search"
          className="flex min-w-0 items-center gap-2 rounded-lg border border-subtle bg-subtle py-0.5 pl-3 pr-1 focus-within:border-accent-500 focus-within:ring-2 focus-within:ring-accent-500/20 max-sm:order-last max-sm:w-full sm:mx-auto sm:max-w-2xl sm:flex-1"
          onSubmit={(e) => {
            e.preventDefault()
            const next = input.trim()
            const submitter = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null
            const asking = next && submitter?.value === 'ask' ? '1' : ''
            if (next === q && asking === ask) refresh()
            else router.push(archiveUrl({ ...query, view: '', q: next, ask: asking }))
          }}
        >
          <Icon name="search" className="h-4 w-4 shrink-0 text-muted" />
          <input
            aria-label="보관함 검색"
            type="search"
            maxLength={320}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="검색하거나 지난 회의에 질문하기"
            className="min-w-0 flex-1 bg-transparent py-1.5 text-sm text-ink outline-none"
          />
          <button className="ui-button ui-button-primary min-h-8 shrink-0 px-3 py-1 text-xs">
            검색
          </button>
          {!DEMO && (
            <button
              value="ask"
              disabled={!input.trim()}
              title="지난 회의에서 답을 찾아 근거와 함께 보여 줍니다"
              className="ui-button ui-button-secondary min-h-8 shrink-0 px-3 py-1 text-xs"
            >
              질문하기
            </button>
          )}
        </form>
      </header>
      <main
        style={
          {
            '--archive-filters': `${panels.filters.width}px`,
            '--archive-overview': `${panels.overview.width}px`,
          } as CSSProperties
        }
        className="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto p-2 sm:grid-cols-[var(--archive-filters)_minmax(0,1fr)] sm:grid-rows-[minmax(0,1fr)] sm:overflow-hidden sm:p-3 xl:grid-cols-[var(--archive-filters)_minmax(0,1fr)_var(--archive-overview)]"
      >
        <div className="relative min-w-0 sm:min-h-0">
          <ArchiveFilters facets={facets} query={query} canManage={!DEMO} />
          <PanelResizer label="거르기 너비 조절" side="right" panel={panels.filters} />
        </div>
        <section
          ref={resultsRef}
          aria-label="검색 결과"
          className={`min-w-0 scrollbar-thin sm:overflow-y-auto sm:px-px sm:[container-type:inline-size] ${managing ? 'ui-surface p-4 sm:p-5 xl:col-span-2' : ''}`}
        >
          {ask && q && !DEMO && (!narrowed || (library.loaded && !unknown)) && (
            <div className="pb-4">
              <ArchiveAnswerCard
                q={q}
                scope={scope}
                scopeKey={JSON.stringify([topic, relatedTo, group, period])}
                scopeLabel={conditions
                  .filter((c) => c.name !== '검색')
                  .map((c) => c.label)
                  .join(' · ')}
                answers={answers}
              />
            </div>
          )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-1 pb-3">
            <h2 className="min-w-0 break-words text-lg font-bold leading-snug text-ink">
              {managing
                ? '태그 관리'
                : [group, chosenTopics.map((t) => t.label).join(', ')]
                    .filter(Boolean)
                    .join(' · ') || (relatedTo ? '관련 회의' : q ? '검색 결과' : '전체 회의')}{' '}
              <span className="ml-1 text-sm font-normal tabular-nums text-muted">
                {shown}
                {!managing && '건'}
              </span>
            </h2>
            {conditions.map(({ name, label, without }) => (
              <Link
                key={name + label}
                prefetch={false}
                href={archiveUrl({ ...query, ...without })}
                aria-label={`${name} 조건 해제 · ${label}`}
                className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md bg-accent-100 px-2.5 py-1 text-[0.8125rem] font-medium text-accent-900 hover:bg-accent-200 dark:bg-accent-900 dark:text-accent-100 dark:hover:bg-accent-800"
              >
                <span className="truncate">{label}</span>
                <Icon name="close" className="h-3 w-3 shrink-0" />
              </Link>
            ))}
            {(filtered || managing) && (
              <Link href={archiveUrl({})} className="text-[0.8125rem] text-muted hover:underline">
                전체 보기
              </Link>
            )}
            {ranked && (
              <select
                aria-label="정렬"
                value={sort}
                onChange={(e) => setSort(e.target.value as typeof sort)}
                className="ui-input ml-auto !w-auto shrink-0 py-1 text-xs"
              >
                <option value="score">관련순</option>
                <option value="date">최신순</option>
              </select>
            )}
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
              일부 회의의 태그를 아직 정리하고 있습니다.
              <button type="button" className="underline" onClick={refresh}>
                태그 새로고침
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
          {!busy && !error && !shown && !ask && semanticStatus !== 'indexing' && (
            <p className="py-12 text-sm text-muted">
              {relatedTo
                ? '비슷한 회의를 찾지 못했습니다.'
                : q || topic.length || group || period
                  ? '검색 조건에 맞는 회의가 없습니다.'
                  : '저장된 회의가 없습니다.'}
            </p>
          )}
          {managing ? (
            library.loaded &&
            !DEMO && <TagManager docs={docs} {...tagUses} resync={library.resync} />
          ) : (
            <div className="space-y-3 pb-1">
              {!wide && !selected && !busy && items.length > 0 && (
                <details>
                  <summary className="ui-surface px-4 py-3 text-sm font-semibold text-ink">
                    한눈에 보기
                  </summary>
                  <div className="pt-3">
                    <ArchiveOverview docs={shownDocs} overview={overview} query={query} />
                  </div>
                </details>
              )}
              {rows.map((item) => {
                const on = selected?.meetingId === item.meetingId
                return (
                  <ArchiveMeetingCard
                    key={item.meetingId}
                    item={item}
                    doc={byId.get(item.meetingId)}
                    query={query}
                    related={related?.get(item.meetingId)}
                    selected={on}
                    onSelect={() => setSelectedId(on ? '' : item.meetingId)}
                    editor={editor(byId.get(item.meetingId))}
                  >
                    {on && !wide && detail}
                  </ArchiveMeetingCard>
                )
              })}
            </div>
          )}
        </section>
        {wide && !managing && (
          <div className="relative min-h-0 min-w-0">
            <PanelResizer label="한눈에 보기 너비 조절" side="left" panel={panels.overview} />
            <aside aria-label="한눈에 보기" className="h-full overflow-y-auto scrollbar-thin">
              {selected ? (
                <>
                  {detail}
                  <button
                    type="button"
                    onClick={() => setSelectedId('')}
                    className="ui-button ui-button-secondary mt-3"
                  >
                    전체 현황 보기
                  </button>
                </>
              ) : (
                !busy && <ArchiveOverview docs={shownDocs} overview={overview} query={query} />
              )}
            </aside>
          </div>
        )}
      </main>
    </div>
  )
}

function ArchiveScreen({ owner }: { owner: string }) {
  const params = useSearchParams()
  // Held above the keyed browser so that a new search keeps the list and past searches.
  const library = useArchiveLibrary(owner, { demo: demoArchive })
  const panels = useArchivePanels()
  const topic = useMemo(() => Array.from(new Set(params.getAll('topic').filter(Boolean))), [params])
  const [answers] = useState(() => new Map<string, ArchiveAnswer>())
  const [searches] = useState(() => new Map<string, SearchResult & { at: number }>())
  return (
    <ArchiveBrowser
      key={params.get('q')?.trim() || ''}
      group={params.get('group')?.trim() || ''}
      period={parsePeriod(params.get('period'))}
      view={params.get('view') === 'tags' ? 'tags' : ''}
      q={params.get('q')?.trim() || ''}
      ask={params.get('ask') ? '1' : ''}
      topic={topic}
      relatedTo={params.get('relatedTo') || ''}
      library={library}
      panels={panels}
      searches={searches}
      answers={answers}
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
  return <ArchiveScreen key={user?.getUsername() ?? ''} owner={user?.getUsername() ?? 'local'} />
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
