import Link from 'next/link'
import {
  archiveMeetingUrl,
  archiveUrl,
  recentDecisions,
  type archiveOverview,
  type ArchiveDocument,
  type ArchiveFilter,
  type ArchiveResult,
} from '@/lib/archive'
import { archiveDay } from '@/lib/archiveDates'
import { splitTitle } from '@/lib/meetingTitle'

const heading = 'mb-2.5 text-[0.9375rem] font-bold text-ink'
const empty = 'text-[0.8125rem] text-muted'

function MeetingLine({
  href,
  text,
  detail,
  children,
}: {
  href: string
  text: string
  detail: string
  children?: React.ReactNode
}) {
  return (
    <li className="border-t border-subtle py-2.5 first:border-t-0 first:pt-0">
      <a href={href} className="group block rounded-sm">
        <span className="block break-words text-sm font-semibold leading-snug text-ink group-hover:underline">
          {text}
        </span>
        <span className="mt-0.5 block break-words text-xs text-muted">{detail}</span>
        {children}
      </a>
    </li>
  )
}

function Decisions({ docs }: { docs: ArchiveDocument[] }) {
  return (
    <ul>
      {recentDecisions(docs).map(({ text, doc }) => (
        <MeetingLine
          key={doc.meetingId + text}
          href={archiveMeetingUrl(doc.meetingId)}
          text={text}
          detail={[splitTitle(doc.title).group, archiveDay(doc.createdAt)]
            .filter(Boolean)
            .join(' · ')}
        />
      ))}
    </ul>
  )
}

/** 고른 회의를 기준으로 한 비슷한 회의와 같은 그룹의 결정 */
export function SelectedMeeting({
  doc,
  related,
  byId,
  sameGroup,
}: {
  doc: ArchiveDocument
  related: ArchiveResult[]
  byId: Map<string, ArchiveDocument>
  /** 같은 그룹의 다른 회의 */
  sameGroup: ArchiveDocument[]
}) {
  const { group, rest } = splitTitle(doc.title)
  return (
    <div className="space-y-6">
      <section aria-label="비슷한 회의">
        <h2 className={heading}>비슷한 회의</h2>
        <p className={`-mt-1.5 mb-3 break-words ${empty}`}>‘{rest || doc.title}’ 기준</p>
        {related.length ? (
          <ul>
            {related.slice(0, 5).map((row) => {
              const decision = byId.get(row.meetingId)?.digest?.decisions[0]
              const shared = row.topics.filter((t) => row.matchedTopics.includes(t.key))
              return (
                <MeetingLine
                  key={row.meetingId}
                  href={archiveMeetingUrl(row.meetingId)}
                  text={row.title}
                  detail={`${archiveDay(row.createdAt)} · 같은 태그 ${shared.map((t) => t.label).join(', ')}`}
                >
                  {decision && (
                    <span className="mt-1 line-clamp-2 break-words text-[0.8125rem] text-ink">
                      결정: {decision}
                    </span>
                  )}
                </MeetingLine>
              )
            })}
          </ul>
        ) : (
          <p className={empty}>함께 다룬 태그가 있는 회의가 없습니다.</p>
        )}
        {related.length > 5 && (
          <Link
            prefetch={false}
            href={archiveUrl({ relatedTo: doc.meetingId })}
            className="text-[0.8125rem] font-medium text-accent-700 hover:underline dark:text-accent-300"
          >
            {related.length}건 모두 보기
          </Link>
        )}
      </section>
      {group && (
        <section aria-label="같은 그룹의 결정">
          <h2 className={heading}>{group}의 다른 결정</h2>
          {sameGroup.some((d) => d.digest?.decisions.length) ? (
            <Decisions docs={sameGroup} />
          ) : (
            <p className={empty}>다른 회의에서 기록된 결정이 없습니다.</p>
          )}
        </section>
      )}
    </div>
  )
}

export default function ArchiveOverview({
  docs,
  overview,
  query,
}: {
  docs: ArchiveDocument[]
  overview: ReturnType<typeof archiveOverview>
  query: ArchiveFilter
}) {
  const { decisions, topics, months } = overview
  const mostTopics = Math.max(1, ...topics.map((t) => t.count))
  const mostMeetings = Math.max(1, ...months.map((m) => m.count))
  return (
    <div className="grid gap-6 sm:max-xl:grid-cols-2">
      <section aria-label="최근 결정">
        <h2 className={heading}>최근 결정</h2>
        {decisions.length ? (
          <Decisions docs={docs} />
        ) : (
          <p className={empty}>기록된 결정이 없습니다.</p>
        )}
      </section>
      <div className="space-y-6">
        {topics.length > 0 && (
          <section aria-label="자주 다룬 태그">
            <h2 className={heading}>자주 다룬 태그</h2>
            <ul>
              {topics.map((t) => (
                <li key={t.key}>
                  <Link
                    prefetch={false}
                    href={archiveUrl({ ...query, topic: t.key })}
                    title={`${t.label} ${t.count}건`}
                    className="group grid grid-cols-[7rem_minmax(0,1fr)_1.75rem] items-center gap-2 py-1 text-[0.8125rem] text-ink"
                  >
                    <span className="truncate group-hover:underline">{t.label}</span>
                    <span
                      aria-hidden="true"
                      className="h-2.5 rounded-r bg-accent-500 group-hover:bg-accent-600"
                      style={{ width: `${(t.count / mostTopics) * 100}%` }}
                    />
                    <span className="text-right tabular-nums">{t.count}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section aria-label="월별 회의">
          <h2 className={heading}>월별 회의</h2>
          <ol className="grid grid-cols-6 items-end gap-2 text-center text-xs text-muted">
            {months.map((m) => (
              <li key={m.label} title={`${m.label} 회의 ${m.count}건`}>
                <span className="font-semibold tabular-nums text-ink">{m.count}</span>
                <span
                  aria-hidden="true"
                  className="mx-auto mb-1 mt-0.5 block w-6 rounded-t bg-accent-500"
                  style={{ height: `${(m.count / mostMeetings) * 4.5}rem` }}
                />
                {m.label}
              </li>
            ))}
          </ol>
        </section>
      </div>
    </div>
  )
}
