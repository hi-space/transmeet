'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import MeetingInfoDialog from '@/components/MeetingInfoDialog'
import Icon from '@/components/ui/Icon'
import NotionSchedule, { scheduleTime, type ScheduleChoice } from '@/components/NotionSchedule'
import { api, apiErrorMessage } from '@/lib/api'
import { spokenMessages } from '@/lib/notes'
import IndeterminateProgress from '@/components/ui/IndeterminateProgress'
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
  /** 회의록을 만든 뒤 일정을 연결했을 때만 있다 */
  pageUpdate?: { waiting: boolean; disabled: boolean; onGenerate: () => void }
}

type LookupProps = Pick<Props, 'schedule' | 'status' | 'demo' | 'offline' | 'recording'>

function lookupState({ schedule, status, demo, offline, recording }: LookupProps): {
  message: string
  pending?: boolean
} {
  if (demo) return { message: '예시 모드에서는 Notion 일정을 조회할 수 없어요.' }
  if (offline) return { message: '서버에 다시 연결하면 일정을 확인합니다.' }
  if (recording && status === 'searching')
    return { message: '녹음 시작 시간에 맞는 일정을 찾는 중…', pending: true }
  if (schedule?.connected === false) return { message: 'TransMeet에 Notion을 연결해 주세요.' }
  if (status === 'error') return { message: '일정 조회를 완료하지 못했어요.' }
  if (schedule?.selected) return { message: '' }
  if (!recording)
    return schedule
      ? { message: 'Notion은 연결되어 있어요. 이 회의에 연결된 일정이 없어요.' }
      : { message: '이 회의의 Notion 일정 확인 중…', pending: true }
  if (status === 'waiting') return { message: '녹음 시작 시각을 확인하는 중…', pending: true }
  if (schedule?.incomplete) return { message: '허용된 일정 일부만 확인했어요.' }
  if (schedule?.candidates.length)
    return { message: `시간이 가까운 일정 후보 ${schedule.candidates.length}개` }
  return { message: '허용된 페이지에서 이 시간에 맞는 일정을 찾지 못했어요.' }
}

export function RecordingScheduleStatus(
  props: Omit<LookupProps, 'recording'> & { onOpen: () => void }
) {
  const { message, pending } = lookupState({ ...props, recording: true })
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
      {pending && <IndeterminateProgress label={message} className="mt-1 w-32" />}
    </div>
  )
}

