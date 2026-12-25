'use client'

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ExportMode } from '@/components/ExportDialog'
import Icon from '@/components/ui/Icon'
import Tabs, { type TabItem } from '@/components/ui/Tabs'
import MeetingDigestCard from '@/components/MeetingDigestCard'
import TagEditor from '@/components/TagEditor'
import { useArchiveLibrary } from '@/hooks/useArchiveLibrary'
import { archiveMeetingUrl, archiveView, topicLabels } from '@/lib/archive'
import { demoArchive } from '@/lib/demoArchive'
import type { MeetingTags } from '@/lib/meetingTags'
import { groupKey, knownGroups, splitTitle, withGroup } from '@/lib/meetingTitle'
import type { Meeting } from '@/types/meeting'

export type InfoJump = { meetingId: string; section: 'schedule' | 'related' }

type InfoSection = InfoJump['section'] | 'tags' | 'past'

const sections: TabItem<InfoSection>[] = [
  { value: 'schedule', label: '일정', icon: 'calendar' },
  { value: 'tags', label: '태그', icon: 'tag' },
  { value: 'past', label: '지난 회의', icon: 'clock' },
  { value: 'related', label: '관련 회의', icon: 'link' },
]

interface Props {
  onExport: (mode: Exclude<ExportMode, 'all'>) => void
  owner: string
  meeting: Meeting
  meetings: Meeting[]
  jump: InfoJump | null
  summarizing: boolean
  children: ReactNode
  onTitle: (title: string) => Promise<void>
  onTags: (tags: MeetingTags) => Promise<void>
}

const archiveLink = 'ui-button ui-button-secondary mt-3 min-h-10'
const empty = 'text-xs leading-relaxed text-muted'

