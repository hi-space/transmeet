import Link from 'next/link'
import {
  archiveMeetingUrl,
  archiveUrl,
  matchedParts,
  queryTerms,
  type ArchiveDocument,
  toggleTopic,
  topicKeys,
  type ArchiveFilter,
  type ArchiveResult,
} from '@/lib/archive'
import { archiveDay, archiveTime } from '@/lib/archiveDates'
import { groupKey, splitTitle } from '@/lib/meetingTitle'
import Icon from '@/components/ui/Icon'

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

const label = 'mb-1.5 text-[0.8125rem] font-bold'
const accent = 'text-accent-700 dark:text-accent-300'

/** 회의 한 건. 제목은 회의를 열고, 카드의 빈 곳은 이 회의를 기준으로 고른다. */
export default function ArchiveMeetingCard({
  item,
  doc,
  query,
  related,
  selected,
  onSelect,
  editor,
  children,
}: {
  item: ArchiveResult
  doc?: ArchiveDocument
  query: ArchiveFilter
  related?: number
  selected: boolean
  onSelect: () => void
  editor?: React.ReactNode
  /** 좁은 화면에서 카드 안에 펼치는 비슷한 회의 */
  children?: React.ReactNode
}) {
  const { group, rest } = splitTitle(item.title)
  const chosen = topicKeys(query.topic)
  const matched = item.topics.filter((t) => item.matchedTopics.includes(t.key))
  const tags = item.topics.filter((t) => groupKey(t.label) !== groupKey(group))
  const terms = [
    ...queryTerms(query.q || ''),
    ...matched.flatMap((t) => [t.label, ...(t.aliases ?? [])]),
  ]
  const topics = doc?.digest?.topics ?? []
  const decisions = doc?.digest?.decisions ?? []
  const evidence = query.q || query.relatedTo ? item.evidence : []
  return (
    <article
      aria-label={item.title}
      data-selected={selected || undefined}
      onClick={(e) => {
        // 링크나 편집 창을 누르거나 글을 끌어 고를 때는 카드를 고르지 않는다
        if ((e.target as Element).closest('a, button, input, label, [role="dialog"]')) return
        if (window.getSelection()?.toString()) return
        onSelect()
      }}
      className={`ui-surface cursor-pointer break-keep [overflow-wrap:anywhere] px-4 py-4 transition-colors sm:px-5 ${selected ? '!border-accent-600 ring-1 ring-accent-600 dark:!border-accent-400 dark:ring-accent-400' : 'hover:!border-accent-300 dark:hover:!border-accent-600'}`}
    >
      <div className="flex items-baseline justify-between gap-4 text-[0.8125rem]">
        {group ? (
          <Link
            prefetch={false}
            href={archiveUrl({ ...query, group })}
            className={`min-w-0 font-semibold hover:underline ${accent}`}
          >
            {group}
          </Link>
        ) : (
          <span className="text-muted">그룹 없음</span>
        )}
        <time dateTime={item.createdAt} className="shrink-0 tabular-nums text-muted">
          {archiveDay(item.createdAt) || '날짜 없음'}
        </time>
      </div>
      <h3 className="mt-0.5 text-[1.0625rem] font-bold leading-snug text-ink">
        <a href={archiveMeetingUrl(item.meetingId)} className="hover:underline">
          {rest || item.title}
        </a>
      </h3>
      {query.relatedTo && (
        <p className={`mt-1 text-[0.8125rem] font-medium ${accent}`}>
          {matched.length
            ? `함께 다룬 주제 · ${matched.map((t) => t.label).join(', ')}`
            : '내용이 비슷한 회의'}
        </p>
      )}
      {item.semanticSimilarity !== undefined && (
        <p className={`mt-1 text-[0.8125rem] font-medium ${accent}`}>질문과 의미가 가까운 발언</p>
      )}
      {evidence.length > 0 && (
        <ul className="mt-3 space-y-1.5 rounded-lg bg-subtle px-3.5 py-2.5">
          {evidence.map((e) => (
            <li key={e.messageId}>
              <a
                href={archiveMeetingUrl(item.meetingId, e.messageId)}
                className="group block rounded-sm text-sm leading-normal text-ink"
                aria-label={`근거 발언 열기 · ${e.quote}`}
              >
                <span className="mr-2 text-xs tabular-nums text-muted">
                  {archiveTime(e.timestamp)}
                </span>
                <span className="group-hover:underline">
                  <Quote text={e.quote} terms={terms} />
                </span>
                {/* Korean speech is stored with itself as its Korean translation. */}
                {e.translation && e.translation.trim() !== e.quote.trim() && (
                  <span className="mt-0.5 block text-xs text-muted">
                    <Quote text={e.translation} terms={terms} />
                  </span>
                )}
              </a>
            </li>
          ))}
        </ul>
      )}
      {topics.length > 0 || decisions.length > 0 ? (
        <div
          className={`mt-3 grid gap-x-6 gap-y-3 text-[0.9375rem] leading-normal text-ink ${topics.length && decisions.length ? '[@container(min-width:36rem)]:grid-cols-2' : ''}`}
        >
          {topics.length > 0 && (
            <section>
              <h4 className={label}>주요 주제</h4>
              <ul className="space-y-2">
                {topics.map(({ name, point }) => (
                  <li key={name}>
                    <strong className="block font-semibold">{name}</strong>
                    {point && <span className="opacity-80">{point}</span>}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {decisions.length > 0 && (
            <section className="self-start rounded-[0.625rem] bg-accent-50 px-3.5 py-3 dark:bg-accent-500/10">
              <h4 className={`${label} ${accent}`}>결정</h4>
              <ul className="space-y-1.5">
                {decisions.map((decision) => (
                  <li key={decision} className="flex gap-2 font-medium">
                    <Icon name="check" className={`mt-1 h-4 w-4 shrink-0 ${accent}`} />
                    <span className="min-w-0">{decision}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      ) : (
        <p className="mt-2 line-clamp-3 text-[0.9375rem] leading-normal text-muted">
          {item.overview || '아직 요약이 없는 회의입니다.'}
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        {tags.map((t) => (
          <Link
            key={t.key}
            prefetch={false}
            aria-current={chosen.includes(t.key) ? 'true' : undefined}
            className={`rounded-md px-2 py-1 text-xs ${chosen.includes(t.key) ? 'bg-accent-100 font-semibold text-accent-900 dark:bg-accent-900 dark:text-accent-100' : 'bg-[rgb(var(--surface-hover))] text-ink hover:bg-accent-100 dark:hover:bg-accent-900'}`}
            href={archiveUrl({ ...query, topic: toggleTopic(query.topic, t.key) })}
          >
            {t.label}
          </Link>
        ))}
        <div className="ml-auto flex items-center gap-1">
          {editor}
          <button
            type="button"
            aria-pressed={selected}
            onClick={onSelect}
            className={`ui-button min-h-8 px-2 py-1 text-xs ${selected ? 'ui-button-tinted' : ''}`}
          >
            비슷한 회의{related === undefined ? '' : ` ${related}`}
          </button>
          <a
            href={archiveMeetingUrl(item.meetingId)}
            className={`ui-button min-h-8 px-2 py-1 text-xs !font-semibold !text-accent-700 dark:!text-accent-300`}
          >
            회의 열기
          </a>
        </div>
      </div>
      {children && <div className="mt-3 border-t border-subtle pt-4">{children}</div>}
    </article>
  )
}
