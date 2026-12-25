'use client'

import { useId, type ReactNode, type RefObject } from 'react'
import Dialog from '@/components/ui/Dialog'
import Icon from '@/components/ui/Icon'

export default function MeetingInfoDialog({
  title,
  onClose,
  initialFocusRef,
  children,
}: {
  title: string
  onClose: () => void
  initialFocusRef?: RefObject<HTMLElement>
  children: ReactNode
}) {
  const id = useId()
  return (
    <Dialog labelledBy={id} onClose={onClose} initialFocusRef={initialFocusRef}>
      <div className="ui-panel-header">
        <h2 id={id} className="meeting-info-title">
          {title}
        </h2>
        <button type="button" aria-label="닫기" className="ui-icon-button" onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <div className="scrollbar-thin min-h-0 space-y-4 overflow-y-auto overscroll-contain p-4">
        {children}
      </div>
    </Dialog>
  )
}
