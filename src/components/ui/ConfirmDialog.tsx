'use client'

import { useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import Dialog from '@/components/ui/Dialog'

interface Props {
  title: string
  description?: string
  confirmLabel: string
  onConfirm: () => void
  onClose: () => void
}

/** 브라우저 기본 확인 창 대신 쓴다. 실수로 Enter 를 눌러도 실행되지 않게 취소에 먼저 초점을 둔다. */
export default function ConfirmDialog({
  title,
  description,
  confirmLabel,
  onConfirm,
  onClose,
}: Props) {
  const titleId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)

  // body 에 그려야 부른 곳의 여백 규칙(space-y 등)이 가운데 정렬을 깨지 않는다.
  return createPortal(
    <Dialog
      labelledBy={titleId}
      onClose={onClose}
      initialFocusRef={cancelRef}
      className="sm:max-w-sm"
    >
      <div className="space-y-2 px-5 pt-5">
        <h2
          id={titleId}
          className="break-keep text-base [overflow-wrap:anywhere] font-semibold text-ink"
        >
          {title}
        </h2>
        {description && (
          <p className="break-keep text-sm leading-relaxed text-muted">{description}</p>
        )}
      </div>
      <div className="flex justify-end gap-2 px-5 pt-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        <button
          ref={cancelRef}
          type="button"
          className="ui-button ui-button-secondary min-h-11 px-4 text-sm"
          onClick={onClose}
        >
          취소
        </button>
        <button
          type="button"
          className="ui-button ui-button-danger min-h-11 px-4 text-sm"
          onClick={() => {
            onClose()
            onConfirm()
          }}
        >
          {confirmLabel}
        </button>
      </div>
    </Dialog>,
    document.body
  )
}
