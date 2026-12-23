'use client'

import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react'
import CopyButton from '@/components/CopyButton'
import Icon from '@/components/ui/Icon'
import Switch from '@/components/ui/Switch'
import { useReplyResult } from '@/hooks/useReplyResult'
import { copyText } from '@/lib/clipboard'
import type { DeviceModel } from '@/lib/localTranslationModels'
import {
  releaseDeviceTranslation,
  translateOnDevice,
  translateWhileTyping,
} from '@/lib/deviceTranslation'
import {
  REPLY_TRANSLATION_PREFIX,
  type MeetingReplyMessage,
  type ReplyChoice,
} from '@/lib/websocket'

interface Props {
  deviceTranslation: boolean
  deviceModel: DeviceModel
  suggestions: { enabled: boolean; onChange: (enabled: boolean) => void }
  utterance: string
  connected: boolean
  visible: boolean
  onRequest: (id: string, utterance: string, intent: string) => boolean
  onTranslate: (id: string, text: string) => boolean
  streamHandlerRef: Ref<(message: MeetingReplyMessage) => void>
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
}

function ReplyOutput({ ai, text, editable, stale, status, failed, onRetry, onEdit }: OutputProps) {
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
          id={ai ? 'meeting-reply-ai' : 'meeting-reply-english'}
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
      <div className="flex w-16 shrink-0 justify-center">
        {failed ? (
          <button
            type="button"
            onClick={onRetry}
            aria-label={label + ' 다시 시도'}
            title="다시 시도"
            className="ui-icon-button"
          >
            <Icon name="refresh" />
          </button>
        ) : editable ? (
          <CopyButton
            compact
            label="복사"
            title={label + ' 복사'}
            disabled={!text.trim()}
            onCopy={() => copyText(text)}
          />
        ) : status && text ? (
          <Icon name="loader" className="mt-3 h-4 w-4 animate-spin text-muted" />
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
  suggestions,
  utterance,
  connected,
  visible,
  onRequest,
  onTranslate,
  streamHandlerRef,
}: Props) {
  const [korean, setKorean] = useState('')
  const [draftContext, setDraftContext] = useState('')
  const [editedTranslation, setEditedTranslation] = useState<string | null>(null)
  const [editedAi, setEditedAi] = useState<string | null>(null)
  const [previous, setPrevious] = useState({ translation: '', ai: '' })
  const [focused, setFocused] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const intent = korean.trim()
  const context = intent ? draftContext : utterance

  const translate = useMemo(
    () =>
      suggestions.enabled || !intent || editedTranslation !== null
        ? null
        : (id: string, signal: AbortSignal) =>
            deviceTranslation
              ? translateWhileTyping(intent, deviceModel, signal)
              : onTranslate(id, intent),
    [suggestions.enabled, intent, editedTranslation, deviceTranslation, deviceModel, onTranslate]
  )
  const prepare = useMemo(
    () =>
      !suggestions.enabled || !(context || intent) || editedAi !== null
        ? null
        : (id: string) => onRequest(id, context, intent),
    [suggestions.enabled, context, intent, editedAi, onRequest]
  )

  // 첫 글자부터 바로 번역되도록 입력 전에 언어팩을 열어 둔다
  const typingPack = deviceTranslation && !suggestions.enabled
  useEffect(() => {
    if (!typingPack) return
    void translateOnDevice('안녕하세요.', 'ko', 'en', 'bergamot').catch(() => {})
    return () => {
      if (deviceModel !== 'bergamot') releaseDeviceTranslation('bergamot')
    }
  }, [typingPack, deviceModel])

  // 한글은 마지막 글자가 조합 중인 채로 멈추는 일이 많아, 조합이 끝나기를 기다리지 않는다
  const translation = useReplyResult(
    translate,
    visible && (deviceTranslation || connected),
    deviceTranslation ? 30 : 250,
    REPLY_TRANSLATION_PREFIX
  )
  const ai = useReplyResult(prepare, visible && connected, 350)
  const { receive: receiveTranslation } = translation
  const { receive: receiveAi } = ai
  useImperativeHandle(
    streamHandlerRef,
    () => (message) => {
      if (message.messageId.startsWith(REPLY_TRANSLATION_PREFIX)) receiveTranslation(message)
      else receiveAi(message)
    },
    [receiveTranslation, receiveAi]
  )

  const literalText = editedTranslation ?? translation.result?.text
  const aiText = editedAi ?? ai.result?.text
  const choices = ai.result?.choices ?? []
  const literalFailed = translation.result?.phase === 'error'
  const aiFailed = ai.result?.phase === 'error'

  function editIntent(text: string) {
    if (!intent) setDraftContext(utterance)
    setPrevious(
      text.trim() && intent
        ? {
            translation: literalText ?? previous.translation,
            ai: suggestions.enabled ? (aiText ?? previous.ai) : '',
          }
        : { translation: '', ai: '' }
    )
    setKorean(text)
    setEditedTranslation(null)
    setEditedAi(null)
  }

  function selectReply(choice: ReplyChoice) {
    editIntent(choice.ko)
    setEditedAi(choice.en)
  }

  const showOutputs = Boolean(
    intent || focused || choices.length || aiFailed || ai.result?.phase === 'pending'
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
            suggestions.enabled ? (
              <ReplyOutput
                ai
                text={aiText ?? (aiFailed ? '' : previous.ai)}
                editable={editedAi !== null || ai.result?.phase === 'done'}
                stale={aiText === undefined}
                failed={aiFailed}
                status={
                  aiFailed
                    ? '답변을 준비하지 못했습니다.'
                    : aiText !== undefined
                      ? ''
                      : !connected
                        ? '서버 연결 대기 중…'
                        : '작성 중…'
                }
                onRetry={ai.runNow}
                onEdit={setEditedAi}
              />
            ) : (
              <ReplyOutput
                text={literalText ?? (literalFailed ? '' : previous.translation)}
                editable={editedTranslation !== null || translation.result?.phase === 'done'}
                stale={literalText === undefined}
                failed={literalFailed}
                status={
                  literalFailed
                    ? '번역에 실패했습니다.'
                    : literalText !== undefined
                      ? ''
                      : !deviceTranslation && !connected
                        ? '서버 연결 대기 중…'
                        : '번역 중…'
                }
                onRetry={translation.runNow}
                onEdit={setEditedTranslation}
              />
            )
          ) : choices.length > 0 && suggestions.enabled ? (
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
          ) : suggestions.enabled && (aiFailed || ai.result?.phase === 'pending') ? (
            <div role="status" className="flex h-full items-end gap-2 text-xs text-muted">
              {aiFailed ? '답변을 준비하지 못했습니다.' : '방금 발언에 맞는 답변 준비 중…'}
              {aiFailed && connected && (
                <button type="button" onClick={ai.runNow} className="ui-button px-2">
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
            placeholder={suggestions.enabled ? '한국어 문장이나 키워드 입력' : '한국어 입력'}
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
              if (intent) {
                if (!translation.result || literalFailed) translation.runNow()
                if (!ai.result || aiFailed) ai.runNow()
              }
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
          제안{' '}
          <Switch label="답변 제안" checked={suggestions.enabled} onChange={suggestions.onChange} />
        </label>
      </div>
    </section>
  )
}
