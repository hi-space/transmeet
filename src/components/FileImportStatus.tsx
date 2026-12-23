'use client'

import Icon from '@/components/ui/Icon'
import type { FileImportState } from '@/hooks/useFileImport'

function statusText(item: FileImportState): string {
  switch (item.phase) {
    case 'uploading':
      return '파일 올리는 중…'
    case 'reading':
      return '내용 읽는 중…'
    case 'transcribing':
      return '오디오 받아쓰는 중… (길이에 따라 몇 분 걸립니다)'
    case 'translating':
      return item.total ? `대화로 등록 중… ${item.done ?? 0}/${item.total}` : '대화로 등록 중…'
    case 'done':
      return item.done ? `${item.done}개 발화를 등록했습니다` : '등록할 말소리가 없었습니다'
    case 'error':
      return item.message ?? '파일을 가져오지 못했습니다'
  }
}

interface Props {
  items: FileImportState[]
  onDismiss: (importId: string) => void
}

/** 녹음 조작 옆에 뜨는 파일 가져오기 진행 표시. 끝난 건은 닫을 수 있다. */
export default function FileImportStatus({ items, onDismiss }: Props) {
  if (items.length === 0) return null
  return (
    <>
      {items.map((item) => {
        const finished = item.phase === 'done' || item.phase === 'error'
        const isError = item.phase === 'error'
        return (
          <div
            key={item.importId}
            className="ui-surface pointer-events-auto flex max-w-[min(24rem,calc(100vw-4rem))] items-start gap-2 p-3 shadow-lg"
          >
            <Icon
              name={finished ? (isError ? 'close' : 'check') : 'loader'}
              className={`mt-0.5 h-3.5 w-3.5 ${finished ? '' : 'animate-spin'} ${
                isError ? 'text-amber-700 dark:text-amber-400' : 'text-muted'
              }`}
            />
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-medium text-ink" title={item.fileName}>
                {item.fileName}
              </p>
              <p
                role={isError ? 'alert' : 'status'}
                aria-live="polite"
                className={`break-words text-xs leading-relaxed ${
                  isError ? 'text-amber-700 dark:text-amber-400' : 'text-muted'
                }`}
              >
                {statusText(item)}
              </p>
            </div>
            {finished && (
              <button
                type="button"
                aria-label="가져오기 알림 닫기"
                onClick={() => onDismiss(item.importId)}
                className="ui-icon-button -my-1 -mr-1 h-7 w-7 min-h-7 p-1"
              >
                <Icon name="close" className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )
      })}
    </>
  )
}
