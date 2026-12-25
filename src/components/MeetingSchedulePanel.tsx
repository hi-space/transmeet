'use client'

import { useEffect, useRef, useState } from 'react'
import Icon from '@/components/ui/Icon'
import NotionSchedule, { scheduleTime } from '@/components/NotionSchedule'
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
  messagesLoading: boolean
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

type LookupProps = Pick<Props, 'schedule' | 'status' | 'demo' | 'offline' | 'recording'>

function lookupMessage({ schedule, status, demo, offline, recording }: LookupProps) {
  if (demo) return '예시 모드에서는 Notion 일정을 조회할 수 없어요.'
  if (offline) return '서버에 다시 연결하면 일정을 확인합니다.'
  if (recording && status === 'searching') return '녹음 시작 시간에 맞는 일정을 찾는 중…'
  if (schedule?.connected === false) return 'TransMeet에 Notion을 연결해 주세요.'
  if (status === 'error') return '일정 조회를 완료하지 못했어요.'
  if (schedule?.selected) return ''
  if (!recording) return schedule ? '연결된 일정이 없어요.' : 'Notion 연결 확인 중…'
  if (status === 'waiting') return '녹음 시작 시각을 확인하는 중…'
  if (schedule?.incomplete) return '허용된 일정 일부만 확인했어요.'
  if (schedule?.candidates.length) return `시간이 가까운 일정 후보 ${schedule.candidates.length}개`
  return '허용된 페이지에서 이 시간에 맞는 일정을 찾지 못했어요.'
}

export function RecordingScheduleStatus(
  props: Omit<LookupProps, 'recording'> & { onOpen: () => void }
) {
  const message = lookupMessage({ ...props, recording: true })
  const title = props.schedule?.selected?.title
  return (
    <div role="group" aria-label="녹음 중인 회의 일정" className="px-3 pb-1 lg:px-5">
      <button
        type="button"
        onClick={props.onOpen}
        aria-controls="meeting-utility-panel"
        className="ui-button max-w-full gap-1.5 px-1 py-0.5 text-xs text-muted"
      >
        <Icon name="calendar" className="h-3.5 w-3.5" />
        <span className="shrink-0">Notion 일정</span>
        <span role="status" className="min-w-0 truncate text-ink">
          {[message, title].filter(Boolean).join(' · ')}
        </span>
        <Icon name="chevronRight" className="h-3 w-3" />
      </button>
    </div>
  )
}

export default function MeetingSchedulePanel(props: Props) {
  const { meetingId, schedule, recording, generating, status, demo, offline, onSaved, onReload } =
    props
  const [past, setPast] = useState<PastScheduleResults>()
  const [searching, setSearching] = useState(false)
  const [error, setError] = useState('')
  const searchRequest = useRef<AbortController>()
  useEffect(() => () => searchRequest.current?.abort(), [])
  const selected = schedule?.selected
  const busy = recording && (status === 'searching' || status === 'waiting')
  const canRetry = (status === 'error' || (recording && !selected)) && !busy
  const candidates = (!recording && past ? past.candidates : schedule?.candidates) ?? []
  async function findPast() {
    searchRequest.current?.abort()
    const controller = new AbortController()
    searchRequest.current = controller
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

  const message = searching ? '당시 녹음 시각으로 일정을 찾는 중…' : lookupMessage(props)
  return (
    <section aria-label="Notion 회의 일정" className="space-y-4">
      <h2 className="meeting-info-title">Notion 일정</h2>
      {selected && (
        <div className="rounded-lg border-l-2 border-primary bg-subtle px-3 py-3">
          <a
            href={selected.url}
            target="_blank"
            rel="noreferrer"
            aria-label={'연결된 일정 · ' + selected.title}
            className="group flex items-start justify-between gap-2 text-sm font-semibold leading-5 text-ink"
          >
            <span className="min-w-0 break-words group-hover:underline">{selected.title}</span>
            <Icon
              name="arrowUpRight"
              className="mt-0.5 h-3.5 w-3.5 text-accent-700 dark:text-accent-300"
            />
          </a>
          {(selected.startsAt || selected.invitees.length > 0 || selected.purpose) && (
            <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2 text-xs leading-relaxed">
              {selected.startsAt && (
                <>
                  <dt className="text-muted">일정 시간</dt>
                  <dd>{scheduleTime(selected.startsAt, selected.endsAt)}</dd>
                </>
              )}
              {selected.invitees.length > 0 && (
                <>
                  <dt className="text-muted">참석 예정자</dt>
                  <dd className="break-words">{selected.invitees.join(', ')}</dd>
                </>
              )}
              {selected.purpose && (
                <>
                  <dt className="text-muted">초대 목적</dt>
                  <dd className="whitespace-pre-line break-words">{selected.purpose}</dd>
                </>
              )}
            </dl>
          )}
        </div>
      )}
      {message && (
        <p
          role="status"
          className="rounded-lg bg-subtle px-3 py-2.5 text-xs leading-relaxed text-muted"
        >
          {message}
        </p>
      )}
      {!demo && !offline && (
        <>
          {schedule?.connected === false ? (
            <button
              type="button"
              className="ui-button ui-button-secondary"
              onClick={props.onSettings}
            >
              Notion 연결 설정
            </button>
          ) : canRetry ? (
            <button
              type="button"
              className="ui-button ui-button-secondary"
              onClick={recording ? props.onRetry : onReload}
            >
              다시 찾기
            </button>
          ) : null}
          {schedule?.connected && (
            <>
              {!recording && (
                <div className="space-y-1.5 text-xs text-muted">
                  <button
                    type="button"
                    className="ui-button ui-button-tinted min-h-10"
                    disabled={searching || props.messagesLoading}
                    onClick={() => void findPast()}
                  >
                    <Icon name="search" className="h-3.5 w-3.5" />
                    {past || selected ? '녹음 시각으로 다시 찾기' : '녹음 시각으로 일정 찾기'}
                  </button>
                  {past && (
                    <p role="status">
                      {past.timeBasis === 'none'
                        ? '저장된 녹음 시각이 없어요. 페이지 제목이나 링크로 찾아주세요.'
                        : (past.timeBasis === 'speech' ? '첫 발언 시각 기준' : '녹음 구간 기준') +
                          ' · 후보 ' +
                          past.candidates.length +
                          '개' +
                          (past.incomplete ? ' (일부 조회)' : '')}
                    </p>
                  )}
                </div>
              )}
              {error && (
                <p role="alert" className="text-xs text-red-600 dark:text-red-400">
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
                }}
              />
            </>
          )}
        </>
      )}
    </section>
  )
}
