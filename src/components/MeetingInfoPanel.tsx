'use client'

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ExportMode } from '@/components/ExportDialog'
import Icon from '@/components/ui/Icon'
import MeetingInfoDialog from '@/components/MeetingInfoDialog'
import MeetingDigestCard from '@/components/MeetingDigestCard'
import TagEditor from '@/components/TagEditor'
import { useArchiveLibrary } from '@/hooks/useArchiveLibrary'
import { archiveMeetingUrl, archiveView, topicLabels } from '@/lib/archive'
import { demoArchive } from '@/lib/demoArchive'
import type { MeetingTags } from '@/lib/meetingTags'
import { groupKey, knownGroups, meetingGroup, withGroup } from '@/lib/meetingTitle'
import type { Meeting } from '@/types/meeting'

export type InfoJump = { meetingId: string; section: 'schedule' | 'related' }

interface Props {
  mobile: boolean
  onExport: (mode: Exclude<ExportMode, 'all'>) => void
  /** 요약 뒤 자동 저장의 진행 상태 */
  notionSave?: { status: string; message?: string; url?: string }
  owner: string
  meeting: Meeting
  meetings: Meeting[]
  jump: InfoJump | null
  summarizing: boolean
  children: ReactNode
  onGroup: (title: string, group: string) => Promise<void>
  onTags: (tags: MeetingTags) => Promise<void>
}

const archiveLink = 'meeting-info-control'
const empty = 'text-xs leading-relaxed text-muted'

