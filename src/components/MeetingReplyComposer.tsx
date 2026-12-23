'use client'

import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react'
import CopyButton from '@/components/CopyButton'
import Icon from '@/components/ui/Icon'
import Switch from '@/components/ui/Switch'
import { useReplyResult } from '@/hooks/useReplyResult'
import { copyText } from '@/lib/clipboard'
import type { DeviceModel } from '@/lib/localTranslationModels'
import { releaseDeviceTranslation, translateWhileTyping } from '@/lib/deviceTranslation'
import { suggestionDelay } from '@/lib/replyTiming'
import {
  REPLY_TRANSLATION_PREFIX,
  type MeetingReplyMessage,
  type ReplyChoice,
} from '@/lib/websocket'

interface Props {
  deviceTranslation: boolean
  deviceModel: DeviceModel
  utterance: string
  connected: boolean
  visible: boolean
  onRequest: (id: string, utterance: string, intent: string) => boolean
  onTranslate: (id: string, text: string) => boolean
  streamHandlerRef: Ref<(message: MeetingReplyMessage) => void>
}

interface Reply {
  text: string
  ai: boolean
}

interface OutputProps {
  ai?: boolean
  text: string
  editable: boolean
  stale: boolean
  status: string
  failed: boolean
  onRetry: () => void
  onEdit: (text: string) => void
  onCopied: () => void
}

function ReplyOutput({
  ai,
  text,
  editable,
  stale,
  status,
  failed,
  onRetry,
  onEdit,
  onCopied,
}: OutputProps) {
  const label = ai ? '제안 답변' : '일반 번역'
  return (
    <div role="group" aria-label={label} className="flex h-full min-h-0 items-start gap-1.5">
      <div className="relative h-full min-w-0 flex-1">
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-2 top-2 text-xs font-medium text-muted"
        >
          {ai ? '제안' : '번역'}
        </span>
        <textarea
          id="meeting-reply-english"
          aria-label={label}
          lang="en"
          rows={2}
          value={text}
          placeholder={status}
          readOnly={!editable}
          tabIndex={editable ? 0 : -1}
          onChange={(event) => onEdit(event.target.value)}
          className={`ui-input block h-full resize-none py-1 pl-10 leading-snug ${stale ? 'text-muted' : ''}`}
        />
      </div>
      <div className="flex w-16 shrink-0 flex-col items-center">
        {editable && (
          <CopyButton
            compact
            label="복사"
            title={label + ' 복사'}
            disabled={!text.trim()}
            onCopy={async () => {
              await copyText(text)
              onCopied()
            }}
          />
        )}
        {failed ? (
          <button
            type="button"
            onClick={onRetry}
            aria-label="다시 시도"
            title="다시 시도"
            className="ui-icon-button"
          >
            <Icon name="refresh" />
          </button>
        ) : status && text ? (
          <Icon name="loader" className="mt-2 h-4 w-4 animate-spin text-muted" />
        ) : null}
      </div>
      <span role="status" className="sr-only">
        {status && label + ' ' + status}
      </span>
    </div>
  )
}

