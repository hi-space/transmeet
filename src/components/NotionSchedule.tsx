'use client'

import { useEffect, useRef, useState } from 'react'
import { api, apiErrorMessage } from '@/lib/api'
import NotionPicker from '@/components/NotionPicker'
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
  schedule,
  candidates,
  preview,
  onSaved,
  onReload,
  disabled,
}: {
  meetingId: string
  schedule: MeetingSchedule
  candidates: MeetingSchedule['candidates']
  preview: boolean
  onSaved: (meetingId: string, value: MeetingSchedule) => void
  onReload: () => void
  disabled: boolean
}) {
  const [picking, setPicking] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const selected = schedule.selected

  async function choose(choice: { id: string | null } | { url: string; entryId?: string }) {
    if (saving || disabled) return
    setSaving(true)
    setError('')
    try {
      const next = await api.notion.chooseSchedule(meetingId, {
        ...choice,
        revision: schedule.revision,
      })
      if (alive.current) setPicking(false)
      onSaved(meetingId, next)
    } catch (cause) {
      if (alive.current) {
        setError(apiErrorMessage(cause, '일정을 연결하지 못했습니다. 다시 시도해 주세요.'))
        onReload()
      }
    } finally {
      if (alive.current) setSaving(false)
    }
  }
  return (
    <fieldset disabled={saving || disabled} className="mt-1 space-y-1.5 text-xs">
      {selected && (
        <div className="space-y-0.5 break-words text-muted">
          {selected.startsAt && (
            <p>일정 시간 · {scheduleTime(selected.startsAt, selected.endsAt)}</p>
          )}
          {selected.invitees.length > 0 && <p>참석 예정자 · {selected.invitees.join(', ')}</p>}
          {selected.purpose && <p>초대 목적 · {selected.purpose}</p>}
        </div>
      )}
      {candidates
        .filter((c) => c.id !== selected?.id)
        .map((candidate) => (
          <div key={candidate.id} className="flex items-center gap-2">
            <button
              type="button"
              onClick={() =>
                void choose(
                  preview ? { url: candidate.url, entryId: candidate.id } : { id: candidate.id }
                )
              }
              className="ui-button min-w-0 flex-1 justify-start px-2 py-1 text-left"
            >
              {candidate.title}
              {candidate.startsAt && ' · ' + scheduleTime(candidate.startsAt, candidate.endsAt)}
            </button>
            <a
              href={candidate.url}
              target="_blank"
              rel="noreferrer"
              className="text-muted underline"
              aria-label={candidate.title + ' 원본 열기'}
            >
              원본
            </a>
          </div>
        ))}
      {picking ? (
        <NotionPicker
          forSchedule
          oauth={false}
          onCancel={() => setPicking(false)}
          onPick={(url) => choose({ url })}
        />
      ) : (
        <button
          className="ui-button ui-button-tinted"
          type="button"
          onClick={() => setPicking(true)}
        >
          페이지 제목·링크로 찾기
        </button>
      )}
      {selected && (
        <button type="button" className="ui-button" onClick={() => void choose({ id: null })}>
          일정 연결 해제
        </button>
      )}
      {error && (
        <p role="alert" className="text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </fieldset>
  )
}
