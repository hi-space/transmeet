'use client'

import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkLineBreaks from '@/lib/remarkLineBreaks'
import { Message } from '@/types/meeting'
import Icon from '@/components/ui/Icon'
import { useMessageJump } from '@/hooks/useMessageJump'
import { anchorSnippet, isNote, noteAnchor, noteText } from '@/lib/notes'

function formatTime(iso: string) {
  return new Date(iso).toLocaleTimeString('ko-KR', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

interface NoteAction {
  id: string
  kind: 'edit' | 'delete'
  text: string
  busy: boolean
  failed: boolean
}

interface Props {
  messages: Message[]
  isVisible?: boolean
  playingMessageId?: string | null
  isMessageLoading?: boolean
  onPlayMessage?: (id: string, text: string) => void
  onStopMessage?: () => void
  onRetryNote?: (message: Message) => void
  onEditNote: (message: Message, text: string) => Promise<boolean>
  onDeleteNote: (message: Message) => Promise<boolean>
  /** 대화 화면을 끈 설정에서는 없다 — 그때 나온 말은 글로만 보인다 */
  onOpenUtterance?: (id: string) => void
  jumpToId?: string | null
  onJumpDone?: () => void
  onTranslateMessage?: (
    id: string,
    text: string,
    speaker: string,
    detectedLanguage?: 'ko' | 'en'
  ) => void
}

export default function NotesArea({
  messages,
  isVisible = true,
  playingMessageId,
  isMessageLoading,
  onPlayMessage,
  onStopMessage,
  onRetryNote,
  onEditNote,
  onDeleteNote,
  onOpenUtterance,
  jumpToId,
  onJumpDone,
  onTranslateMessage,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const myMessages = messages.filter(isNote)
  const last = myMessages.at(-1)
  const highlightedId = useMessageJump(containerRef, followLatest, jumpToId, isVisible, onJumpDone)
  const [action, setAction] = useState<NoteAction | null>(null)

  const runAction = async (message: Message) => {
    if (!action || action.busy) return
    const text = action.text.trim()
    if (action.kind === 'edit' && (!text || text === noteText(message))) {
      if (text) setAction(null)
      return
    }
    setAction({ ...action, busy: true, failed: false })
    const ok =
      action.kind === 'edit' ? await onEditNote(message, text) : await onDeleteNote(message)
    // 처리하는 동안 다른 카드를 열었으면 그쪽 상태를 건드리지 않는다.
    setAction((current) =>
      current?.id !== message.id ? current : ok ? null : { ...current, busy: false, failed: true }
    )
  }
  const streamingQa = myMessages.find(
    (message) => message.qaStreamPhase === 'streaming'
  )?.qaResponse

  useEffect(() => {
    if (!isVisible) return
    const frame = requestAnimationFrame(() => {
      if (containerRef.current && followLatest.current)
        containerRef.current.scrollTop = containerRef.current.scrollHeight
    })
    return () => cancelAnimationFrame(frame)
  }, [isVisible, myMessages.length, last?.original, last?.translation, streamingQa])

  if (!myMessages.length) {
    return (
      <div className="scrollbar-thin flex min-h-0 flex-1 overflow-y-auto">
        <div className="m-auto flex w-full shrink-0 flex-col items-center gap-2 p-5 text-center text-muted">
          <div className="ui-empty-icon">
            <Icon name="notes" className="h-6 w-6" />
          </div>
          <p className="text-sm font-medium text-ink">아직 남긴 메모가 없습니다</p>
          <p className="text-xs">메모는 그때 나온 말 옆에 붙고, 요약에는 들어가지 않습니다</p>
        </div>
      </div>
    )
  }

  return (
    <div
      ref={containerRef}
      className="scrollbar-thin min-h-0 flex-1 space-y-3 overflow-y-auto bg-subtle p-3"
      onScroll={(event) => {
        const element = event.currentTarget
        followLatest.current = element.scrollHeight - element.scrollTop - element.clientHeight < 200
      }}
    >
      {myMessages.map((message) => {
        const playing = playingMessageId === message.id
        const translating = message.streamPhase === 'translating' || message.streamPhase === 'stt'
        const anchor = noteAnchor(messages, message.id)
        const current = action?.id === message.id ? action : null
        const editing = current?.kind === 'edit'
        const canChange = !translating && message.noteSaveState !== 'saving' && !current
        const start = (kind: NoteAction['kind']) =>
          setAction({ id: message.id, kind, text: noteText(message), busy: false, failed: false })
        return (
          <article
            key={message.id}
            data-message-id={message.id}
            className={`note-message border border-subtle bg-panel p-3.5 ${highlightedId === message.id ? 'message-highlight' : ''}`}
          >
            {anchor && (
              <NoteAnchor
                anchor={anchor}
                onOpen={onOpenUtterance && (() => onOpenUtterance(anchor.id))}
              />
            )}
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <time
                  dateTime={message.timestamp}
                  className="text-[0.6875rem] tabular-nums text-muted"
                >
                  {formatTime(message.timestamp)}
                </time>
                {message.editedAt && (
                  <span
                    className="text-[0.6875rem] text-muted"
                    title={`${formatTime(message.editedAt)}에 수정`}
                  >
                    수정됨
                  </span>
                )}
              </div>
              <div className="flex gap-0.5">
                {!message.noteOnly && onTranslateMessage && (
                  <button
                    type="button"
                    onClick={() =>
                      onTranslateMessage(
                        message.id,
                        message.translation,
                        message.speaker,
                        message.detectedLanguage
                      )
                    }
                    disabled={translating || !message.translation}
                    aria-label="내 메시지 다시 번역"
                    title="다시 번역"
                    className="ui-icon-button h-7 w-7 min-h-7 p-1"
                  >
                    <Icon
                      name={translating ? 'loader' : 'languages'}
                      className={`h-3.5 w-3.5 ${translating ? 'animate-spin' : ''}`}
                    />
                  </button>
                )}
                {!message.noteOnly && message.original && !translating && onPlayMessage && (
                  <button
                    type="button"
                    onClick={() =>
                      playing ? onStopMessage?.() : onPlayMessage(message.id, message.original)
                    }
                    aria-label={playing ? '음성 재생 중지' : '내 메시지 음성 재생'}
                    title={playing ? '음성 재생 중지' : '번역 음성 재생'}
                    className={`ui-icon-button h-7 w-7 min-h-7 p-1 ${playing ? 'text-red-500' : ''}`}
                  >
                    <Icon
                      name={playing ? (isMessageLoading ? 'loader' : 'stop') : 'volume'}
                      className={`h-3.5 w-3.5 ${playing && isMessageLoading ? 'animate-spin' : ''}`}
                    />
                  </button>
                )}
                {message.noteSaveState !== 'error' && (
                  <button
                    type="button"
                    onClick={() => start('edit')}
                    disabled={!canChange}
                    aria-label="메모 수정"
                    title="수정"
                    className="ui-icon-button h-7 w-7 min-h-7 p-1"
                  >
                    <Icon name="notes" className="h-3.5 w-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => start('delete')}
                  disabled={!canChange}
                  aria-label="메모 삭제"
                  title="삭제"
                  className="ui-icon-button h-7 w-7 min-h-7 p-1"
                >
                  <Icon name="trash" className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
            {editing ? (
              <textarea
                autoFocus
                aria-label="메모 내용 수정"
                value={current.text}
                maxLength={10000}
                rows={Math.min(8, current.text.split('\n').length + 1)}
                disabled={current.busy}
                onFocus={(event) => {
                  const end = event.currentTarget.value.length
                  event.currentTarget.setSelectionRange(end, end)
                }}
                onChange={(event) => setAction({ ...current, text: event.target.value })}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (event.key === 'Escape') setAction(null)
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault()
                    void runAction(message)
                  }
                }}
                className="ui-input block w-full resize-none p-2 text-sm leading-reading"
              />
            ) : (
              <p className="whitespace-pre-wrap break-words text-sm leading-reading text-ink">
                {noteText(message) || '번역 중…'}
              </p>
            )}
            {current && (
              <div className="mt-2 flex items-center justify-end gap-2 text-xs">
                <span
                  role={current.failed ? 'alert' : undefined}
                  className={`mr-auto min-w-0 ${current.failed ? 'text-red-600 dark:text-red-400' : 'text-muted'}`}
                >
                  {current.failed
                    ? `${editing ? '수정' : '삭제'}하지 못했습니다. 다시 시도해 주세요.`
                    : !editing
                      ? '이 메모를 지울까요?'
                      : message.noteOnly
                        ? ''
                        : '저장하면 영어 번역과 답변은 지워집니다'}
                </span>
                <button
                  type="button"
                  onClick={() => setAction(null)}
                  disabled={current.busy}
                  className="ui-button shrink-0"
                >
                  취소
                </button>
                <button
                  type="button"
                  autoFocus={!editing}
                  onClick={() => void runAction(message)}
                  disabled={current.busy || (editing && !current.text.trim())}
                  className={`ui-button shrink-0 ${editing ? 'ui-button-tinted' : 'text-red-600 dark:text-red-400'}`}
                >
                  {editing
                    ? current.busy
                      ? '저장 중…'
                      : '저장'
                    : current.busy
                      ? '지우는 중…'
                      : '지우기'}
                </button>
              </div>
            )}
            {!message.noteOnly && !editing && (
              <p className="mt-2 break-words text-sm leading-reading text-muted">
                {message.original}
                {translating && (
                  <span className="ml-0.5 inline-block h-3 w-0.5 animate-pulse bg-accent-500 align-middle" />
                )}
              </p>
            )}
            {message.noteSaveState === 'saving' && (
              <p role="status" className="mt-2 text-xs text-muted">
                저장 중…
              </p>
            )}
            {message.noteSaveState === 'error' && (
              <div
                role="alert"
                className="mt-2 flex items-center gap-2 text-xs text-red-600 dark:text-red-400"
              >
                <span>메모를 저장하지 못했습니다.</span>
                <button
                  type="button"
                  onClick={() => onRetryNote?.(message)}
                  className="min-h-11 underline"
                  aria-label="메모 저장 재시도"
                >
                  다시 저장
                </button>
              </div>
            )}
            {message.qaStreamPhase === 'streaming' && !message.qaResponse && (
              <p role="status" className="mt-2 text-xs text-muted">
                답변 작성 중…
              </p>
            )}
            {message.qaResponse && (
              <div
                className={`mt-3 rounded-lg border p-3 ${message.qaStreamPhase === 'error' ? 'border-red-200 bg-red-50 text-red-600 dark:border-red-900 dark:bg-red-500/10 dark:text-red-400' : 'border-subtle bg-subtle'}`}
              >
                <div className="prose max-w-none text-sm leading-reading dark:prose-invert [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
                  <ReactMarkdown remarkPlugins={[remarkGfm, remarkLineBreaks]}>
                    {message.qaResponse}
                  </ReactMarkdown>
                  {message.qaStreamPhase === 'streaming' && (
                    <span className="ml-0.5 inline-block h-3 w-0.5 animate-pulse bg-accent-500 align-middle" />
                  )}
                </div>
              </div>
            )}
          </article>
        )
      })}
      <div aria-hidden="true" className="h-24 lg:hidden" />
    </div>
  )
}

/** 메모를 남길 때 나온 말 한 줄. 누르면 대화의 그 자리로 간다. */
function NoteAnchor({ anchor, onOpen }: { anchor: Message; onOpen?: () => void }) {
  const time = formatTime(anchor.startedAt ?? anchor.timestamp)
  const snippet = anchorSnippet(anchor)
  const content = (
    <>
      <time className="shrink-0 tabular-nums">{time}</time>
      <span className="line-clamp-2 min-w-0 break-words">{snippet}</span>
    </>
  )
  const style = 'note-anchor mb-2.5 flex w-full items-start gap-2 text-left text-xs text-muted'
  return onOpen ? (
    <button
      type="button"
      onClick={onOpen}
      title="대화에서 보기"
      aria-label={`${time} 대화에서 보기: ${snippet}`}
      className={`${style} hover:text-ink`}
    >
      {content}
    </button>
  ) : (
    <div className={style}>{content}</div>
  )
}
