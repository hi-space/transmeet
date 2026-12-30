import { archiveMeetingUrl, topicLabels, type ArchiveDocument } from '@/lib/archive'
import { groupedTitle, meetingGroup } from '@/lib/meetingTitle'

const day = new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: 'numeric', day: 'numeric' })

/** 지난 회의 한 건에서 이야기한 주제와 정한 내용 */
export default function MeetingDigestCard({
  doc,
  defaultOpen = false,
  actions,
  newTab = false,
  showGroup = false,
}: {
  doc: ArchiveDocument
  defaultOpen?: boolean
  actions?: React.ReactNode
  /** 녹음 중인 화면을 떠나지 않게 한다 */
  newTab?: boolean
  /** 여러 그룹이 섞인 목록에서 그룹 이름도 보인다 */
  showGroup?: boolean
}) {
  const { rest } = meetingGroup(doc)
  const ms = Date.parse(doc.createdAt)
  const { digest } = doc
  // 팝오버는 화면이 넓어도 폭이 좁아 나란히 두지 않는다
  const sideBySide = !newTab && !!digest?.topics.length && !!digest.decisions.length
  const topics = actions ? topicLabels([doc]) : []
  return (
    <details open={defaultOpen} className="group border-b border-subtle py-2.5 last:border-b-0">
      <summary className="cursor-pointer rounded-sm text-sm leading-snug text-ink">
        <span className="font-semibold">{showGroup ? groupedTitle(doc) : rest || doc.title}</span>
        <span className="ml-2 whitespace-nowrap text-xs text-muted">
          {Number.isFinite(ms) ? day.format(ms) : '날짜 없음'}
        </span>
      </summary>
      <div className="mt-1.5 space-y-1.5 pl-4 text-sm leading-normal text-ink">
        {(!!digest?.topics.length || !!digest?.decisions.length) && (
          <div className={`grid gap-x-8 gap-y-2 ${sideBySide ? 'lg:grid-cols-2' : ''}`}>
            {!!digest?.topics.length && (
              <section>
                <h4 className="mb-1 text-xs font-semibold text-muted">주요 주제</h4>
                <ul className="space-y-1">
                  {digest.topics.map(({ name, point }) => (
                    <li key={name} className="break-words">
                      <strong className="font-semibold">{name}</strong>
                      {point && (
                        <span className={`block text-muted ${newTab ? '' : 'sm:ml-2 sm:inline'}`}>
                          {point}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {!!digest?.decisions.length && (
              <section>
                <h4 className="mb-1 text-xs font-semibold text-muted">결정</h4>
                <ul className="list-disc space-y-0.5 pl-4 marker:text-accent-500">
                  {digest.decisions.map((decision) => (
                    <li key={decision} className="break-words">
                      {decision}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
        {!digest && (
          <p className="break-words text-muted">{doc.overview || '아직 요약이 없는 회의입니다.'}</p>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <a
            href={archiveMeetingUrl(doc.meetingId)}
            {...(newTab && { target: '_blank', rel: 'noopener' })}
            className="text-xs font-medium text-accent-700 hover:underline dark:text-accent-300"
          >
            회의 요약 열기
          </a>
          {topics.length > 0 && (
            <p className="min-w-0 break-words text-xs text-muted">태그 · {topics.join(', ')}</p>
          )}
          {actions && <div className="ml-auto">{actions}</div>}
        </div>
      </div>
    </details>
  )
}
