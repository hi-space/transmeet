'use client'

import { useEffect, useRef, useState, type Ref } from 'react'
import { api } from '@/lib/api'
import { isPageShared, privatePageUrls } from '@/lib/pageHtml'
import { copyText } from '@/lib/clipboard'
import {
  DEFAULT_PAGE_STYLE,
  normalizePageStyle,
  PAGE_STYLES,
  pageStyleLabel,
  type PageStyle,
} from '@/lib/pageStyles'
import type { MeetingPage } from '@/types/meeting'
import Icon from '@/components/ui/Icon'
import CopyButton from '@/components/CopyButton'
import MeetingPagePreview from '@/components/MeetingPagePreview'

export type PageGenStatus = 'idle' | 'generating' | 'error'

export interface PageGenState {
  status: PageGenStatus
  log: string[]
  error?: string
  startedAt?: number
  prevPageId?: string // 생성 시작 시점의 pageId — 재연결 후 새 페이지가 생겼는지 판단한다
}

export const PAGE_GEN_IDLE: PageGenState = { status: 'idle', log: [] }

interface Props {
  meetingId: string
  page?: MeetingPage
  gen: PageGenState
  pageStyle?: PageStyle // 회의에서 고른 값. 없으면 기본 스타일
  defaultStyle?: PageStyle
  onStyleChange?: (style: PageStyle) => void
  isSavingStyle?: boolean
  styleError?: string
  hasMessages: boolean
  wsConnected: boolean
  unpublishing?: boolean
  unpublishError?: string
  onGenerate: () => void
  onShare: (shared: boolean) => Promise<void>
  onUnpublish: () => void // 회의록 삭제
  onClose?: () => void
  footerRef?: Ref<HTMLDivElement>
}

