'use client'

import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import MeetingDigestCard from '@/components/MeetingDigestCard'
import TagEditor from '@/components/TagEditor'
import { useArchiveLibrary } from '@/hooks/useArchiveLibrary'
import { archiveMeetingUrl, archiveView, topicLabels } from '@/lib/archive'
import { demoArchive } from '@/lib/demoArchive'
import type { MeetingTags } from '@/lib/meetingTags'
import { groupKey, knownGroups, splitTitle, withGroup } from '@/lib/meetingTitle'
import type { Meeting } from '@/types/meeting'

export type InfoJump = { meetingId: string; section: 'schedule' | 'related' }

interface Props {
  owner: string
  meeting: Meeting
  meetings: Meeting[]
  jump: InfoJump | null
  summarizing: boolean
  children: ReactNode
  onTitle: (title: string) => Promise<void>
  onTags: (tags: MeetingTags) => Promise<void>
}

const archiveLink = 'shrink-0 text-xs text-muted underline'
const empty = 'text-xs leading-relaxed text-muted'

export default function MeetingInfoPanel({
  owner,
  meeting,
  meetings,
  jump,
  summarizing,
  children,
  onTitle,
  onTags,
}: Props) {
  const library = useArchiveLibrary(owner, { demo: demoArchive, keepPage: true })
  const wasSummarizing = useRef(summarizing)
  const { resync } = library
  useEffect(() => {
    if (wasSummarizing.current && !summarizing) void resync()
    wasSummarizing.current = summarizing
  }, [summarizing, resync])

  const scheduleRef = useRef<HTMLDivElement>(null)
  const relatedRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!jump || jump.meetingId !== meeting.id) return
    const target = (jump.section === 'schedule' ? scheduleRef : relatedRef).current
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'start' })
  }, [jump, meeting.id])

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
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-24 text-ink">
      <div ref={scheduleRef} tabIndex={-1} className="py-4">
        {children}
      </div>
      <section aria-label="그룹과 태그" className="space-y-2 border-t border-subtle py-4">
        <h2 className="text-sm font-semibold">그룹과 태그</h2>
        {(group || topics.length > 0) && (
          <div className="flex flex-wrap gap-1.5 text-xs">
            {group && (
              <span className="break-words rounded bg-accent-500/10 px-2 py-1 font-medium">
                {group}
              </span>
            )}
            {topics.map((topic) => (
              <span key={topic} className="break-words rounded bg-subtle px-2 py-1">
                {topic}
              </span>
            ))}
          </div>
        )}
        <TagEditor
          inline
          group={group}
          knownGroups={groups}
          topics={topics}
          tags={tags}
          knownTopics={knownTopics}
          manageInNewTab
          onGroup={(name) =>
            void onTitle(withGroup(meeting.title, name, meeting.startedAt)).then(library.resync)
          }
          onTags={(next) => void onTags(next).then(library.resync)}
        >
          태그 편집
        </TagEditor>
      </section>
      {library.error && (
        <p role="alert" className="py-2 text-xs">
          {library.error}
          <button type="button" onClick={library.sync} className="ml-2 underline">
            다시 시도
          </button>
        </p>
      )}
      <section aria-label="지난 회의" className="space-y-2 border-t border-subtle py-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="break-words text-sm font-semibold">지난 회의{group && ' · ' + group}</h2>
          {past.length > 3 && (
            <a
              href={'/archive/?group=' + encodeURIComponent(group)}
              target="_blank"
              rel="noopener"
              className={archiveLink}
            >
              같은 그룹 전체 보기
            </a>
          )}
        </div>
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
      </section>
      <section
        ref={relatedRef}
        tabIndex={-1}
        aria-label="관련 회의"
        className="space-y-2 border-t border-subtle py-4"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold">관련 회의</h2>
          {related.length > 0 && (
            <a
              href={'/archive/?relatedTo=' + encodeURIComponent(meeting.id)}
              target="_blank"
              rel="noopener"
              className={archiveLink}
            >
              보관함에서 전체 보기
            </a>
          )}
        </div>
        {related.length ? (
          <ul className="divide-y divide-subtle">
            {related.slice(0, 3).map((item) => (
              <li key={item.meetingId} className="py-2">
                <a
                  href={archiveMeetingUrl(item.meetingId)}
                  target="_blank"
                  rel="noopener"
                  className="break-words text-sm font-medium hover:underline"
                >
                  {item.title}
                </a>
                <p className={empty}>
                  함께 다룬 주제 ·{' '}
                  {item.topics
                    .filter((t) => item.matchedTopics.includes(t.key))
                    .map((t) => t.label)
                    .join(', ')}
                </p>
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
      </section>
    </div>
  )
}
