'use client'

import { useEffect, useState } from 'react'
import type { MeetingEndServerMessage } from '@/lib/websocket'
import Icon from '@/components/ui/Icon'

export type MeetingEndState = Pick<MeetingEndServerMessage, 'phase' | 'status' | 'error'> & {
  meetingId: string
}

export interface AudioPrepState {
  meetingId: string
  pending: boolean
  error?: string
}

interface Props {
  wsConnected: boolean
  audioPrep: AudioPrepState | null
  onDownloadAudio: () => void
  /** 요약·페이지·대화를 Markdown 파일로 저장한다 */
  onExport?: () => void
  /** 텍스트·오디오 파일을 골라 대화로 등록한다 */
  onImportFile?: () => void
  /** 대화를 모두 지운다 (확인 창은 부르는 쪽이 띄운다) */
  onClearMessages?: () => void
}

interface StatusProps {
  endState: MeetingEndState | null
  audioPrep: AudioPrepState | null
}

/** 서버가 아직 종료를 처리하는 중인지 (녹음 버튼 옆 "회의 종료" 버튼이 쓴다) */
export function isEnding(s: MeetingEndState | null): boolean {
  return s !== null && (s.phase === 'audio' || s.phase === 'summary')
}

const EMAIL_STATUS_TEXT: Record<NonNullable<MeetingEndServerMessage['status']>, string> = {
  sent: '회의를 종료하고 메일을 보냈습니다',
  skipped: '회의를 종료했습니다',
  unverified: '메일 인증이 필요합니다 — 설정에서 인증 메일을 확인하세요',
  already_sent: '회의를 종료했습니다 (메일은 이미 보냈습니다)',
  no_email: '계정 이메일이 확인되지 않아 메일을 보내지 못했습니다',
  failed: '메일 발송에 실패했습니다. 다시 종료하면 재시도합니다',
}

function endStatusText(s: MeetingEndState): string {
  switch (s.phase) {
    case 'audio':
      return '녹음 파일 정리 중…'
    case 'summary':
      return '요약 만드는 중…'
    case 'email':
    case 'done':
      return s.status ? EMAIL_STATUS_TEXT[s.status] : '회의를 종료했습니다'
    case 'error':
      return s.error ?? '회의 종료 처리에 실패했습니다'
  }
}

/** Render feedback within the recording controls only when there is something to report. */
export function MeetingStatus({ endState, audioPrep }: StatusProps) {
  const message = audioPrep?.error ?? (endState ? endStatusText(endState) : null)
  const [dismissed, setDismissed] = useState(false)
  useEffect(() => setDismissed(false), [message])
  const isError =
    !!audioPrep?.error ||
    endState?.phase === 'error' ||
    (endState?.status !== undefined &&
      !['sent', 'skipped', 'already_sent'].includes(endState.status))

  if (!message || dismissed) return null

  return (
    <div className="ui-surface pointer-events-auto flex max-w-[min(24rem,calc(100vw-4rem))] items-start gap-2 p-3 shadow-lg">
      <p
        role={isError ? 'alert' : 'status'}
        className={`min-w-0 break-words text-xs leading-relaxed ${
          isError ? 'text-amber-700 dark:text-amber-400' : 'text-muted'
        }`}
      >
        {message}
      </p>
      <button
        type="button"
        aria-label="녹음 알림 닫기"
        onClick={() => setDismissed(true)}
        className="ui-icon-button -my-1 -mr-1 h-7 w-7 min-h-7 p-1"
      >
        <Icon name="close" className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

/** A secondary recording action, placed alongside start/stop and meeting end. */
export default function MeetingActions({
  wsConnected,
  audioPrep,
  onDownloadAudio,
  onExport,
  onImportFile,
  onClearMessages,
}: Props) {
  const preparing = audioPrep?.pending ?? false

  return (
    <>
      {onImportFile && (
        <button
          type="button"
          onClick={onImportFile}
          disabled={!wsConnected}
          aria-label="파일 올리기"
          title="텍스트(txt·md·srt·vtt)나 오디오 파일을 대화로 등록합니다"
          className="ui-button min-h-11 w-full justify-start gap-2"
        >
          <Icon name="upload" className="h-4 w-4" />
          <span>파일 올리기</span>
        </button>
      )}
      {onClearMessages && (
        <button
          type="button"
          onClick={onClearMessages}
          disabled={!wsConnected}
          aria-label="대화 비우기"
          title="이 회의의 대화와 요약을 모두 지웁니다 (제목·녹음은 남습니다)"
          className="ui-button min-h-11 w-full justify-start gap-2"
        >
          <Icon name="trash" className="h-4 w-4" />
          <span>대화 비우기</span>
        </button>
      )}
      <button
        type="button"
        onClick={onDownloadAudio}
        disabled={!wsConnected || preparing}
        aria-label="녹음 다운로드"
        aria-busy={preparing}
        title={preparing ? '녹음 파일 준비 중' : '녹음 다운로드'}
        className="ui-button min-h-11 w-full justify-start gap-2"
      >
        <Icon
          name={preparing ? 'loader' : 'download'}
          className={`h-4 w-4 ${preparing ? 'animate-spin' : ''}`}
        />
        <span>{preparing ? '파일 준비 중…' : '녹음 다운로드'}</span>
      </button>
      {onExport && (
        <button
          type="button"
          onClick={onExport}
          aria-label="회의록 내보내기"
          title="요약·회의 페이지·대화를 Markdown 파일이나 Notion에 저장합니다"
          className="ui-button min-h-11 w-full justify-start gap-2"
        >
          <Icon name="summary" className="h-4 w-4" />
          <span>회의록 내보내기</span>
        </button>
      )}
    </>
  )
}
