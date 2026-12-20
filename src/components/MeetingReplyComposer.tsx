'use client'

import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react'
import CopyButton from '@/components/CopyButton'
import Icon from '@/components/ui/Icon'
import { copyText } from '@/lib/clipboard'
import { translateOnDevice } from '@/lib/deviceTranslation'
import type { MeetingReplyMessage, ReplyChoice } from '@/lib/websocket'

const COMMON_REPLIES: ReplyChoice[] = [
  { ko: '잠시 확인할게요', en: 'Give me a moment to check.' },
  { ko: '좀 더 설명해 주세요', en: 'Could you tell me a little more about that?' },
  { ko: '다음 일정 잡기', en: 'When would be a good time for our next meeting?' },
]

interface Props {
  deviceTranslation: boolean
  utterance: string
  connected: boolean
  visible: boolean
  onRequest: (id: string, utterance: string, intent: string) => boolean
  streamHandlerRef: Ref<(message: MeetingReplyMessage) => void>
}

export default function MeetingReplyComposer({
  deviceTranslation,
  utterance,
  connected,
  visible,
  onRequest,
  streamHandlerRef,
}: Props) {
  const [korean, setKorean] = useState('')
  const [draftContext, setDraftContext] = useState('')
  const [editedEnglish, setEditedEnglish] = useState<string | null>(null)
  const [composing, setComposing] = useState(false)
  const [useAi, setUseAi] = useState(false)
  const direct = deviceTranslation && !useAi
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const intent = korean.trim()
  // Pin the other person's turn as soon as the user begins their own reply.
  const context = intent ? draftContext : utterance
  const query = useMemo(() => ({ context, intent, direct }), [context, intent, direct])
  const [expedite, setExpedite] = useState<{ query: typeof query } | null>(null)
  const [response, setResponse] = useState<{
    query: typeof query
    id: string
    phase: 'pending' | 'partial' | 'done' | 'error'
    text?: string
    choices?: ReplyChoice[]
  } | null>(null)
  const result = response?.query === query ? response : null
  const enabled =
    visible &&
    (direct ? !!intent : connected) &&
    !composing &&
    editedEnglish === null &&
    result?.phase !== 'done' &&
    !!(context || intent)

  useEffect(() => {
    if (!enabled) return
    const id = crypto.randomUUID()
    let cancelled = false
    let deadline: ReturnType<typeof setTimeout>
    const start = setTimeout(
      () => {
        if (query.direct) {
          setResponse({ id, query, phase: 'pending' })
          void translateOnDevice(query.intent, 'ko', 'en')
            .then((text) => {
              if (!cancelled) setResponse({ id, query, phase: 'done', text })
            })
            .catch(() => {
              if (!cancelled) setResponse({ id, query, phase: 'error' })
            })
          return
        }
        const sent = onRequest(id, query.context, query.intent)
        setResponse({ id, query, phase: sent ? 'pending' : 'error' })
        if (sent)
          deadline = setTimeout(() => {
            setResponse((current) =>
              current?.id === id && current.phase !== 'done'
                ? { id, query, phase: 'error' }
                : current
            )
          }, 22000)
      },
      expedite?.query === query ? 0 : query.direct ? 180 : intent ? 650 : 350
    )
    return () => {
      cancelled = true
      clearTimeout(start)
      clearTimeout(deadline)
    }
  }, [enabled, query, expedite, intent, onRequest])

  useImperativeHandle(
    streamHandlerRef,
    () => (message) => {
      setResponse((current) => {
        if (
          current?.id !== message.messageId ||
          current.phase === 'done' ||
          current.phase === 'error'
        )
          return current
        return { id: current.id, query: current.query, ...message }
      })
    },
    []
  )

  function editIntent(text: string) {
    if (!intent) setDraftContext(utterance)
    setKorean(text)
    setEditedEnglish(null)
  }

  function selectReply(choice: ReplyChoice) {
    setDraftContext(utterance)
    setKorean(choice.ko)
    setEditedEnglish(choice.en)
  }

  const english = editedEnglish ?? (intent ? result?.text : undefined)
  const editable = editedEnglish !== null || result?.phase === 'done'
  const busy = result?.phase === 'pending' || result?.phase === 'partial'
  const canRequest = (direct || connected) && !!intent && !composing && !busy && !editable
  const choices = result?.choices?.length ? result.choices : COMMON_REPLIES
  const status =
    !direct && !connected && intent && editedEnglish === null
      ? '서버에 연결되면 답변을 준비합니다.'
      : result?.phase === 'error' && editedEnglish === null
        ? '답변을 준비하지 못했습니다.'
        : busy && editedEnglish === null
          ? intent
            ? '영어 답변 작성 중…'
            : '방금 발언에 맞는 답변 준비 중…'
          : ''

  return (
    <section aria-label="영어로 답하기" className="border-t border-subtle bg-panel px-3 py-2.5">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <label htmlFor="meeting-reply-input" className="text-xs font-semibold text-ink">
          영어로 답하기
        </label>
        {deviceTranslation && (
          <button
            type="button"
            aria-pressed={useAi}
            className="ui-button px-2 text-xs"
            title="상대 발언과 키워드를 서버로 보내 답변을 추천받습니다"
            onClick={() => {
              setUseAi(!useAi)
              setEditedEnglish(null)
            }}
          >
            {useAi ? 'AI 추천 켜짐' : 'AI 답변 추천'}
          </button>
        )}
        {korean && (
          <button
            type="button"
            className="ui-button px-2 text-xs"
            onClick={() => {
              editIntent('')
              inputRef.current?.focus()
            }}
          >
            <Icon name="plus" className="h-3.5 w-3.5" />새 답변
          </button>
        )}
      </div>
      {!intent && (
        <div
          role="group"
          aria-label={result?.choices?.length ? '상대 발언에 맞는 답변' : '자주 쓰는 표현'}
          className="mb-2 flex flex-wrap gap-1"
        >
          {choices.map((choice) => (
            <button
              key={choice.ko + choice.en}
              type="button"
              onClick={() => selectReply(choice)}
              className="ui-button ui-button-tinted max-w-full whitespace-normal break-words px-2 text-left text-xs"
            >
              {choice.ko}
            </button>
          ))}
        </div>
      )}
      <div className="flex items-end gap-2">
        <textarea
          ref={inputRef}
          id="meeting-reply-input"
          lang="ko"
          rows={1}
          maxLength={2000}
          placeholder={
            direct
              ? '한국어를 입력하면 기기에서 영어로 번역합니다'
              : '내 뜻을 키워드로 · 예: 금요일 오후 가능'
          }
          value={korean}
          onChange={(event) => editIntent(event.target.value)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              if (canRequest) setExpedite({ query })
            }
          }}
          className="ui-input min-w-0 flex-1 resize-none"
        />
        {!!intent && (
          <button
            type="button"
            onClick={() => setExpedite({ query })}
            disabled={!canRequest}
            title="Enter로 바로 작성 · Shift + Enter로 줄바꿈"
            className="ui-button ui-button-tinted shrink-0"
          >
            {result?.phase === 'error' ? '다시 시도' : '작성'}
          </button>
        )}
      </div>
      <div role="status" className="text-xs text-muted">
        {status}
        {!intent && result?.phase === 'error' && connected && (
          <button
            type="button"
            onClick={() => setExpedite({ query })}
            className="ui-button px-2 text-xs"
          >
            다시 시도
          </button>
        )}
      </div>
      {english !== undefined && (
        <div className="mt-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <label
              htmlFor="meeting-reply-english"
              className="text-xs font-medium text-accent-700 dark:text-accent-300"
            >
              내가 말할 영어
            </label>
            <CopyButton
              label="복사"
              title="영어 답변 복사"
              disabled={!editable || !english.trim()}
              onCopy={() => copyText(english)}
            />
          </div>
          <textarea
            id="meeting-reply-english"
            lang="en"
            rows={2}
            value={english}
            readOnly={!editable}
            onChange={(event) => setEditedEnglish(event.target.value)}
            className="ui-input resize-none leading-relaxed"
          />
        </div>
      )}
    </section>
  )
}
