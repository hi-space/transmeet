'use client'

import { useEffect, useState, type MutableRefObject, type RefObject } from 'react'

/** 메모 ↔ 대화를 오갈 때 대상 카드로 스크롤하고 잠깐 강조한다. */
export function useMessageJump(
  containerRef: RefObject<HTMLElement>,
  followLatest: MutableRefObject<boolean>,
  jumpToId: string | null | undefined,
  isVisible: boolean,
  onDone?: () => void
): string | null {
  const [highlighted, setHighlighted] = useState<string | null>(null)

  useEffect(() => {
    if (!jumpToId || !isVisible) return
    const target = containerRef.current?.querySelector(
      `[data-message-id="${CSS.escape(jumpToId)}"]`
    )
    if (target) {
      // 새 발언이 들어와도 보고 있던 자리에서 끌려 내려가지 않게 한다.
      followLatest.current = false
      target.scrollIntoView({ block: 'center' })
      setHighlighted(jumpToId)
    }
    onDone?.()
  }, [jumpToId, isVisible, containerRef, followLatest, onDone])

  useEffect(() => {
    if (!highlighted) return
    const timer = setTimeout(() => setHighlighted(null), 2000)
    return () => clearTimeout(timer)
  }, [highlighted])

  return highlighted
}
