import Icon from '@/components/ui/Icon'
import { noteText } from '@/lib/notes'
import type { Message } from '@/types/meeting'

interface Props {
  note: Message
  time: string
  /** 글자를 키운 화면은 상대에게 보여 주는 용도라 메모 내용을 가린다 */
  hideText: boolean
  highlighted: boolean
  onOpen?: (id: string) => void
}

/** 대화 흐름에서 메모를 남긴 자리. 누르면 내 메모 탭의 해당 메모로 간다. */
export default function NoteMarker({ note, time, hideText, highlighted, onOpen }: Props) {
  return (
    <button
      type="button"
      data-message-id={note.id}
      onClick={() => onOpen?.(note.id)}
      aria-label={hideText ? `${time} 내 메모 열기` : `${time} 내 메모 열기: ${noteText(note)}`}
      className={`note-marker ${hideText ? 'w-auto' : 'w-full'} ${highlighted ? 'message-highlight' : ''}`}
    >
      <Icon name="notes" className="mt-0.5 h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />
      {hideText ? (
        <span>내 메모</span>
      ) : (
        <span className="line-clamp-3 min-w-0 flex-1 whitespace-pre-wrap break-words text-ink">
          {noteText(note)}
        </span>
      )}
      <time dateTime={note.timestamp} className="shrink-0 tabular-nums text-muted">
        {time}
      </time>
    </button>
  )
}
