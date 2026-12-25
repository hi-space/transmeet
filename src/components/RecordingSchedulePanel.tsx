'use client'

import NotionSchedule from '@/components/NotionSchedule'
import type { MeetingSchedule } from '@/types/schedule'

export type ScheduleLookupStatus = 'waiting' | 'searching' | 'ready' | 'error'

interface Props {
  meetingId: string
  schedule?: MeetingSchedule
  status: ScheduleLookupStatus
  offline: boolean
  demo: boolean
  onRetry: () => void
  onSettings: () => void
  onSaved: (meetingId: string, value: MeetingSchedule) => void
  onReload: () => void
}

function lookupMessage({
  schedule,
  status,
  demo,
  offline,
}: Pick<Props, 'schedule' | 'status' | 'demo' | 'offline'>) {
  if (demo) return '예시 모드에서는 Notion 일정을 조회할 수 없어요.'
  if (offline) return '녹음 중 · 서버에 다시 연결하면 일정을 확인합니다.'
  if (status === 'searching') return '녹음 시작 시간에 맞는 일정을 찾는 중…'
  if (schedule?.connected === false) return 'TransMeet에 Notion을 연결해 주세요.'
  if (status === 'error') return '일정 조회를 완료하지 못했어요.'
  if (schedule?.selected) return ''
  if (status === 'waiting') return '녹음 시작 시각을 확인하는 중…'
  if (schedule?.incomplete) return '허용된 일정 일부만 확인했어요.'
  if (schedule?.candidates.length) return '시간이 가까운 일정 후보를 확인해 주세요.'
  return '허용된 페이지에서 이 시간에 맞는 일정을 찾지 못했어요.'
}

export default function RecordingSchedulePanel({
  meetingId,
  schedule,
  status,
  offline,
  demo,
  onRetry,
  onSettings,
  onSaved,
  onReload,
}: Props) {
  const disconnected = schedule?.connected === false
  const busy = status === 'searching' || status === 'waiting'
  return (
    <section
      aria-label="녹음 중인 회의 일정"
      className="mx-3 mb-2 max-h-[25dvh] overflow-y-auto rounded-lg border border-subtle bg-panel px-3 py-2 text-xs lg:mx-5"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="font-semibold text-ink">Notion 회의 일정</h2>
        <span role="status" className="text-muted">
          {lookupMessage({ schedule, status, demo, offline })}
        </span>
        {!demo &&
          !offline &&
          (disconnected ? (
            <button type="button" className="ui-button ui-button-tinted" onClick={onSettings}>
              Notion 연결 설정
            </button>
          ) : (
            !busy &&
            (status === 'error' || !schedule?.selected) && (
              <button type="button" className="ui-button ui-button-tinted" onClick={onRetry}>
                다시 찾기
              </button>
            )
          ))}
      </div>
      {!demo && schedule?.connected && (
        <NotionSchedule
          key={meetingId}
          meetingId={meetingId}
          schedule={schedule}
          onSaved={onSaved}
          onReload={onReload}
          showDetails
          generating={false}
          recording
        />
      )}
    </section>
  )
}
