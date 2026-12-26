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

const LEADING_TOPICS = 18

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
  const [expanded, setExpanded] = useState(false)
  const [search, setSearch] = useState('')
  const { groups, topics } = facets
  const { q, relatedTo, group = '', topic, period = '' } = query
  const chosen = topicKeys(topic)
  const href = (change: ArchiveFilter) =>
    archiveUrl({ q, topic, relatedTo, group, period, ...change })

  const leading = topics.slice(0, LEADING_TOPICS)
  leading.push(...topics.filter((t) => chosen.includes(t.key) && !leading.includes(t)))
  const hidden = topics.length - leading.length
  const shown: ArchiveFacet[] = expanded
    ? topics.filter((t) => t.label.toLowerCase().includes(search.trim().toLowerCase()))
    : leading

  return (
    <div className="ui-surface min-w-0 space-y-3 p-2 pt-3 scrollbar-thin xl:p-3 xl:pt-4 sm:space-y-5 sm:h-full sm:overflow-y-auto">
      <nav aria-label="기간별 회의">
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
        <nav aria-label="그룹별 회의">
          <h2 className={heading}>그룹</h2>
          <div className={list}>
            <Option
              label="전체"
              count={facets.groupTotal}
              active={!group}
              href={href({ group: '' })}
            />
            {groups.map((g) => {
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
        </nav>
      )}
      <nav aria-label="태그별 회의">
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
        {expanded && (
          <input
            type="search"
            aria-label="태그로 찾기"
            placeholder="태그로 찾기"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="ui-input mb-2 py-1.5 text-[0.8125rem]"
          />
        )}
        <div
          className={`flex gap-1.5 scrollbar-thin max-sm:pb-1 sm:flex-wrap sm:px-1 sm:pb-1 ${expanded ? 'flex-wrap max-sm:max-h-60 max-sm:overflow-y-auto' : 'max-sm:overflow-x-auto'}`}
        >
          {shown.map((t) => (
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
          {hidden > 0 && (
            <button
              type="button"
              className="py-2 hover:text-ink hover:underline"
              aria-expanded={expanded}
              onClick={() => {
                setExpanded(!expanded)
                setSearch('')
              }}
            >
              {expanded ? '태그 접기' : `태그 ${hidden}개 더 보기`}
            </button>
          )}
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
