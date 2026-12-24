'use client'

import { useEffect, useRef, useState } from 'react'
import { api, apiErrorMessage } from '@/lib/api'
import type { MeetingSchedule } from '@/types/schedule'

export default function NotionSchedule({
  meetingId,
  generating,
  onChange,
}: {
  meetingId: string
  generating: boolean
  onChange?: () => void
}) {
  const [schedule, setSchedule] = useState<MeetingSchedule>()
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

  useEffect(() => {
    if (generating) return
    const controller = new AbortController()
    api.notion
      .schedule(meetingId, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setSchedule(value)
      })
      .catch(() => {})
    return () => controller.abort()
  }, [meetingId, generating])

  if (!schedule?.connected) return null
  const selected = schedule.selected

  async function choose(choice: { id: string | null } | { url: string }) {
    if (saving || generating) return
    setSaving(true)
    setError('')
    try {
      const next = await api.notion.chooseSchedule(meetingId, {
        ...choice,
        revision: schedule?.revision,
      })
      if (!alive.current) return
      setSchedule(next)
      setEditing(false)
      setLink('')
      if (next.selected?.id !== selected?.id || 'url' in choice) onChange?.()
    } catch (cause) {
      if (!alive.current) return
      setError(apiErrorMessage(cause, '일정을 연결하지 못했습니다. 다시 시도해 주세요.'))
      const latest = await api.notion.schedule(meetingId).catch(() => undefined)
      if (alive.current && latest) setSchedule(latest)
    } finally {
      if (alive.current) setSaving(false)
    }
  }

  return (
    <section
      aria-label="Notion 회의 일정"
      className="max-h-[40%] shrink-0 overflow-y-auto border-b border-subtle px-3 py-2 text-xs"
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
          aria-expanded={editing}
          className="ui-button min-h-8 shrink-0 px-2"
          disabled={saving || generating}
          onClick={() => {
            setEditing(!editing)
            setError('')
          }}
        >
          {editing ? '닫기' : selected ? '변경' : '일정 연결'}
        </button>
      </div>
      {editing && (
        <div className="mt-2 space-y-2">
          {schedule.candidates.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              disabled={saving || generating || selected?.id === candidate.id}
              onClick={() => void choose({ id: candidate.id })}
              className="ui-button block w-full px-2 py-1 text-left"
            >
              {candidate.title}
              {candidate.startsAt &&
                ' · ' +
                  new Date(candidate.startsAt).toLocaleString('ko-KR', {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
            </button>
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
