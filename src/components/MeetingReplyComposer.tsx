'use client'

import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react'
import CopyButton from '@/components/CopyButton'
import Icon from '@/components/ui/Icon'
import Switch from '@/components/ui/Switch'
import { useReplyResult } from '@/hooks/useReplyResult'
import { copyText } from '@/lib/clipboard'
import { isSlowModel, type DeviceModel } from '@/lib/localTranslationModels'
import {
  prepareDeviceTranslation,
  releaseDeviceTranslation,
  translateOnDevice,
} from '@/lib/deviceTranslation'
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
  /** fast 면 쓰는 동안 따라올 만큼 빠른 서버 모델로, 아니면 설정에서 고른 모델로 번역한다 */
  onTranslate: (id: string, text: string, fast: boolean) => boolean
  streamHandlerRef: Ref<(message: MeetingReplyMessage) => void>
}

interface Reply {
  text: string
  kind: 'choice' | 'translation' | 'server'
}

const REPLY_LABELS = {
  choice: { tag: '제안', name: '제안 답변' },
  translation: { tag: '번역', name: '일반 번역' },
  server: { tag: 'AI', name: 'AI 번역' },
}

// 두 칸은 한 줄로 같은 높이에서 시작하고, 긴 문장은 네 줄까지 늘어난다
const FIELD =
  'ui-input block h-11 max-h-24 min-h-11 resize-none leading-snug [field-sizing:content] supports-[field-sizing:content]:h-auto'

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
  const [choices, setChoices] = useState<ReplyChoice[]>([])
  const [korean, setKorean] = useState('')
  // 설정에서 고른 서버 AI 로 다시 번역한다. 글을 고치면 원래의 빠른 번역으로 돌아간다
  const [useServer, setUseServer] = useState(false)
  // 직접 고쳤거나 복사한 문장은 뒤늦게 온 결과로 바꾸지 않는다
  const [pinned, setPinned] = useState<Reply | null>(null)
  const [previous, setPrevious] = useState<Reply | null>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const intent = korean.trim()
  const onDevice = deviceTranslation && !useServer
  // 생성형 모델은 문장마다 몇 초가 걸려, 그동안 언어팩 번역을 먼저 보여 준다
  const slowModel = onDevice && isSlowModel(deviceModel)

  // 첫 글자부터 바로 번역되도록 입력 전에 모델을 열어 둔다
  useEffect(() => {
    if (!deviceTranslation) return
    void prepareDeviceTranslation(deviceModel).catch(() => {})
    if (isSlowModel(deviceModel)) void prepareDeviceTranslation('bergamot').catch(() => {})
    return () => {
      releaseDeviceTranslation(deviceModel)
      if (isSlowModel(deviceModel)) releaseDeviceTranslation('bergamot')
    }
  }, [deviceTranslation, deviceModel])

  // 답변 버튼은 글을 쓰는 중에도 새 발언에 맞춰 바뀐다
  const suggestionRequest = useMemo(
    () => (suggesting && utterance ? (id: string) => onRequest(id, utterance, '') : null),
    [suggesting, utterance, onRequest]
  )
  const suggestion = useReplyResult(suggestionRequest, visible && connected, 250)
  const suggestionFailed = suggestion.result?.phase === 'error'
  const newChoices = suggestion.result?.choices
  // 다음 답변이 준비될 때까지 이전 버튼을 남겨 둔다
  if (newChoices && newChoices !== choices) setChoices(newChoices)

  const translationRequest = useMemo(() => {
    if (pinned || !intent) return null
    return onDevice
      ? (_id: string, signal: AbortSignal) =>
          translateOnDevice(intent, 'ko', 'en', deviceModel, signal)
      : (id: string) => onTranslate(id, intent, !useServer)
  }, [pinned, intent, onDevice, deviceModel, useServer, onTranslate])
  // 한글은 마지막 글자가 조합 중인 채로 멈추는 일이 많아, 조합이 끝나기를 기다리지 않는다
  const { result, latest, forget, receive, runNow } = useReplyResult(
    translationRequest,
    visible && (onDevice || connected),
    useServer ? 0 : slowModel ? 400 : onDevice ? 30 : 300,
    REPLY_TRANSLATION_PREFIX,
    !useServer && !slowModel
  )
  // 모델을 바꾸면 이전 모델이 예전에 보낸 결과를 다시 보여 주지 않는다
  useEffect(() => forget, [deviceTranslation, deviceModel, forget])
  const previewRequest = useMemo(
    () =>
      slowModel && intent && !pinned
        ? () => translateOnDevice(intent, 'ko', 'en', 'bergamot')
        : null,
    [slowModel, intent, pinned]
  )
  const preview = useReplyResult(previewRequest, visible, 30).result?.text
  const receiveSuggestion = suggestion.receive
  useImperativeHandle(
    streamHandlerRef,
    () => (message: MeetingReplyMessage) => {
      receiveSuggestion(message)
      receive(message)
    },
    [receiveSuggestion, receive]
  )

  const failed = result?.phase === 'error'
  const current: Reply | null =
    pinned ??
    (result?.text && (result.phase === 'done' || useServer || !(latest || previous))
      ? { text: result.text, kind: useServer ? 'server' : 'translation' }
      : null)
  const early = preview || latest
  const interim: Reply | null = early ? { text: early, kind: 'translation' } : null
  // AI 번역에 실패하면 보고 있던 번역을 그대로 둔다
  const shown =
    current ??
    (preview ? interim : failed && !useServer ? null : useServer ? previous : (interim ?? previous))
  const complete = pinned !== null || result?.phase === 'done' || (failed && shown !== null)
  const status = !intent
    ? ''
    : failed
      ? '번역에 실패했습니다.'
      : complete
        ? ''
        : !onDevice && !connected
          ? '서버 연결 대기 중…'
          : '번역 중…'
  const { tag, name } = REPLY_LABELS[shown?.kind ?? 'translation']

  function editIntent(text: string) {
    if (!text.trim() || pinned || useServer) forget()
    setPrevious(text.trim() && intent ? shown : null)
    setKorean(text)
    setUseServer(false)
    setPinned(null)
  }

  function selectReply(choice: ReplyChoice) {
    editIntent(choice.ko)
    setPinned({ text: choice.en, kind: 'choice' })
  }

  function translateOnServer() {
    setPrevious(shown)
    setPinned(null)
    setUseServer(true)
    if (failed) runNow()
  }

  return (
    <section
      aria-label="영어로 답하기"
      className="space-y-1.5 border-t border-subtle bg-panel px-3 py-2"
    >
      {suggesting && utterance && (
        <div className="flex min-h-7 items-center text-xs text-muted max-lg:min-h-11">
          {suggestionFailed ? (
            <div role="status" className="flex items-center gap-2">
              답변을 준비하지 못했습니다.
              {connected && (
                <button
                  type="button"
                  onClick={suggestion.runNow}
                  className="ui-button px-2 lg:min-h-7 lg:py-1"
                >
                  다시 시도
                </button>
              )}
            </div>
          ) : choices.length > 0 ? (
            <div role="group" aria-label="상대 발언에 맞는 답변" className="flex flex-wrap gap-1">
              {choices.map((choice) => (
                <button
                  key={choice.ko + choice.en}
                  type="button"
                  title={choice.en}
                  onClick={() => selectReply(choice)}
                  className="ui-button ui-button-tinted max-w-full whitespace-normal break-words px-2 text-left text-xs lg:min-h-7 lg:py-1"
                >
                  {choice.ko}
                </button>
              ))}
            </div>
          ) : (
            <div role="status">
              {connected ? '방금 발언에 맞는 답변 준비 중…' : '서버 연결 대기 중…'}
            </div>
          )}
        </div>
      )}
      <div className="flex items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-3 top-3 text-xs font-medium text-accent-700 dark:text-accent-300"
          >
            {tag}
          </span>
          <textarea
            id="meeting-reply-english"
            aria-label={name}
            lang="en"
            rows={1}
            value={intent ? (shown?.text ?? '') : ''}
            placeholder={status || '영어 번역이 여기에 표시됩니다'}
            readOnly={!intent || !(complete || preview)}
            onChange={(event) =>
              setPinned({ text: event.target.value, kind: shown?.kind ?? 'translation' })
            }
            className={`${FIELD} border-accent-200 bg-accent-50 pl-11 pr-11 dark:border-accent-500/30 dark:bg-accent-500/10 ${current || interim ? '' : 'text-muted'}`}
          />
          {failed ? (
            <button
              type="button"
              onClick={runNow}
              aria-label="다시 시도"
              title={status + ' 다시 시도'}
              className="ui-icon-button absolute right-0 top-0 h-11 text-red-600 dark:text-red-400"
            >
              <Icon name="refresh" />
            </button>
          ) : status && shown ? (
            <Icon
              name="loader"
              className="absolute right-3 top-3.5 h-4 w-4 animate-spin text-muted"
            />
          ) : null}
          <span role="status" className="sr-only">
            {status && name + ' ' + status}
          </span>
        </div>
        <div className="flex w-[5.5rem] shrink-0 items-center lg:w-[4.5rem]">
          <CopyButton
            iconOnly
            label="복사"
            title={name + ' 복사'}
            disabled={!intent || !(complete || preview) || !shown?.text.trim()}
            onCopy={async () => {
              if (!shown) return
              await copyText(shown.text)
              setPinned(shown)
            }}
          />
          <button
            type="button"
            aria-label="AI로 다시 번역"
            title="서버 AI로 다시 번역"
            className="ui-icon-button"
            disabled={!intent || !connected || (useServer && !pinned && !failed)}
            onClick={translateOnServer}
          >
            <Icon name="sparkles" />
          </button>
        </div>
      </div>
      <div className="flex items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <textarea
            ref={inputRef}
            id="meeting-reply-input"
            aria-label="영어로 답하기"
            lang="ko"
            rows={1}
            maxLength={2000}
            placeholder="한국어로 쓰면 영어로 번역합니다"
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
            className={`${FIELD} pr-11`}
          />
          {korean && (
            <button
              type="button"
              aria-label="새 답변"
              title="새 답변"
              className="ui-icon-button absolute right-0 top-0 h-11"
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
          className="flex w-[5.5rem] shrink-0 cursor-pointer items-center justify-end gap-1 whitespace-nowrap lg:w-[4.5rem] text-xs font-medium text-muted"
          title="상대 발언에 맞는 답변을 버튼으로 추천합니다"
        >
          제안 <Switch label="답변 제안" checked={suggesting} onChange={setSuggesting} />
        </label>
      </div>
    </section>
  )
}
