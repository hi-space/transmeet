'use client'

import { useSyncExternalStore } from 'react'
import { usePanelResize } from '@/hooks/usePanelResize'

const clamp = (value: number, min: number, max: number) =>
  Math.round(Math.min(max, Math.max(min, value)))

function subscribe(update: () => void) {
  window.addEventListener('resize', update)
  return () => window.removeEventListener('resize', update)
}

/** 보관함 양쪽 패널의 폭. 직접 조절하기 전에는 창 폭을 따라간다. */
export function useArchivePanels() {
  const viewport = useSyncExternalStore(
    subscribe,
    () => window.innerWidth,
    () => 1440
  )
  // 두 패널을 끝까지 넓혀도 가운데 카드가 읽을 만한 폭으로 남는다.
  const filters = usePanelResize({
    storageKey: 'transmeet-archive-filters-width',
    defaultWidth:
      viewport >= 1280 ? clamp(viewport * 0.18, 240, 416) : clamp(viewport * 0.22, 208, 272),
    minWidth: 200,
    maxWidth: clamp(viewport * 0.3, 208, 560),
    edge: 'right',
  })
  const overview = usePanelResize({
    storageKey: 'transmeet-archive-overview-width',
    defaultWidth: clamp(viewport * 0.26, 336, 672),
    minWidth: 280,
    maxWidth: clamp(viewport * 0.4, 336, 860),
    edge: 'left',
  })
  return { filters, overview }
}
