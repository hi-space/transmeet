'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import MeetingDigestCard from '@/components/MeetingDigestCard'
import TagEditor from '@/components/TagEditor'
import Icon from '@/components/ui/Icon'
import { useArchiveLibrary } from '@/hooks/useArchiveLibrary'
import { topicLabels } from '@/lib/archive'
import type { MeetingTags } from '@/lib/meetingTags'
import { customerKey, knownCustomers, splitTitle, withCustomer } from '@/lib/meetingTitle'
import type { Meeting } from '@/types/meeting'

interface Props {
  owner: string
  meeting: Meeting
  meetings: Meeting[]
  onTitle: (title: string) => Promise<void>
  onTags: (tags: MeetingTags) => Promise<void>
}

/** 녹음 화면의 제목 옆: 태그를 달고, 같은 고객과 지난번에 나눈 이야기를 훑어본다. */
export default function MeetingContext({ owner, meeting, meetings, onTitle, onTags }: Props) {
  // 보관함은 처음 열 때만 받는다. 회의 시작을 늦추지 않는다.
  const [wanted, setWanted] = useState(false)
  const [open, setOpen] = useState(false)
  const library = useArchiveLibrary(owner, { enabled: wanted, keepPage: true })
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)

  const { customer } = splitTitle(meeting.title)
  const customers = useMemo(() => knownCustomers(meetings), [meetings])
  const past = useMemo(() => {
    if (!customer) return []
    return meetings
      .filter(
        (m) =>
          m.id !== meeting.id &&
          m.startedAt < meeting.startedAt &&
          customerKey(splitTitle(m.title).customer) === customerKey(customer)
      )
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }, [meetings, meeting.id, meeting.startedAt, customer])
  const docs = past.flatMap((m) => library.entries[m.id]?.doc ?? [])
  const saved = library.entries[meeting.id]?.doc
  const tags = meeting.tags ?? saved?.tags
  const knownTopics = useMemo(
    () => topicLabels(Object.values(library.entries).flatMap((e) => e.doc ?? [])),
    [library.entries]
  )

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [open])

  function show() {
    setWanted(true)
    setOpen(true)
  }

  return (
    <div className="flex shrink-0 items-center">
      <TagEditor
        customer={customer}
        knownCustomers={customers}
        kind={tags?.kind ?? saved?.kind}
        topics={tags?.topics ?? (saved ? topicLabels([saved]) : [])}
        tags={tags}
        knownTopics={knownTopics}
        onOpen={() => setWanted(true)}
        onCustomer={(name) => {
          void onTitle(withCustomer(meeting.title, name, meeting.startedAt))
          if (name) show()
        }}
        onTags={(next) => void onTags(next).then(library.resync)}
      >
        {!customer && <Icon name="plus" className="h-3.5 w-3.5" />}
        <span>{customer ? '태그' : '고객·태그'}</span>
      </TagEditor>
      {past.length > 0 && (
        <div ref={rootRef} className="relative">
          <button
            ref={buttonRef}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={`${customer}와 지난 회의 ${past.length}건`}
            title={`${customer}와 지난 회의 ${past.length}건`}
            onClick={() => (open ? setOpen(false) : show())}
            className="ui-button min-h-8 gap-1 px-2 py-1 text-xs text-muted"
          >
            <Icon name="clock" className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">지난 회의</span>
            <span className="tabular-nums">{past.length}</span>
          </button>
          {open && (
            <div
              role="dialog"
              aria-label="지난 회의"
              className="ui-surface fixed inset-x-3 top-auto z-40 mt-1 max-h-[70dvh] overflow-y-auto p-4 shadow-lg sm:absolute sm:inset-x-auto sm:left-0 sm:w-[30rem]"
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return
                setOpen(false)
                buttonRef.current?.focus()
              }}
            >
              <div className="flex items-center justify-between gap-3">
                <h2 className="min-w-0 truncate text-sm font-semibold text-ink">
                  {customer} · 지난 회의 {past.length}건
                </h2>
                <button
                  type="button"
                  aria-label="지난 회의 닫기"
                  onClick={() => {
                    setOpen(false)
                    buttonRef.current?.focus()
                  }}
                  className="ui-icon-button -my-1 -mr-1"
                >
                  <Icon name="close" className="h-3.5 w-3.5" />
                </button>
              </div>
              {docs.map((doc, index) => (
                <MeetingDigestCard key={doc.meetingId} doc={doc} defaultOpen={index === 0} newTab />
              ))}
              {library.error ? (
                <p role="alert" className="py-3 text-sm text-ink">
                  {library.error}
                  <button type="button" onClick={library.sync} className="ml-2 underline">
                    다시 시도
                  </button>
                </p>
              ) : library.syncing && docs.length < past.length ? (
                <p role="status" className="py-3 text-sm text-muted">
                  지난 회의를 불러오는 중…
                </p>
              ) : docs.length === 0 ? (
                <p className="py-3 text-sm text-muted">내용이 저장된 지난 회의가 없습니다.</p>
              ) : null}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