function useElapsed(startedAt?: number, active?: boolean) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!active) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [active])
  if (!startedAt || !active) return ''
  const s = Math.floor((now - startedAt) / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

const btn = 'ui-button'
const btnNeutral = 'ui-button ui-button-secondary'
const btnPrimary = 'ui-button ui-button-primary'

export default function MeetingPagePanel({
  meetingId,
  page,
  gen,
  defaultStyle = DEFAULT_PAGE_STYLE,
  pageStyle = defaultStyle,
  onStyleChange,
  isSavingStyle = false,
  styleError,
  hasMessages,
  wsConnected,
  unpublishing = false,
  unpublishError,
  onGenerate,
  onShare,
  onUnpublish,
  onClose,
  footerRef,
}: Props) {
  const [copied, setCopied] = useState(false)
  const [confirmRegen, setConfirmRegen] = useState(false)
  const [confirmUnpublish, setConfirmUnpublish] = useState(false)
  const generating = gen.status === 'generating'
  const elapsed = useElapsed(gen.startedAt, generating)

  const handleShare = async () => {
    if (!page) return
    const data = {
      title: page.title ?? '회의록',
      text: page.shareSummary ?? '',
      url: page.url,
    }
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share(data)
        return
      } catch (err) {
        // 사용자가 공유 시트를 닫은 경우(AbortError)만 그대로 끝낸다 — 그 밖의 실패는 링크 복사로 대신한다
        if ((err as { name?: string } | null)?.name === 'AbortError') return
      }
    }
    try {
      await copyText(page.url)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (err) {
      console.error('Failed to copy link:', err)
    }
  }

  // 본문은 보일 때 미리 받아 둔다. 클릭 시점에 fetch 를 await 하고 나서 클립보드에 쓰거나 새 탭을 열면
  // Safari 가 사용자 제스처 밖이라고 거부하므로, 클릭 핸들러는 준비된 내용만 바로 쓴다.
  const [loaded, setLoaded] = useState<{
    pageId: string
    brief?: string
    full?: string
    markdown?: string
    error?: string
  } | null>(null)
  const [retry, setRetry] = useState(0)
  const pageRef = useRef(page)
  pageRef.current = page
  const pageId = page?.pageId
  const shared = !!page && isPageShared(page)
  useEffect(() => {
    const current = pageRef.current
    if (!pageId || !current) return
    const ctrl = new AbortController()
    setLoaded({ pageId })
    Promise.all([
      api.meetings.pageHtml(meetingId, current, 'brief', ctrl.signal),
      current.fullUrl
        ? api.meetings.pageHtml(meetingId, current, 'full', ctrl.signal)
        : Promise.resolve(undefined),
      import('@/lib/htmlToMarkdown'),
    ])
      .then(([brief, full, { htmlToMarkdown }]) => {
        if (ctrl.signal.aborted) return
        // 그림은 원본 링크로 대신한다. 비공개 회의록에는 열 수 있는 링크가 없다. 복사는 전체 내용으로.
        const source = shared ? (current.fullUrl ?? current.url) : undefined
        setLoaded({ pageId, brief, full, markdown: htmlToMarkdown(full ?? brief, source) })
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return
        console.error('Failed to load page:', err)
        setLoaded({ pageId, error: err instanceof Error ? err.message : String(err) })
      })
    return () => ctrl.abort()
  }, [meetingId, pageId, shared, retry])

  const content = loaded?.pageId === pageId ? loaded : null
  const markdownText = content?.markdown

  const openPrivateTab = () => {
    if (!page || !content?.brief) return
    const urls = privatePageUrls(page, content.brief, content.full)
    window.open(urls[0], '_blank', 'noopener')
    // 새 탭이 읽고, 간결판에서 전체 내용으로 넘어갈 시간을 둔다
    setTimeout(() => urls.forEach((url) => URL.revokeObjectURL(url)), 10 * 60_000)
  }

  const [sharing, setSharing] = useState(false)
  const [shareError, setShareError] = useState('')
  const changeSharing = async (next: boolean) => {
    setSharing(true)
    setShareError('')
    try {
      await onShare(next)
    } catch (err) {
      console.error('Failed to change page sharing:', err)
      setShareError(
        next
          ? '공유 링크를 만들지 못했습니다. 다시 시도해 주세요.'
          : '공유를 해제하지 못했습니다. 링크가 아직 열릴 수 있으니 다시 시도해 주세요.'
      )
    } finally {
      setSharing(false)
    }
  }

  const canGenerate = hasMessages && wsConnected && !generating && !isSavingStyle

  const stylePicker = onStyleChange && (
    <div className="w-full text-left">
      <label className="flex items-center justify-between gap-3 text-xs font-medium text-ink">
        <span className="shrink-0">회의록 스타일</span>
        <select
          className="ui-input h-11 min-w-0 flex-1 py-1.5 text-xs lg:h-auto"
          value={pageStyle}
          title={PAGE_STYLES.find((option) => option.value === pageStyle)?.description}
          disabled={isSavingStyle || generating}
          onChange={(event) => onStyleChange(normalizePageStyle(event.target.value))}
        >
          {PAGE_STYLES.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
              {option.value === defaultStyle ? ' (기본)' : ''}
            </option>
          ))}
        </select>
      </label>
      {styleError && (
        <p role="alert" className="mt-1.5 text-xs text-red-600 dark:text-red-400">
          {styleError}
        </p>
      )}
    </div>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-panel">
      {(page || onClose) && (
        <div className="flex min-h-12 shrink-0 flex-wrap items-center gap-1 border-b border-subtle px-2.5 py-1.5">
          {page && !generating && (
            <>
              {shared ? (
                <>
                  <button
                    type="button"
                    onClick={handleShare}
                    title="회의록 공유"
                    className="ui-button ui-button-tinted gap-1.5 px-2"
                  >
                    <Icon name={copied ? 'check' : 'send'} className="h-3.5 w-3.5" />
                    {copied ? '링크 복사됨' : '공유'}
                  </button>
                  <CopyButton
                    key={page.url}
                    label="링크 복사"
                    title="회의록 링크 복사"
                    onCopy={() => copyText(page.url)}
                  />
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => void changeSharing(true)}
                  disabled={sharing}
                  title="링크가 있는 사람은 로그인 없이 볼 수 있게 합니다"
                  className="ui-button ui-button-tinted gap-1.5 px-2"
                >
                  <Icon name="send" className="h-3.5 w-3.5" />
                  {sharing ? '링크 만드는 중…' : '공유 링크 만들기'}
                </button>
              )}
              {markdownText ? (
                <CopyButton
                  key={`md-${pageId}`}
                  label="내용 복사하기"
                  title="회의록 전체 내용을 마크다운으로 복사"
                  onCopy={() => copyText(markdownText)}
                />
              ) : (
                <button
                  type="button"
                  onClick={() => setRetry((n) => n + 1)}
                  disabled={!content?.error}
                  aria-busy={!content?.error}
                  title={
                    content?.error
                      ? `회의록을 불러오지 못했습니다: ${content.error}`
                      : '복사할 내용 준비 중'
                  }
                  className={`ui-button gap-1.5 px-2 ${content?.error ? 'text-red-600 dark:text-red-400' : ''}`}
                >
                  <Icon name="copy" className="h-3.5 w-3.5" />
                  {content?.error ? '불러오기 실패 · 재시도' : '준비 중…'}
                </button>
              )}
              {shared ? (
                <a
                  href={page.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="새 탭에서 열기"
                  className="ui-button ml-auto px-2"
                >
                  새 탭<Icon name="arrowRight" className="h-3 w-3 -rotate-45" />
                </a>
              ) : (
                <button
                  type="button"
                  onClick={openPrivateTab}
                  disabled={!content?.brief}
                  title="새 탭에서 열기"
                  className="ui-button ml-auto px-2"
                >
                  새 탭<Icon name="arrowRight" className="h-3 w-3 -rotate-45" />
                </button>
              )}
            </>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="회의록 닫기"
              className="ui-icon-button"
            >
              <Icon name="close" />
            </button>
          )}
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        {generating && (
          <div className="scrollbar-thin flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
            <div role="status" className="flex items-center gap-2 text-sm text-ink">
              <Icon
                name="loader"
                className="h-4 w-4 animate-spin text-accent-600 dark:text-accent-400"
              />
              회의록 생성 중
              {elapsed && (
                <span className="ml-auto text-xs tabular-nums text-muted">{elapsed}</span>
              )}
            </div>
            <ol className="space-y-2 border-l border-subtle pl-3 text-xs leading-relaxed text-muted">
              {gen.log.slice(-12).map((line, index) => (
                <li key={`${index}-${line}`} className="break-words">
                  {line}
                </li>
              ))}
            </ol>
            <p className="text-xs text-muted">창을 닫아도 생성은 계속됩니다.</p>
          </div>
        )}
        {!generating && gen.status === 'error' && (
          <div className="ui-empty">
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              {gen.error ?? '회의록을 생성하지 못했습니다.'}
            </p>
            <button
              type="button"
              onClick={() => onGenerate()}
              disabled={!canGenerate}
              className={`${btnPrimary} mt-2`}
            >
              <Icon name="refresh" />
              다시 시도
            </button>
          </div>
        )}
        {!generating && gen.status !== 'error' && !page && (
          <div className="ui-empty">
            <div className="ui-empty-icon">
              <Icon name="page" className="h-6 w-6" />
            </div>
            <p className="text-sm font-medium text-ink">공유할 회의록</p>
            <p className="text-xs">
              {!hasMessages
                ? '대화가 쌓이면 만들 수 있습니다'
                : !wsConnected
                  ? '서버 연결을 기다리고 있습니다'
                  : '대화와 결정 사항을 한 페이지로 정리합니다'}
            </p>
            {stylePicker && <div className="mt-2 w-full max-w-[17rem]">{stylePicker}</div>}
            <button
              type="button"
              onClick={() => onGenerate()}
              disabled={!canGenerate}
              className={`${btnPrimary} mt-3`}
            >
              <Icon name="plus" />
              회의록 만들기
            </button>
          </div>
        )}
        {!generating && gen.status !== 'error' && page && (
          <>
            {content?.brief ? (
              <MeetingPagePreview
                key={page.pageId}
                page={page}
                brief={content.brief}
                full={content.full}
              />
            ) : (
              <div className="ui-empty">
                <p role="status" className="text-sm text-muted">
                  {content?.error ? '회의록을 불러오지 못했습니다.' : '회의록을 불러오는 중…'}
                </p>
              </div>
            )}
            <div
              ref={footerRef}
              role="group"
              aria-label="회의록 작업"
              className="shrink-0 border-t border-subtle p-3"
            >
              {(shareError || unpublishError) && (
                <p role="alert" className="mb-2 text-xs text-red-600 dark:text-red-400">
                  {shareError || unpublishError}
                </p>
              )}
              {confirmRegen || confirmUnpublish ? (
                <div className="space-y-2">
                  {confirmRegen && stylePicker}
                  <p className="text-xs leading-relaxed text-amber-700 dark:text-amber-300">
                    {confirmRegen
                      ? shared
                        ? '다시 만들면 기존 공유 링크는 만료되고, 새 회의록은 비공개로 시작합니다.'
                        : '지금 회의록은 새 회의록으로 바뀝니다.'
                      : '이 회의록을 삭제할까요? 되돌릴 수 없습니다.'}
                  </p>
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmRegen(false)
                        setConfirmUnpublish(false)
                      }}
                      className={btnNeutral}
                    >
                      취소
                    </button>
                    {confirmRegen ? (
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmRegen(false)
                          onGenerate()
                        }}
                        disabled={!canGenerate}
                        className={btnPrimary}
                      >
                        다시 만들기
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmUnpublish(false)
                          onUnpublish()
                        }}
                        disabled={unpublishing}
                        className={`${btn} bg-red-600 text-white hover:!bg-red-700 hover:!text-white`}
                      >
                        삭제
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[0.6875rem] text-muted">
                    {new Date(page.generatedAt).toLocaleDateString('ko-KR')} 생성
                    {page.style && ` · ${pageStyleLabel(page.style)}`}
                    <span className="block">
                      {shared ? '링크가 있으면 누구나 볼 수 있음' : '나만 볼 수 있음'}
                    </span>
                  </span>
                  <div className="ml-auto flex gap-1">
                    <button
                      type="button"
                      onClick={() => setConfirmRegen(true)}
                      disabled={!canGenerate}
                      className="ui-button"
                    >
                      다시 만들기
                    </button>
                    {shared ? (
                      <button
                        type="button"
                        onClick={() => void changeSharing(false)}
                        disabled={sharing}
                        className="ui-button"
                      >
                        {sharing ? '해제 중…' : '공유 해제'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmUnpublish(true)}
                        disabled={unpublishing}
                        className="ui-button"
                      >
                        {unpublishing ? '삭제 중…' : '삭제'}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
