'use client'

import { useEffect, useRef, useState } from 'react'
import Icon from '@/components/ui/Icon'
import NotionSchedule from '@/components/NotionSchedule'
import { api, apiErrorMessage } from '@/lib/api'
import { spokenMessages } from '@/lib/notes'
import { scheduleExcerpt } from '@/lib/scheduleExcerpt'
import type { Message } from '@/types/meeting'
import type { MeetingSchedule, PastScheduleResults } from '@/types/schedule'

export type ScheduleLookupStatus = 'waiting' | 'searching' | 'ready' | 'error'

interface Props {
  meetingId: string
  messages: Message[]
  recording: boolean
  generating: boolean
  schedule?: MeetingSchedule
  status: ScheduleLookupStatus
  offline: boolean
  demo: boolean
  onRetry: () => void
  onSettings: () => void
  onSaved: (meetingId: string, value: MeetingSchedule) => void
  onReload: () => void
}

function lookupMessage({ schedule, status, demo, offline, recording }: Props) {
  if (demo) return '예시 모드에서는 Notion 일정을 조회할 수 없어요.'
  if (offline) return '서버에 다시 연결하면 일정을 확인합니다.'
  if (recording && status === 'searching') return '녹음 시작 시간에 맞는 일정을 찾는 중…'
  if (schedule?.connected === false) return 'TransMeet에 Notion을 연결해 주세요.'
  if (status === 'error') return '일정 조회를 완료하지 못했어요.'
  if (schedule?.selected) return ''
  if (!recording) return schedule ? '' : 'Notion 연결 확인 중…'
  if (status === 'waiting') return '녹음 시작 시각을 확인하는 중…'
  if (schedule?.incomplete) return '허용된 일정 일부만 확인했어요.'
  if (schedule?.candidates.length) return '시간이 가까운 일정 후보를 확인해 주세요.'
  return '허용된 페이지에서 이 시간에 맞는 일정을 찾지 못했어요.'
}

export default function MeetingSchedulePanel(props: Props) {
  const { meetingId, schedule, recording, generating, status, demo, offline, onSaved, onReload } =
    props
  const [expanded, setExpanded] = useState<boolean>()
  const [past, setPast] = useState<PastScheduleResults>()
  const [searching, setSearching] = useState(false)
  const [error, setError] = useState('')
  const searchRequest = useRef<AbortController>()
  useEffect(() => () => searchRequest.current?.abort(), [])
  const selected = schedule?.selected
  const opened = expanded ?? (recording && !selected && !!schedule?.candidates.length)
  const busy = recording && (status === 'searching' || status === 'waiting')
  const candidates = (!recording && past ? past.candidates : schedule?.candidates) ?? []
  async function findPast() {
    searchRequest.current?.abort()
    const controller = new AbortController()
    searchRequest.current = controller
    setExpanded(true)
    setSearching(true)
    setError('')
    setPast(undefined)
    const speech = spokenMessages(props.messages).filter((m) => !m.imported && !m.noteOnly)
    const first = speech.find((m) => Number.isFinite(Date.parse(m.startedAt || m.timestamp)))
    try {
      const result = await api.notion.findPastSchedule(
        meetingId,
        scheduleExcerpt(speech.map((m) => m.original).join('\n')),
        first?.startedAt || first?.timestamp,
        controller.signal
      )
      if (controller.signal.aborted) return
      setPast(result)
      if (!result.connected) onReload()
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(apiErrorMessage(cause, '일정을 불러오지 못했어요. 다시 시도해 주세요.'))
    } finally {
      if (!controller.signal.aborted) setSearching(false)
    }
  }

  function toggle() {
    if (opened) {
      setExpanded(false)
    } else if (!recording && !selected && !past) {
      void findPast()
    } else {
      setExpanded(true)
    }
  }
  const message = searching ? '당시 녹음 시각으로 일정을 찾는 중…' : lookupMessage(props)
  return (
    <section
      aria-label={recording ? '녹음 중인 회의 일정' : 'Notion 회의 일정'}
      className="mx-3 mb-1 max-h-[32dvh] overflow-y-auto rounded-lg border border-subtle bg-panel px-2.5 py-1 text-xs lg:mx-5"
    >
      <div className="flex min-h-7 items-center gap-2">
        <span className="shrink-0 font-medium text-muted">Notion 일정</span>
        {selected && (
          <a
            href={selected.url}
            target="_blank"
            rel="noreferrer"
            className="min-w-0 truncate font-medium text-ink underline"
            aria-label={'연결된 일정 · ' + selected.title}
          >
            {selected.title}
          </a>
        )}
        <span role="status" className="min-w-0 flex-1 text-muted">
          {message}
        </span>
        {!demo &&
          !offline &&
          (schedule?.connected === false ? (
            <button type="button" className="ui-button shrink-0" onClick={props.onSettings}>
              Notion 연결 설정
            </button>
          ) : (
            <>
              {status === 'error' && !schedule && (
                <button
                  type="button"
                  className="ui-button shrink-0"
                  onClick={recording ? props.onRetry : onReload}
                >
                  다시 찾기
                </button>
              )}
              {recording && schedule?.connected && !busy && (!selected || status === 'error') && (
                <button type="button" className="ui-button shrink-0" onClick={props.onRetry}>
                  다시 찾기
                </button>
              )}
              {schedule?.connected && (
                <button
                  type="button"
                  className="ui-button shrink-0"
                  aria-expanded={opened}
                  onClick={toggle}
                  aria-label={opened ? '일정 상세 닫기' : selected ? '일정 상세 보기' : '일정 찾기'}
                >
                  {opened ? '닫기' : selected ? '상세' : '일정 찾기'}
                  <Icon name="chevronDown" className={opened ? 'h-3 w-3 rotate-180' : 'h-3 w-3'} />
                </button>
              )}
            </>
          ))}
      </div>
      {opened && schedule?.connected && !demo && (
        <div className="border-t border-subtle pb-1 pt-1.5">
          {!recording && (
            <div className="flex flex-wrap items-center gap-2 text-muted">
              {past && (
                <span role="status">
                  {past.timeBasis === 'none'
                    ? '저장된 녹음 시각이 없어요. 페이지 제목이나 링크로 찾아주세요.'
                    : (past.timeBasis === 'speech' ? '첫 발언 시각 기준' : '녹음 구간 기준') +
                      ' · 후보 ' +
                      past.candidates.length +
                      '개' +
                      (past.incomplete ? ' (일부 조회)' : '')}
                </span>
              )}
              <button
                type="button"
                className="ui-button"
                disabled={searching}
                onClick={() => void findPast()}
              >
                녹음 시각으로 다시 찾기
              </button>
            </div>
          )}
          {error && (
            <p role="alert" className="text-red-600 dark:text-red-400">
              {error}
            </p>
          )}
          <NotionSchedule
            meetingId={meetingId}
            schedule={schedule}
            candidates={candidates}
            preview={!recording && !!past}
            disabled={generating}
            onReload={onReload}
            onSaved={(id, value) => {
              onSaved(id, value)
              setPast(undefined)
              setExpanded(false)
            }}
          />
        </div>
      )}
    </section>
  )
}
