'use client'

import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react'
import CopyButton from '@/components/CopyButton'
import Icon from '@/components/ui/Icon'
import Switch from '@/components/ui/Switch'
import { useReplyResult } from '@/hooks/useReplyResult'
import { copyText } from '@/lib/clipboard'
import type { DeviceModel } from '@/lib/localTranslationModels'
import { releaseDeviceTranslation, translateWhileTyping } from '@/lib/deviceTranslation'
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
  // 상대 발언에 맞는 답변 버튼. 이 회의에서만 끈다
  const [suggesting, setSuggesting] = useState(true)
  const [korean, setKorean] = useState('')
  // 직접 고쳤거나 복사한 문장은 뒤늦게 온 결과로 바꾸지 않는다
  const [pinned, setPinned] = useState<Reply | null>(null)
  const [previous, setPrevious] = useState<Reply | null>(null)
  const [focused, setFocused] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const intent = korean.trim()

  // 첫 글자부터 바로 번역되도록 입력 전에 언어팩을 열어 둔다
  useEffect(() => {
    if (!deviceTranslation) return
    void translateWhileTyping('안녕하세요.').catch(() => {})
    return () => {
      if (deviceModel !== 'bergamot') releaseDeviceTranslation('bergamot')
    }
  }, [deviceTranslation, deviceModel])

  // 쓴 문장은 번역만 하고(기기 번역이면 기기에서, 아니면 서버에서), 비어 있으면 답변 버튼을 준비한다
  const request = useMemo(() => {
    if (pinned) return null
    if (!intent)
      return suggesting && utterance ? (id: string) => onRequest(id, utterance, '') : null
    return deviceTranslation
      ? (_id: string, signal: AbortSignal) => translateWhileTyping(intent, deviceModel, signal)
      : (id: string) => onTranslate(id, intent)
  }, [
    pinned,
    suggesting,
    utterance,
    intent,
    deviceTranslation,
    deviceModel,
    onRequest,
    onTranslate,
  ])
  const onDevice = deviceTranslation && intent !== ''
  // 한글은 마지막 글자가 조합 중인 채로 멈추는 일이 많아, 조합이 끝나기를 기다리지 않는다
  const { result, receive, runNow } = useReplyResult(
    request,
    visible && (onDevice || connected),
    onDevice ? 30 : 250,
    intent ? REPLY_TRANSLATION_PREFIX : ''
  )
  useImperativeHandle(streamHandlerRef, () => receive, [receive])

  const choices = result?.choices ?? []
  const failed = result?.phase === 'error'
  const current: Reply | null = pinned ?? (result?.text ? { text: result.text, ai: false } : null)
  const complete = pinned !== null || result?.phase === 'done'
  const shown = current ?? (failed ? null : previous)

  function editIntent(text: string) {
    setPrevious(text.trim() && intent ? shown : null)
    setKorean(text)
    setPinned(null)
  }

  function selectReply(choice: ReplyChoice) {
    editIntent(choice.ko)
    setPinned({ text: choice.en, ai: true })
  }

  const showOutputs = Boolean(
    intent || focused || choices.length || failed || result?.phase === 'pending'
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
              ai={shown?.ai ?? false}
              text={shown?.text ?? ''}
              editable={complete}
              stale={current === null}
              failed={failed}
              status={
                failed
                  ? '번역에 실패했습니다.'
                  : complete
                    ? ''
                    : !onDevice && !connected
                      ? '서버 연결 대기 중…'
                      : '번역 중…'
              }
              onRetry={runNow}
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
          ) : suggesting && (failed || result?.phase === 'pending') ? (
            <div role="status" className="flex h-full items-end gap-2 text-xs text-muted">
              {failed ? '답변을 준비하지 못했습니다.' : '방금 발언에 맞는 답변 준비 중…'}
              {failed && connected && (
                <button type="button" onClick={runNow} className="ui-button px-2">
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
            placeholder={'한국어로 쓰면 영어로 번역합니다'}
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
              if (intent && (!result || failed)) runNow()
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
          title="상대 발언에 맞는 답변을 버튼으로 추천합니다"
        >
          제안 <Switch label="답변 제안" checked={suggesting} onChange={setSuggesting} />
        </label>
      </div>
    </section>
  )
}
