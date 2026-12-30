import { useState } from 'react'
import Link from 'next/link'
import {
  ARCHIVE_PERIODS,
  archiveUrl,
  type archiveFacets,
  type ArchiveFacet,
  type ArchiveFilter,
  periodLabel,
  toggleTopic,
  topicKeys,
} from '@/lib/archive'
import { groupKey } from '@/lib/meetingTitle'

const LEADING_GROUPS = 6
const LEADING_TOPICS = 18
// 한두 개만 숨기려고 더 보기를 두지는 않는다.
const SPARE = 2

/** 앞쪽 몇 개와 고른 것만 보이다가, 펼치면 전부 보이고 이름으로 찾는다. */
function useShortList(items: ArchiveFacet[], limit: number, chosen: (f: ArchiveFacet) => boolean) {
  const [expanded, setExpanded] = useState(false)
  const [search, setSearch] = useState('')
  const short = items.length > limit + SPARE
  const leading = short ? items.filter((item, i) => i < limit || chosen(item)) : items
  const word = search.trim().toLowerCase()
  return {
    expanded: short && expanded,
    search,
    setSearch,
    hidden: items.length - leading.length,
    shown: short && expanded ? items.filter((f) => f.label.toLowerCase().includes(word)) : leading,
    toggle() {
      setExpanded(!expanded)
      setSearch('')
    },
  }
}

type ShortList = ReturnType<typeof useShortList>

function ListSearch({ name, list }: { name: string; list: ShortList }) {
  if (!list.expanded) return null
  return (
    <>
      <input
        type="search"
        aria-label={`${name} 찾기`}
        placeholder={`${name} 찾기`}
        value={list.search}
        onChange={(e) => list.setSearch(e.target.value)}
        className="ui-input mb-2 py-1.5 text-[0.8125rem]"
      />
      {!list.shown.length && (
        <p className="px-2.5 py-1 text-[0.8125rem] text-muted">일치하는 이름이 없습니다.</p>
      )}
    </>
  )
}

function MoreButton({ name, list }: { name: string; list: ShortList }) {
  if (!list.expanded && !list.hidden) return null
  return (
    <button
      type="button"
      className="py-2 text-xs text-muted hover:text-ink hover:underline"
      aria-expanded={list.expanded}
      onClick={list.toggle}
    >
      {list.expanded ? `${name} 접기` : `${name} ${list.hidden}개 더 보기`}
    </button>
  )
}

function Option({
  label,
  count,
  active,
  href,
}: {
  label: string
  count: number
  active: boolean
  href: string
}) {
  return (
    <Link
      href={href}
      prefetch={false}
      aria-current={active ? 'true' : undefined}
      className={`flex shrink-0 items-baseline justify-between gap-2 rounded-md px-2.5 py-1.5 text-sm leading-snug max-sm:border max-sm:border-subtle ${active ? 'bg-accent-100 font-semibold text-accent-900 dark:bg-accent-900 dark:text-accent-100' : `text-muted hover:bg-[rgb(var(--surface-hover))] hover:text-ink ${count ? '' : 'opacity-50'}`}`}
    >
      <span className="min-w-0 break-keep [overflow-wrap:anywhere]">{label}</span>
      <span className="shrink-0 text-xs tabular-nums">{count}</span>
    </Link>
  )
}

/** 여러 개를 고를 수 있는 태그. 하나라도 다룬 회의가 나온다. */
function TagChip({ label, count, active, href }: Parameters<typeof Option>[0]) {
  return (
    <Link
      href={href}
      prefetch={false}
      aria-current={active ? 'true' : undefined}
      className={`inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[0.8125rem] leading-snug ${active ? 'border-accent-600 bg-accent-100 font-semibold text-accent-900 dark:border-accent-400 dark:bg-accent-900 dark:text-accent-100' : `border-subtle text-ink hover:border-accent-300 hover:bg-[rgb(var(--surface-hover))] dark:hover:border-accent-600 ${count ? '' : 'opacity-50'}`}`}
    >
      <span className="min-w-0 truncate" title={label}>
        {label}
      </span>
      <span className="text-xs tabular-nums opacity-70">{count}</span>
    </Link>
  )
}

const card = 'ui-surface p-2 pt-3 xl:p-3 xl:pt-3.5'
const heading = 'px-2.5 pb-1.5 text-[0.8125rem] font-semibold text-ink'
const list = 'flex gap-1.5 overflow-x-auto scrollbar-thin max-sm:pb-1 sm:flex-col sm:gap-0'

