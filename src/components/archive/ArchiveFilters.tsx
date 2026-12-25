import { useState } from 'react'
import Link from 'next/link'
import {
  archiveUrl,
  type archiveFacets,
  type ArchiveFacet,
  type ArchiveFilter,
} from '@/lib/archive'
import { groupKey } from '@/lib/meetingTitle'

const LEADING_TOPICS = 10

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
      className={`flex shrink-0 items-baseline justify-between gap-2 rounded-md px-2.5 py-1.5 text-[0.8125rem] leading-snug max-sm:border max-sm:border-subtle ${active ? 'bg-accent-100 font-semibold text-accent-900 dark:bg-accent-900 dark:text-accent-100' : `text-muted hover:bg-[rgb(var(--surface-hover))] hover:text-ink ${count ? '' : 'opacity-50'}`}`}
    >
      <span className="min-w-0 break-keep [overflow-wrap:anywhere]">{label}</span>
      <span className="shrink-0 text-xs tabular-nums">{count}</span>
    </Link>
  )
}

const heading = 'px-2.5 pb-1 text-xs font-semibold text-muted'
const list = 'flex gap-1.5 overflow-x-auto scrollbar-thin max-sm:pb-1 sm:flex-col sm:gap-0'

/** 그룹과 태그를 따로 고른다. 한쪽을 골라도 다른 쪽 선택은 남는다. */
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
  const { q, relatedTo, group = '', topic = '' } = query
  const href = (change: ArchiveFilter) => archiveUrl({ q, topic, relatedTo, group, ...change })

  const leading = topics.slice(0, LEADING_TOPICS)
  const active = topics.find((t) => t.key === topic)
  if (active && !leading.includes(active)) leading.push(active)
  const hidden = topics.length - leading.length
  const shown: ArchiveFacet[] = expanded
    ? topics.filter((t) => t.label.toLowerCase().includes(search.trim().toLowerCase()))
    : leading

  return (
    <div className="ui-surface min-w-0 space-y-3 p-2 pt-3 scrollbar-thin sm:space-y-5 sm:overflow-y-auto">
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
        <h2 className={heading}>태그</h2>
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
        <div className={`${list} ${expanded ? 'max-sm:max-h-60 max-sm:flex-wrap' : ''}`}>
          <Option
            label="전체"
            count={facets.topicTotal}
            active={!topic}
            href={href({ topic: '' })}
          />
          {shown.map((t) => (
            <Option
              key={t.key}
              label={t.label}
              count={t.count}
              active={topic === t.key}
              href={href({ topic: topic === t.key ? '' : t.key })}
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