export default function MeetingInfoPanel({
  mobile,
  owner,
  meeting,
  meetings,
  jump,
  onExport,
  notionSave,
  summarizing,
  children,
  onGroup,
  onTags,
}: Props) {
  const scheduleRef = useRef<HTMLDivElement>(null)
  const relatedRef = useRef<HTMLElement>(null)
  const [showPast, setShowPast] = useState(false)
  useEffect(() => {
    if (!jump || jump.meetingId !== meeting.id) return
    const target = (jump.section === 'schedule' ? scheduleRef : relatedRef).current
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'nearest' })
  }, [jump, meeting.id])

  const library = useArchiveLibrary(owner, { demo: demoArchive, keepPage: true })
  const wasSummarizing = useRef(summarizing)
  const { resync } = library
  useEffect(() => {
    if (wasSummarizing.current && !summarizing) void resync()
    wasSummarizing.current = summarizing
  }, [summarizing, resync])

  const docs = useMemo(
    () => Object.values(library.entries).flatMap((e) => e.doc ?? []),
    [library.entries]
  )
  const { group } = meetingGroup(meeting)
  const groups = useMemo(() => knownGroups(meetings), [meetings])
  const past = useMemo(() => {
    if (!group) return []
    const key = groupKey(group)
    return docs
      .filter(
        (doc) =>
          doc.meetingId !== meeting.id &&
          Date.parse(doc.createdAt) < Date.parse(meeting.startedAt) &&
          groupKey(meetingGroup(doc).group) === key
      )
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  }, [docs, meeting.id, meeting.startedAt, group])
  const saved = library.entries[meeting.id]?.doc
  const tags = meeting.tags ?? saved?.tags
  const topics = tags?.topics ?? (saved ? topicLabels([saved]) : [])
  const knownTopics = useMemo(() => topicLabels(docs), [docs])
  const related = useMemo(
    () => (saved ? archiveView(docs, { relatedTo: meeting.id }).items : []),
    [docs, meeting.id, saved]
  )
  const loading = library.syncing && !library.loaded

  const latest = past[0]
  const lastDecision = latest?.digest?.decisions[0] || latest?.overview
  const meetingUrl = (id: string) => archiveMeetingUrl(id) + (mobile ? '&tab=info' : '')
  return (
    <div className="flex min-h-0 flex-1 flex-col text-ink">
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto overscroll-contain bg-canvas px-3 pb-24 pt-3">
        <div className="mx-auto max-w-2xl space-y-2.5">
          <div ref={scheduleRef} tabIndex={-1} className="meeting-info-sheet">
            {children}
          </div>
          <section aria-label="그룹과 태그" className="meeting-info-sheet">
            <div className="meeting-info-heading">
              <h2 className="meeting-info-title">
                <Icon name="tag" className="h-4 w-4 text-muted" /> 그룹과 태그
              </h2>
              <TagEditor
                modal
                group={group}
                suggestFor={saved && !demoArchive ? meeting.id : undefined}
                knownGroups={groups}
                topics={topics}
                tags={tags}
                knownTopics={knownTopics}
                manageInNewTab
                onGroup={(name) =>
                  void onGroup(withGroup(meeting.title, name, meeting.startedAt), name).then(
                    library.resync
                  )
                }
                onTags={(next) => void onTags(next).then(library.resync)}
              >
                <Icon name="notes" className="h-3.5 w-3.5" /> 편집
              </TagEditor>
            </div>
            {group || topics.length ? (
              <ul className="flex flex-wrap gap-1.5 text-xs">
                {group && (
                  <li
                    className="max-w-full truncate rounded-md bg-accent-500/10 px-2 py-1 font-medium text-accent-700 dark:text-accent-300"
                    title={'그룹 · ' + group}
                  >
                    {group}
                  </li>
                )}
                {topics.slice(0, 3).map((topic) => (
                  <li key={topic} className="max-w-full truncate rounded-md bg-subtle px-2 py-1">
                    {topic}
                  </li>
                ))}
                {topics.length > 3 && <li className="py-1 text-muted">외 {topics.length - 3}개</li>}
              </ul>
            ) : (
              <p className={empty}>지정된 그룹과 태그가 없어요.</p>
            )}
          </section>
          <section aria-label="지난 회의" className="meeting-info-sheet">
            <div className="meeting-info-heading">
              <h2 className="meeting-info-title">
                <Icon name="clock" className="h-4 w-4 text-muted" /> 지난 회의
              </h2>
              {latest && (
                <button
                  type="button"
                  className="meeting-info-control"
                  aria-haspopup="dialog"
                  onClick={() => setShowPast(true)}
                >
                  자세히 <Icon name="chevronRight" className="h-3 w-3" />
                </button>
              )}
            </div>
            {latest ? (
              <>
                <a
                  href={meetingUrl(latest.meetingId)}
                  target="_blank"
                  rel="noopener"
                  className="block truncate text-sm font-medium hover:underline"
                >
                  {latest.title}
                </a>
                {lastDecision && <p className={'mt-1 line-clamp-2 ' + empty}>{lastDecision}</p>}
              </>
            ) : (
              !library.error && (
                <p className={empty}>
                  {!group
                    ? '그룹을 선택하면 지난 회의를 볼 수 있어요.'
                    : loading
                      ? '지난 회의를 불러오는 중…'
                      : '같은 그룹의 지난 회의가 없어요.'}
                </p>
              )
            )}
          </section>
          {showPast && (
            <MeetingInfoDialog title="지난 회의" onClose={() => setShowPast(false)}>
              {past.slice(0, 3).map((doc, index) => (
                <MeetingDigestCard key={doc.meetingId} doc={doc} defaultOpen={index === 0} newTab />
              ))}
              {past.length > 3 && (
                <a
                  href={'/archive/?group=' + encodeURIComponent(group)}
                  target="_blank"
                  rel="noopener"
                  className={archiveLink}
                >
                  같은 그룹 전체 보기 <Icon name="arrowUpRight" className="h-3 w-3" />
                </a>
              )}
            </MeetingInfoDialog>
          )}
          <section
            ref={relatedRef}
            tabIndex={-1}
            aria-label="관련 회의"
            className="meeting-info-sheet"
          >
            <div className="meeting-info-heading">
              <h2 className="meeting-info-title">
                <Icon name="link" className="h-4 w-4 text-muted" /> 관련 회의
              </h2>
              {!!related.length && (
                <a
                  aria-label="보관함에서 전체 보기"
                  href={'/archive/?relatedTo=' + encodeURIComponent(meeting.id)}
                  target="_blank"
                  rel="noopener"
                  className={archiveLink}
                >
                  전체 보기 <Icon name="arrowUpRight" className="h-3 w-3" />
                </a>
              )}
            </div>
            {related.length ? (
              <ul className="space-y-2">
                {related.slice(0, 3).map((item) => (
                  <li key={item.meetingId}>
                    <a
                      aria-label={item.title}
                      href={meetingUrl(item.meetingId)}
                      target="_blank"
                      rel="noopener"
                      className="group flex min-h-10 items-center justify-between gap-2 rounded-md hover:bg-subtle"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium group-hover:underline">
                          {item.title}
                        </p>
                        <p className={'truncate ' + empty}>
                          {item.matchedTopics.length
                            ? '함께 다룬 주제 · ' +
                              item.topics
                                .filter((t) => item.matchedTopics.includes(t.key))
                                .map((t) => t.label)
                                .join(', ')
                            : '내용이 비슷한 회의'}
                        </p>
                      </div>
                      <Icon name="arrowUpRight" className="h-3.5 w-3.5 text-muted" />
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              !library.error && (
                <p className={empty}>
                  {loading
                    ? '관련 회의를 불러오는 중…'
                    : library.entries[meeting.id]?.topicsPending
                      ? '회의 주제를 정리하는 중이에요.'
                      : !saved
                        ? '회의 주제가 저장되면 관련 회의를 확인할 수 있어요.'
                        : '관련 회의를 찾지 못했어요.'}
                </p>
              )
            )}
          </section>
          {library.error && (
            <p role="alert" className="meeting-info-sheet text-xs">
              {library.error}{' '}
              <button type="button" onClick={library.sync} className={archiveLink}>
                다시 시도
              </button>
            </p>
          )}
          {notionSave && (
            <p
              role={notionSave.status === 'failed' ? 'alert' : 'status'}
              className={
                notionSave.status === 'failed'
                  ? 'text-xs leading-relaxed text-amber-700 dark:text-amber-300'
                  : empty
              }
            >
              {notionSave.status === 'started'
                ? '요약을 Notion에 자동 저장하는 중…'
                : (notionSave.message ??
                  (notionSave.status === 'done'
                    ? '요약을 Notion에 자동 저장했어요.'
                    : '요약을 Notion에 자동 저장하지 못했어요.'))}{' '}
              {notionSave.url && (
                <a
                  className="text-primary underline"
                  href={notionSave.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  Notion에서 열기
                </a>
              )}
            </p>
          )}
          <div role="group" aria-label="회의록 저장 및 내보내기" className="flex gap-2 pt-1">
            {process.env.NEXT_PUBLIC_API_ENDPOINT && (
              <button
                type="button"
                aria-label="Notion에 저장"
                aria-haspopup="dialog"
                className="meeting-export-action"
                onClick={() => onExport('notion')}
              >
                <span className="meeting-action-icon bg-primary text-primary-foreground">
                  <Icon name="upload" />
                </span>
                <span className="meeting-action-label">Notion에 저장</span>
                <span className="meeting-action-hint">저장 위치·방식 선택</span>
                <Icon name="chevronRight" className="meeting-action-arrow" />
              </button>
            )}
            <button
              type="button"
              aria-label="회의록 내보내기"
              aria-haspopup="dialog"
              className="meeting-export-action"
              onClick={() => onExport('markdown')}
            >
              <span className="meeting-action-icon bg-panel text-ink">
                <Icon name="download" />
              </span>
              <span className="meeting-action-label">회의록 내보내기</span>
              <span className="meeting-action-hint">Markdown 파일 (.md)</span>
              <Icon name="chevronRight" className="meeting-action-arrow" />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