/** 기간, 그룹, 태그를 따로 고른다. 하나를 골라도 나머지 선택은 남는다. */
export default function ArchiveFilters({
  facets,
  query,
  canManage,
}: {
  facets: ReturnType<typeof archiveFacets>
  query: ArchiveFilter
  canManage: boolean
}) {
  const { groups, topics } = facets
  const { q, relatedTo, group = '', topic, period = '', ask } = query
  const chosen = topicKeys(topic)
  const href = (change: ArchiveFilter) =>
    archiveUrl({ q, ask, topic, relatedTo, group, period, ...change })

  const groupList = useShortList(groups, LEADING_GROUPS, (g) => groupKey(group) === g.key)
  const tagList = useShortList(topics, LEADING_TOPICS, (t) => chosen.includes(t.key))

  return (
    <div className="min-w-0 space-y-2 scrollbar-thin sm:h-full sm:space-y-3 sm:overflow-y-auto">
      <nav aria-label="기간별 회의" className={card}>
        <h2 className={heading}>기간</h2>
        <div className="flex gap-0.5 rounded-lg bg-subtle p-0.5">
          {[{ key: '', label: '전체' }, ...ARCHIVE_PERIODS].map(({ key, label }) => (
            <Link
              key={key}
              prefetch={false}
              href={href({ period: key })}
              aria-label={key ? periodLabel(key) : '전체 기간'}
              aria-current={period === key ? 'true' : undefined}
              className={`flex-1 whitespace-nowrap rounded-md px-1 py-1.5 text-center text-[0.8125rem] ${period === key ? 'bg-accent-100 font-semibold text-accent-900 dark:bg-accent-900 dark:text-accent-100' : 'text-muted hover:text-ink'}`}
            >
              {label}
            </Link>
          ))}
        </div>
      </nav>
      {groups.length > 0 && (
        <nav aria-label="그룹별 회의" className={card}>
          <h2 className={heading}>그룹</h2>
          <ListSearch name="그룹" list={groupList} />
          <div className={`${list} ${groupList.expanded ? 'sm:max-h-72 sm:overflow-y-auto' : ''}`}>
            {!groupList.search && (
              <Option
                label="전체"
                count={facets.groupTotal}
                active={!group}
                href={href({ group: '' })}
              />
            )}
            {groupList.shown.map((g) => {
              const on = groupKey(group) === g.key
              return (
                <Option
                  key={g.key}
                  label={g.label}
                  count={g.count}
                  active={on}
                  href={href({ group: on ? '' : g.label })}
                />
              )
            })}
          </div>
          <div className="px-2.5">
            <MoreButton name="그룹" list={groupList} />
          </div>
        </nav>
      )}
      <nav aria-label="태그별 회의" className={card}>
        <div className="flex items-baseline justify-between gap-3">
          <h2 className={heading}>태그</h2>
          {chosen.length > 0 && (
            <Link
              href={href({ topic: '' })}
              prefetch={false}
              className="px-2.5 text-xs text-muted hover:text-ink hover:underline"
            >
              {chosen.length}개 선택 해제
            </Link>
          )}
        </div>
        <ListSearch name="태그" list={tagList} />
        <div
          className={`flex gap-1.5 scrollbar-thin max-sm:pb-1 sm:flex-wrap sm:px-1 sm:pb-1 ${tagList.expanded ? 'flex-wrap max-sm:max-h-60 max-sm:overflow-y-auto' : 'max-sm:overflow-x-auto'}`}
        >
          {tagList.shown.map((t) => (
            <TagChip
              key={t.key}
              label={t.label}
              count={t.count}
              active={chosen.includes(t.key)}
              href={href({ topic: toggleTopic(topic, t.key) })}
            />
          ))}
        </div>
        <div className="flex items-center justify-between gap-3 px-2.5 text-xs text-muted">
          <MoreButton name="태그" list={tagList} />
          {canManage && (
            <Link
              href={archiveUrl({ view: 'tags' })}
              prefetch={false}
              aria-current={query.view === 'tags' ? 'page' : undefined}
              className="py-2 underline hover:text-ink"
            >
              태그 관리
            </Link>
          )}
        </div>
      </nav>
    </div>
  )
}