export default function MeetingSchedulePanel(props: Props) {
  const { meetingId, schedule, recording, generating, status, demo, offline, onSaved, onReload } =
    props
  const [showDetails, setShowDetails] = useState(false)
  const [past, setPast] = useState<PastScheduleResults>()
  const [searchRequested, setSearchRequested] = useState(false)
  const [searching, setSearching] = useState(false)
  const [saveMessage, setSaveMessage] = useState('')
  const [error, setError] = useState('')
  const searchRequest = useRef<AbortController>()
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      searchRequest.current?.abort()
    }
  }, [])
  const selected = schedule?.selected
  const busy = recording && (status === 'searching' || status === 'waiting')
  const canRetry = (status === 'error' || (recording && !selected)) && !busy
  const candidates = (!recording && past ? past.candidates : schedule?.candidates) ?? []
  const findPast = useCallback(async () => {
    searchRequest.current?.abort()
    const controller = new AbortController()
    searchRequest.current = controller
    const timeout = window.setTimeout(() => {
      if (controller.signal.aborted) return
      controller.abort()
      setSearching(false)
      setError('일정 조회가 지연되고 있어요. 다시 시도해 주세요.')
    }, 28_000)
    controller.signal.addEventListener('abort', () => window.clearTimeout(timeout), { once: true })
    setSearching(true)
    setError('')
    setPast(undefined)
    const speech = spokenMessages(props.messages).filter((m) => !m.imported && !m.noteOnly)
    const first = speech.find((m) => Number.isFinite(Date.parse(m.startedAt || m.timestamp)))
    try {
      const result = await api.notion.findPastSchedule(
        meetingId,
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
      window.clearTimeout(timeout)
      if (!controller.signal.aborted) setSearching(false)
    }
  }, [meetingId, props.messages, onReload])

  useEffect(() => {
    if (!searchRequested || props.messagesLoading) return
    setSearchRequested(false)
    void findPast()
  }, [searchRequested, props.messagesLoading, findPast])

  async function choose(choice: ScheduleChoice) {
    if (!schedule || saveMessage || generating) return false
    searchRequest.current?.abort()
    setSearchRequested(false)
    setSearching(false)
    setError('')
    setSaveMessage(
      'url' in choice
        ? '선택한 Notion 페이지에서 일정 정보를 읽고 연결하는 중…'
        : choice.id
          ? '이 회의에 일정을 연결하는 중…'
          : '일정 연결을 해제하는 중…'
    )
    try {
      const value = await api.notion.chooseSchedule(meetingId, {
        ...choice,
        revision: schedule.revision,
      })
      onSaved(meetingId, value)
      setPast(undefined)
      return true
    } catch (cause) {
      if (mounted.current) {
        setError(apiErrorMessage(cause, '일정을 연결하지 못했습니다. 다시 시도해 주세요.'))
        onReload()
      }
      return false
    } finally {
      setSaveMessage('')
    }
  }

  const { message, pending } = saveMessage
    ? { message: saveMessage, pending: true }
    : searchRequested && props.messagesLoading
      ? { message: '녹음 시각을 확인하는 중…', pending: true }
      : searching || searchRequested
        ? { message: '당시 녹음 시각으로 일정을 찾는 중…', pending: true }
        : lookupState(props)
  const lookupFeedback = message && (
    <div className="space-y-1.5">
      <p role="status" className="text-xs leading-relaxed text-muted">
        {message}
      </p>
      {pending && <IndeterminateProgress label={message} />}
    </div>
  )
  const invitation = selected && (
    <div className="space-y-2">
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
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5 text-xs leading-relaxed">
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
  )
  const canOpen = schedule?.connected && !demo && !offline
  const retry = (
    <button
      type="button"
      className="meeting-info-control"
      onClick={recording ? props.onRetry : onReload}
    >
      <Icon name="refresh" className="h-3.5 w-3.5" /> 다시 찾기
    </button>
  )
  return (
    <section aria-label="Notion 회의 일정">
      <div className="meeting-info-heading">
        <h2 className="meeting-info-title">
          <Icon name="calendar" className="h-4 w-4 text-accent-700 dark:text-accent-300" /> Notion
          일정
        </h2>
        {canOpen ? (
          <button
            type="button"
            className="meeting-info-control"
            aria-haspopup="dialog"
            onClick={() => {
              setShowDetails(true)
              if (!selected && !recording && !past && !searching && !saveMessage)
                setSearchRequested(true)
            }}
          >
            {selected ? '상세' : '일정 찾기'} <Icon name="chevronRight" className="h-3 w-3" />
          </button>
        ) : (
          !demo &&
          !offline &&
          (schedule?.connected === false ? (
            <button type="button" className="meeting-info-control" onClick={props.onSettings}>
              <Icon name="settings" className="h-3.5 w-3.5" /> Notion 연결 설정
            </button>
          ) : canRetry ? (
            retry
          ) : null)
        )}
      </div>
      {selected && <div className="meeting-invite-preview">{invitation}</div>}
      {props.pageUpdate && selected && (
        <div className="mt-2 space-y-1.5 text-xs leading-relaxed">
          <p role="status">
            {props.pageUpdate.waiting
              ? '지금 만드는 회의록에는 이 일정이 빠져 있어요. 끝나면 다시 만들 수 있어요.'
              : '회의록에 이 일정이 아직 반영되지 않았어요. 다시 만들면 기존 공유 링크는 만료됩니다.'}
          </p>
          <button
            type="button"
            className="meeting-info-control"
            disabled={props.pageUpdate.waiting || props.pageUpdate.disabled}
            onClick={props.pageUpdate.onGenerate}
          >
            <Icon name="refresh" className="h-3.5 w-3.5" /> 일정을 반영해 회의록 다시 만들기
          </button>
        </div>
      )}
      {lookupFeedback}
      {!showDetails && error && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      {canOpen && canRetry && <div className="mt-2">{retry}</div>}
      {showDetails && canOpen && (
        <MeetingInfoDialog
          title="Notion 일정 상세"
          onClose={() => {
            setShowDetails(false)
            setSearchRequested(false)
          }}
        >
          {invitation}
          {lookupFeedback}
          {!recording && (
            <div className="space-y-1.5 text-xs text-muted">
              <button
                type="button"
                className="meeting-info-control"
                disabled={!!saveMessage || searching || searchRequested || props.messagesLoading}
                onClick={() => setSearchRequested(true)}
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
            schedule={schedule}
            candidates={candidates}
            preview={!recording && !!past}
            disabled={generating || !!saveMessage}
            onChoose={choose}
          />
        </MeetingInfoDialog>
      )}
    </section>
  )
}
