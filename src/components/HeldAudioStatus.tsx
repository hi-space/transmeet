'use client'

import type { HeldAudio } from '@/hooks/useWebSocket'

interface Props {
  held: HeldAudio
  connected: boolean
  /** 자동 재연결을 멈춘 상태에서만 준다 */
  onRetry?: () => void
}

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/** 서버와 끊긴 동안 받아쓰기가 멈췄고, 녹음은 이 기기에 남아 있음을 알린다. */
export default function HeldAudioStatus({ held, connected, onRetry }: Props) {
  return (
    <div className="ui-surface pointer-events-auto max-w-[min(24rem,calc(100vw-4rem))] space-y-1 px-3 py-2 text-xs leading-relaxed shadow-lg">
      <p role="status" aria-live="polite" className="font-medium text-ink">
        {connected
          ? held.ms > 0
            ? '끊긴 동안의 녹음을 보내고 있습니다.'
            : '끊긴 동안의 녹음 일부를 저장하지 못했습니다.'
          : onRetry
            ? '서버에 다시 연결하지 못했습니다.'
            : '연결이 끊겨 받아쓰기가 멈췄습니다. 다시 연결하는 중입니다.'}
      </p>
      {held.ms > 0 && (
        <p className="text-muted">
          {connected
            ? `남은 녹음 ${duration(held.ms)}`
            : `녹음은 이 기기에 보관 중입니다 (${duration(held.ms)}). 이 탭을 닫지 마세요.`}
        </p>
      )}
      {held.overflowed && (
        <p className="text-amber-700 dark:text-amber-400">
          30분까지만 보관할 수 있어 그 뒤의 녹음은 저장되지 않았습니다.
        </p>
      )}
      {held.error && <p className="text-amber-700 dark:text-amber-400">{held.error}</p>}
      {onRetry && (
        <button type="button" className="ui-button ui-button-tinted min-h-11" onClick={onRetry}>
          다시 연결
        </button>
      )}
    </div>
  )
}
