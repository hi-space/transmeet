'use client'

import { useEffect, useRef, useState } from 'react'
import { api, apiErrorMessage } from '@/lib/api'
import type { MeetingSchedule } from '@/types/schedule'

function scheduleTime(start: string, end?: string) {
  const format = new Intl.DateTimeFormat('ko-KR', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
  const from = new Date(start)
  if (Number.isNaN(from.getTime())) return ''
  const until = end ? new Date(end) : undefined
  return until && until >= from ? format.formatRange(from, until) : format.format(from)
}

export default function NotionSchedule({
  meetingId,
  generating,
  schedule,
  onSaved,
  onReload,
  showDetails,
  recording = false,
  onChange,
}: {
  meetingId: string
  generating: boolean
  schedule?: MeetingSchedule
  onSaved: (meetingId: string, value: MeetingSchedule) => void
  onReload: () => void
  recording?: boolean
  showDetails: boolean
  onChange?: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [link, setLink] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const [hideCandidates, setHideCandidates] = useState(false)
  if (!schedule?.connected) return null
  const selected = schedule.selected
  const choosing =
    editing || (!!recording && !selected && !!schedule.candidates.length && !hideCandidates)

  async function choose(choice: { id: string | null } | { url: string }) {
    if (saving || generating) return
    setSaving(true)
    setError('')
    try {
      const next = await api.notion.chooseSchedule(meetingId, {
        ...choice,
        revision: schedule?.revision,
      })
      onSaved(meetingId, next)
      if (!alive.current) return
      setEditing(false)
      setLink('')
      if (next.selected?.id !== selected?.id || 'url' in choice) onChange?.()
    } catch (cause) {
      if (!alive.current) return
      setError(apiErrorMessage(cause, '일정을 연결하지 못했습니다. 다시 시도해 주세요.'))
      onReload()
    } finally {
      if (alive.current) setSaving(false)
    }
  }

  return (
    <section
      aria-label="Notion 회의 일정"
      className={
        recording
          ? 'mt-1 text-xs'
          : 'max-h-[40%] shrink-0 overflow-y-auto border-b border-subtle px-3 py-2 text-xs'
      }
    >
      <div className="flex items-center gap-2">
        {selected && (
          <a
            href={selected.url}
            target="_blank"
            rel="noreferrer"
            className="min-w-0 truncate text-ink underline"
          >
            연결된 일정 · {selected.title}
          </a>
        )}
        <button
          type="button"
          aria-expanded={choosing}
          className="ui-button min-h-8 shrink-0 px-2"
          disabled={saving || generating}
          onClick={() => {
            setHideCandidates(choosing)
            setEditing(!choosing)
            setError('')
          }}
        >
          {choosing ? '닫기' : selected ? '변경' : '일정 연결'}
        </button>
      </div>
      {showDetails && selected && (
        <div className="mt-1 space-y-0.5 break-words text-muted">
          {recording && selected.startsAt && (
            <p>일정 시간 · {scheduleTime(selected.startsAt, selected.endsAt)}</p>
          )}
          {selected.invitees.length > 0 && <p>참석 예정자 · {selected.invitees.join(', ')}</p>}
          {selected.purpose && <p>초대 목적 · {selected.purpose}</p>}
        </div>
      )}
      {choosing && (
        <div className="mt-2 space-y-2">
          {schedule.candidates.map((candidate) => (
            <div key={candidate.id} className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving || generating || selected?.id === candidate.id}
                onClick={() => void choose({ id: candidate.id })}
                className="ui-button block w-full px-2 py-1 text-left"
              >
                {candidate.title}
                {candidate.startsAt && ' · ' + scheduleTime(candidate.startsAt, candidate.endsAt)}
              </button>
              {recording && (
                <a
                  href={candidate.url}
                  target="_blank"
                  rel="noreferrer"
                  className="shrink-0 text-muted underline"
                  aria-label={candidate.title + ' 원본 열기'}
                >
                  원본
                </a>
              )}
            </div>
          ))}
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              void choose({ url: link.trim() })
            }}
          >
            <input
              type="url"
              className="ui-input min-w-0 flex-1"
              aria-label="Notion 일정 페이지 링크"
              placeholder="Notion 일정 페이지 링크"
              value={link}
              onChange={(event) => setLink(event.target.value)}
              required
            />
            <button
              type="submit"
              disabled={saving || generating || !link.trim()}
              className="ui-button"
            >
              연결
            </button>
          </form>
          {selected && (
            <button
              type="button"
              disabled={saving || generating}
              className="ui-button"
              onClick={() => void choose({ id: null })}
            >
              일정 연결 해제
            </button>
          )}
          {error && (
            <p role="alert" className="text-red-600 dark:text-red-400">
              {error}
            </p>
          )}
        </div>
      )}
    </section>
  )
}
