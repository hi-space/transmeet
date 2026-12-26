import type { usePanelResize } from '@/hooks/usePanelResize'

/** 패널 사이 틈에 놓는 손잡이. 끌거나 방향키로 폭을 바꾸고, 두 번 누르면 기본 폭으로 돌아간다. */
export default function PanelResizer({
  label,
  side,
  panel,
}: {
  label: string
  side: 'left' | 'right'
  panel: ReturnType<typeof usePanelResize>
}) {
  return (
    <div
      role="separator"
      aria-label={label}
      aria-orientation="vertical"
      aria-valuemin={panel.minWidth}
      aria-valuemax={panel.maxWidth}
      aria-valuenow={panel.width}
      tabIndex={0}
      title="끌어서 너비 조절, 두 번 누르면 기본 너비"
      onPointerDown={panel.handlePointerDown}
      onKeyDown={panel.handleKeyDown}
      onDoubleClick={panel.reset}
      className={`group absolute inset-y-0 z-10 hidden w-3 cursor-col-resize touch-none items-center justify-center sm:flex ${side === 'right' ? '-right-3' : '-left-3'}`}
    >
      <span
        aria-hidden="true"
        className="h-10 w-1 rounded-full bg-accent-300 transition-[height,background-color] group-hover:h-20 group-hover:bg-accent-500 group-focus-visible:h-20 group-focus-visible:bg-accent-500 dark:bg-accent-700"
      />
    </div>
  )
}