export default function MeetingInfoPanel({
  owner,
  meeting,
  meetings,
  jump,
  onExport,
  summarizing,
  children,
  onTitle,
  onTags,
}: Props) {
  const panelId = useId()
  const [section, setSection] = useState<InfoSection>('schedule')
  const [archiveOpened, setArchiveOpened] = useState(false)
  const content = useRef<HTMLDivElement>(null)

  function selectSection(next: InfoSection) {
    setSection(next)
    if (next !== 'schedule') setArchiveOpened(true)
    if (content.current) content.current.scrollTop = 0
  }

  useEffect(() => {
    if (!jump || jump.meetingId !== meeting.id) return
    selectSection(jump.section)
    const frame = requestAnimationFrame(() => content.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [jump, meeting.id])

  const library = useArchiveLibrary(owner, {
    demo: demoArchive,
    keepPage: true,
    enabled: archiveOpened,
  })
  const wasSummarizing = useRef(summarizing)
  const { resync } = library
  useEffect(() => {
    if (archiveOpened && wasSummarizing.current && !summarizing) void resync()
    wasSummarizing.current = summarizing
  }, [archiveOpened, summarizing, resync])

  const docs = useMemo(
    () => Object.values(library.entries).flatMap((e) => e.doc ?? []),
    [library.entries]
  )
  const { group } = splitTitle(meeting.title)
  const groups = useMemo(() => knownGroups(meetings), [meetings])
  const past = useMemo(() => {
    if (!group) return []
    const key = groupKey(group)
    return docs
      .filter(
        (doc) =>
          doc.meetingId !== meeting.id &&
          Date.parse(doc.createdAt) < Date.parse(meeting.startedAt) &&
          groupKey(splitTitle(doc.title).group) === key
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

  return (
    <div className="flex min-h-0 flex-1 flex-col text-ink">
      <div className="shrink-0 border-b border-subtle bg-panel">
        <div
          role="group"
          aria-label="회의록 저장 및 내보내기"
          className="flex gap-2 px-3 pb-3 pt-4"
        >
          {process.env.NEXT_PUBLIC_API_ENDPOINT && (
            <button
              type="button"
              className="ui-button ui-button-primary min-h-11 min-w-0 flex-1"
              aria-haspopup="dialog"
              onClick={() => onExport('notion')}
            >
              <Icon name="upload" /> Notion에 저장
            </button>
          )}
          <button
            type="button"
            className="ui-button ui-button-secondary min-h-11 min-w-0 flex-1"
            aria-haspopup="dialog"
            onClick={() => onExport('markdown')}
          >
            <Icon name="download" /> 회의록 내보내기
          </button>
        </div>
        <Tabs
          label="회의 정보 항목"
          value={section}
          onChange={selectSection}
          panelId={panelId}
          items={sections}
          className="meeting-info-nav"
        />
      </div>
      <div
        ref={content}
        id={panelId}
        role="tabpanel"
        aria-label={sections.find((item) => item.value === section)?.label}
        tabIndex={-1}
        className="scrollbar-thin min-h-0 flex-1 overflow-y-auto overscroll-contain bg-canvas px-3 pb-24 pt-3 focus:outline-none"
      >
        <div className="meeting-info-sheet">
          <div hidden={section !== 'schedule'}>{children}</div>
          {section === 'tags' && (
            <section aria-label="그룹과 태그" className="space-y-4">
              <h2 className="meeting-info-title">그룹과 태그</h2>
              <dl className="space-y-3 text-xs">
                <div className="space-y-1">
                  <dt className="font-medium text-muted">그룹</dt>
                  <dd className="break-words text-sm font-medium">{group || '지정된 그룹 없음'}</dd>
                </div>
                <div className="space-y-1">
                  <dt className="font-medium text-muted">주제 태그</dt>
                  <dd className="flex flex-wrap gap-1.5">
                    {topics.length ? (
                      topics.map((topic) => (
                        <span
                          key={topic}
                          className="max-w-full break-words rounded-md bg-subtle px-2 py-1"
                        >
                          {topic}
                        </span>
                      ))
                    ) : (
                      <span>등록된 태그 없음</span>
                    )}
                  </dd>
                </div>
              </dl>
              <TagEditor
                inline
                group={group}
                knownGroups={groups}
                topics={topics}
                tags={tags}
                knownTopics={knownTopics}
                manageInNewTab
                onGroup={(name) =>
                  void onTitle(withGroup(meeting.title, name, meeting.startedAt)).then(
                    library.resync
                  )
                }
                onTags={(next) => void onTags(next).then(library.resync)}
              >
                <Icon name="notes" className="h-3.5 w-3.5" /> 태그 편집
              </TagEditor>
            </section>
          )}
          {section === 'past' && (
            <section aria-label="지난 회의">
              <h2 className="meeting-info-title mb-3">지난 회의</h2>
              {group && (
                <p className="mb-2 text-xs font-medium text-accent-700 dark:text-accent-300">
                  {group}
                </p>
              )}
              {past.slice(0, 3).map((doc, index) => (
                <MeetingDigestCard key={doc.meetingId} doc={doc} defaultOpen={index === 0} newTab />
              ))}
              {!past.length && !library.error && (
                <p className={empty}>
                  {!group
                    ? '그룹을 선택하면 같은 그룹의 지난 회의를 볼 수 있어요.'
                    : loading
                      ? '지난 회의를 불러오는 중…'
                      : '같은 그룹의 지난 회의가 없어요.'}
                </p>
              )}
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
            </section>
          )}
          {section === 'related' && (
            <section aria-label="관련 회의">
              <h2 className="meeting-info-title mb-3">관련 회의</h2>
              {related.length ? (
                <ul className="space-y-2">
                  {related.slice(0, 3).map((item) => (
                    <li key={item.meetingId}>
                      <a
                        href={archiveMeetingUrl(item.meetingId)}
                        target="_blank"
                        rel="noopener"
                        aria-label={item.title}
                        className="group flex items-center justify-between gap-2 rounded-lg border border-subtle p-3 hover:bg-subtle"
                      >
                        <div className="min-w-0 space-y-1">
                          <p className="break-words text-sm font-semibold group-hover:underline">
                            {item.title}
                          </p>
                          <p className={empty}>
                            함께 다룬 주제 ·{' '}
                            {item.topics
                              .filter((t) => item.matchedTopics.includes(t.key))
                              .map((t) => t.label)
                              .join(', ')}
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
                          : '함께 다룬 주제가 있는 회의를 찾지 못했어요.'}
                  </p>
                )
              )}
              {related.length > 0 && (
                <a
                  href={'/archive/?relatedTo=' + encodeURIComponent(meeting.id)}
                  target="_blank"
                  rel="noopener"
                  className={archiveLink}
                >
                  보관함에서 전체 보기 <Icon name="arrowUpRight" className="h-3 w-3" />
                </a>
              )}
            </section>
          )}
          {section !== 'schedule' && library.error && (
            <p role="alert" className="py-2 text-xs">
              {library.error}
              <button type="button" onClick={library.sync} className="ml-2 underline">
                다시 시도
              </button>
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