export default function MeetingReplyComposer({
  deviceTranslation,
  deviceModel,
  utterance,
  connected,
  visible,
  onRequest,
  onTranslate,
  streamHandlerRef,
}: Props) {
  // 이 회의에서만 끈다. 입력칸 자체는 설정에서 켜고 끈다
  const [suggesting, setSuggesting] = useState(true)
  const [korean, setKorean] = useState('')
  const [draftContext, setDraftContext] = useState('')
  // 직접 고쳤거나 복사한 문장은 뒤늦게 온 결과로 바꾸지 않는다
  const [pinned, setPinned] = useState<Reply | null>(null)
  const [previous, setPrevious] = useState<Reply | null>(null)
  const [focused, setFocused] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const intent = korean.trim()
  const context = intent ? draftContext : utterance

  // 첫 글자부터 바로 번역되도록 입력 전에 언어팩을 열어 둔다
  const packInUse = deviceTranslation && deviceModel === 'bergamot'
  useEffect(() => {
    void translateWhileTyping('안녕하세요.').catch(() => {})
    return () => {
      if (!packInUse) releaseDeviceTranslation('bergamot')
    }
  }, [packInUse])

  // 1) 쓰는 동안: 기기의 언어팩으로 바로 번역한다
  const fallbackModel = deviceTranslation ? deviceModel : undefined
  const translateDraft = useMemo(
    () =>
      !intent || pinned
        ? null
        : (_id: string, signal: AbortSignal) => translateWhileTyping(intent, fallbackModel, signal),
    [intent, pinned, fallbackModel]
  )
  const draft = useReplyResult(translateDraft, visible, 30)
  const draftFailed = draft.result?.phase === 'error'
  // 2) 문장이 어느 정도 완성되면 제안으로 바꾼다. 제안을 끄면 1)로 끝나고,
  //    언어팩을 못 쓰는 브라우저에서만 서버 번역으로 대신한다
  const needsServer = draftFailed && !deviceTranslation
  const requestFinal = useMemo(() => {
    if (pinned) return null
    if (suggesting) return context || intent ? (id: string) => onRequest(id, context, intent) : null
    return intent && needsServer ? (id: string) => onTranslate(id, intent) : null
  }, [suggesting, context, intent, pinned, needsServer, onRequest, onTranslate])
  // 한글은 마지막 글자가 조합 중인 채로 멈추는 일이 많아, 조합이 끝나기를 기다리지 않는다
  const final = useReplyResult(
    requestFinal,
    visible && connected,
    suggesting ? suggestionDelay(intent) : 250,
    suggesting ? '' : REPLY_TRANSLATION_PREFIX
  )
  const { receive } = final
  useImperativeHandle(streamHandlerRef, () => receive, [receive])

  const choices = final.result?.choices ?? []
  const finalFailed = final.result?.phase === 'error'
  const finalText = final.result?.text
  const draftText = draft.result?.text
  // 완성된 제안 > 언어팩 번역 > 쓰는 중인 제안. 번역이 보이면 제안은 다 됐을 때 한 번에 바꾼다
  const current: Reply | null =
    pinned ??
    (final.result?.phase === 'done' && finalText
      ? { text: finalText, ai: suggesting }
      : draftText
        ? { text: draftText, ai: false }
        : finalText
          ? { text: finalText, ai: suggesting }
          : null)
  const waiting = !pinned && requestFinal !== null && final.result?.phase !== 'done'
  const failed = !pinned && (requestFinal ? finalFailed : draftFailed)
  const shown = current ?? (failed ? null : previous)

  function editIntent(text: string) {
    if (!intent) setDraftContext(utterance)
    setPrevious(text.trim() && intent ? shown : null)
    setKorean(text)
    setPinned(null)
  }

  function selectReply(choice: ReplyChoice) {
    editIntent(choice.ko)
    setPinned({ text: choice.en, ai: true })
  }

  const showOutputs = Boolean(
    intent || focused || choices.length || finalFailed || final.result?.phase === 'pending'
  )
  return (
    <section
      aria-label="영어로 답하기"
      className="border-t border-subtle bg-panel px-3 py-2"
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}
    >
      {showOutputs && (
        <div className="mb-1 h-20 min-w-0">
          {intent ? (
            <ReplyOutput
              ai={shown?.ai ?? suggesting}
              text={shown?.text ?? ''}
              editable={
                current !== null && (pinned !== null || !waiting || current.text === draftText)
              }
              stale={current === null || (waiting && !failed)}
              failed={failed}
              status={
                failed
                  ? suggesting
                    ? '제안을 준비하지 못했습니다.'
                    : '번역에 실패했습니다.'
                  : current && !waiting
                    ? ''
                    : requestFinal && !connected
                      ? '서버 연결 대기 중…'
                      : suggesting
                        ? '제안 작성 중…'
                        : '번역 중…'
              }
              onRetry={requestFinal ? final.runNow : draft.runNow}
              onEdit={(text) => setPinned({ text, ai: shown?.ai ?? false })}
              onCopied={() => setPinned(current)}
            />
          ) : choices.length > 0 ? (
            <div
              role="group"
              aria-label="상대 발언에 맞는 답변"
              className="flex h-full flex-wrap content-start gap-1 overflow-y-auto"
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
          ) : suggesting && (finalFailed || final.result?.phase === 'pending') ? (
            <div role="status" className="flex h-full items-end gap-2 text-xs text-muted">
              {finalFailed ? '답변을 준비하지 못했습니다.' : '방금 발언에 맞는 답변 준비 중…'}
              {finalFailed && connected && (
                <button type="button" onClick={final.runNow} className="ui-button px-2">
                  다시 시도
                </button>
              )}
            </div>
          ) : null}
        </div>
      )}
      <div className="flex h-11 items-center gap-1.5">
        <div className="relative h-full min-w-0 flex-1">
          <textarea
            ref={inputRef}
            id="meeting-reply-input"
            aria-label="영어로 답하기"
            lang="ko"
            rows={1}
            maxLength={2000}
            placeholder={suggesting ? '한국어 문장이나 키워드 입력' : '한국어 입력'}
            value={korean}
            onChange={(event) => editIntent(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.nativeEvent.isComposing ||
                event.keyCode === 229 ||
                event.key !== 'Enter' ||
                event.shiftKey
              )
                return
              event.preventDefault()
              if (intent && (!final.result || finalFailed)) final.runNow()
            }}
            className="ui-input block h-full resize-none pr-11"
          />
          {korean && (
            <button
              type="button"
              aria-label="새 답변"
              title="새 답변"
              className="ui-icon-button absolute inset-y-0 right-0"
              onClick={() => {
                editIntent('')
                inputRef.current?.focus()
              }}
            >
              <Icon name="close" />
            </button>
          )}
        </div>
        <label
          className="flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap text-xs font-medium text-muted"
          title="답변 제안 · 켜면 상대 발언과 키워드를 서버로 보냅니다"
        >
          제안 <Switch label="답변 제안" checked={suggesting} onChange={setSuggesting} />
        </label>
      </div>
    </section>
  )
}
