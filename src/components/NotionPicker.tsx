'use client'

import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { api, apiErrorMessage, type NotionPlace } from '@/lib/api'
import IndeterminateProgress from '@/components/ui/IndeterminateProgress'
import NotionConnect from '@/components/NotionConnect'
import Icon from '@/components/ui/Icon'

const SEARCH_DELAY_MS = 300

/** 오늘 고쳤으면 시각, 아니면 날짜. */
function editedLabel(iso: string): string {
  const date = new Date(iso)
  const now = new Date()
  if (date.toDateString() === now.toDateString())
    return `오늘 ${date.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false })}`
  return date.toLocaleDateString('ko-KR', {
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
    month: 'long',
    day: 'numeric',
  })
}

interface Props {
  /** 팝업으로 연결했으면 여기서 페이지를 더 허용할 수 있다 */
  oauth: boolean
  forSchedule?: boolean
  /** 페이지 대신 테이블을 고른다. onPick 은 테이블 ID 나 붙여 넣은 링크를 받는다 */
  forTable?: boolean
  onPick: (url: string) => Promise<void>
  onAccessChanged?: () => void
  onCancel?: () => void
}

/** 연결이 볼 수 있는 Notion 페이지나 그 안의 토글을 골라 저장 위치로 정한다. */
export default function NotionPicker({
  oauth,
  onPick,
  onCancel,
  onAccessChanged,
  forSchedule,
  forTable = false,
}: Props) {
  const [query, setQuery] = useState('')
  const [trail, setTrail] = useState<NotionPlace[]>([])
  const page = trail.at(-1)
  const [nextCursor, setNextCursor] = useState<string>()
  const [loadingMore, setLoadingMore] = useState(false)
  const requestRef = useRef<AbortController>()
  const noun = forTable ? '테이블' : '페이지'
  const canPick = (place: NotionPlace) =>
    forTable || !place.kind || place.kind === 'page' || place.kind === 'block'
  const [items, setItems] = useState<NotionPlace[] | null>(null)
  const [reload, setReload] = useState(0)
  const [link, setLink] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const id = useId()

  useEffect(() => {
    const controller = new AbortController()
    requestRef.current = controller
    setItems(null)
    setNextCursor(undefined)
    setLoadingMore(false)
    setError(null)
    const timer = setTimeout(
      () => {
        const request = forTable
          ? api.notion.tables(query, undefined, controller.signal)
          : api.notion.places(query, page, undefined, controller.signal)
        request.then(
          (next) => {
            if (controller.signal.aborted) return
            setItems(next.items)
            setNextCursor(next.nextCursor)
          },
          (cause: unknown) => {
            if (controller.signal.aborted) return
            setItems([])
            setError(apiErrorMessage(cause, '목록을 불러오지 못했습니다. 새로고침해 주세요.'))
          }
        )
      },
      query && !page ? SEARCH_DELAY_MS : 0
    )
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [query, page, reload, forTable])

  const more = async () => {
    const controller = requestRef.current
    if (!controller || !nextCursor || loadingMore) return
    setLoadingMore(true)
    setError(null)
    try {
      const next = await (forTable
        ? api.notion.tables(query, nextCursor, controller.signal)
        : api.notion.places(query, page, nextCursor, controller.signal))
      if (controller.signal.aborted) return
      setItems((previous) => [...(previous ?? []), ...next.items])
      setNextCursor(next.nextCursor)
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(apiErrorMessage(cause, '다음 항목을 불러오지 못했습니다.'))
    } finally {
      if (!controller.signal.aborted) setLoadingMore(false)
    }
  }

  const pick = async (targetUrl: string) => {
    setSaving(true)
    setError(null)
    try {
      await onPick(targetUrl)
    } catch (cause) {
      setError(apiErrorMessage(cause, '위치를 정하지 못했습니다. 다시 시도해 주세요.'))
    } finally {
      setSaving(false)
    }
  }
  const pickLink = (event: FormEvent) => {
    event.preventDefault()
    void pick(link.trim())
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        {page ? (
          <button
            type="button"
            className="ui-button ui-button-secondary min-h-11 shrink-0"
            onClick={() => setTrail((path) => path.slice(0, -1))}
          >
            {trail.length === 1 ? '페이지 목록' : '한 단계 위로'}
          </button>
        ) : (
          <input
            className="ui-input min-w-0 flex-1"
            type="search"
            aria-label={`Notion ${noun} 검색`}
            placeholder={`${noun} 제목 검색`}
            maxLength={200}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
        {page && (
          <p className="min-w-0 flex-1 break-words text-xs text-ink">
            {trail.map((p) => p.title || '제목 없음').join(' › ')}
          </p>
        )}
        <button
          type="button"
          className="ui-icon-button shrink-0"
          aria-label="목록 새로고침"
          title="목록 새로고침"
          onClick={() => setReload((value) => value + 1)}
        >
          <Icon name="refresh" />
        </button>
        {onCancel && (
          <button
            type="button"
            className="ui-button ui-button-secondary min-h-11 shrink-0"
            onClick={onCancel}
          >
            취소
          </button>
        )}
      </div>
      <div
        className="scrollbar-thin max-h-60 overflow-y-auto rounded-lg border border-border"
        aria-busy={!items || saving}
      >
        {page && canPick(page) && (
          <button
            type="button"
            className="ui-button min-h-11 w-full justify-start rounded-none text-left"
            disabled={saving}
            onClick={() => pick(page.url)}
          >
            {forSchedule
              ? '이 위치의 일정 연결'
              : page.kind === 'block'
                ? '이 블록 안에 저장'
                : '페이지 맨 아래'}
          </button>
        )}
        {!items ? (
          <div className="space-y-1.5 p-3">
            <p role="status" className="text-xs text-muted">
              Notion {noun} 목록을 불러오는 중…
            </p>
            <IndeterminateProgress label={`Notion ${noun} 목록을 불러오는 중…`} />
          </div>
        ) : items.length === 0 ? (
          !error &&
          !nextCursor && (
            <p className="p-3 text-xs text-muted">
              {page
                ? '이 위치에 더 들어갈 항목이 없습니다.'
                : query.trim()
                  ? `제목이 맞는 ${noun}${forTable ? '이' : '가'} 없습니다.`
                  : forTable
                    ? '아직 보이는 테이블이 없습니다. 테이블이나 테이블이 있는 페이지를 허용한 뒤 새로고침해 주세요.'
                    : '아직 보이는 페이지가 없습니다. 방금 허용한 페이지는 잠시 뒤 새로고침하면 나타납니다.'}
            </p>
          )
        ) : (
          <ul aria-label={page ? 'Notion 하위 항목' : `Notion ${noun}`}>
            {items.map((item) => (
              <li key={item.id} className="flex items-center">
                <button
                  type="button"
                  className="ui-button min-h-11 min-w-0 flex-1 justify-start rounded-none text-left"
                  disabled={saving}
                  onClick={() =>
                    canPick(item)
                      ? pick(forTable ? item.id : item.url)
                      : setTrail((path) => [...path, item])
                  }
                >
                  <span aria-hidden="true">
                    {item.icon ??
                      (item.kind === 'block'
                        ? '▸'
                        : item.kind === 'database' || item.kind === 'data_source'
                          ? '▦'
                          : '📄')}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{item.title || '제목 없음'}</span>
                  {item.editedAt && (
                    <span className="shrink-0 text-xs font-normal text-muted">
                      {editedLabel(item.editedAt)}
                    </span>
                  )}
                </button>
                {!forTable && (item.hasChildren ?? !page) && canPick(item) && (
                  <button
                    type="button"
                    className="ui-icon-button shrink-0"
                    aria-label={`${item.title || '제목 없음'} 하위 항목 보기`}
                    title="이 페이지 하위 항목 보기"
                    disabled={saving}
                    onClick={() => setTrail((path) => [...path, item])}
                  >
                    <Icon name="chevronRight" className="h-4 w-4" />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {loadingMore && <IndeterminateProgress label="다음 목록을 불러오는 중…" />}
        {nextCursor && (
          <button
            type="button"
            className="ui-button min-h-11 w-full"
            disabled={loadingMore || saving}
            onClick={more}
          >
            {loadingMore ? '불러오는 중…' : '더 보기'}
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      <details>
        <summary className="min-h-9 cursor-pointer text-xs leading-9 text-muted">
          찾는 {noun}
          {forTable ? '이' : '가'} 없나요?
        </summary>
        <div className="space-y-3">
          {oauth && (
            <NotionConnect
              label="Notion에서 페이지 더 허용하기"
              onConnected={() => {
                onAccessChanged?.()
                setTrail([])
                setReload((value) => value + 1)
              }}
            />
          )}
          <form className="space-y-2" onSubmit={pickLink}>
            <label htmlFor={`${id}-link`} className="block text-xs text-ink">
              {forTable ? '테이블' : '페이지나 블록'} 링크로 지정
            </label>
            <div className="flex gap-2">
              <input
                id={`${id}-link`}
                className="ui-input min-w-0 flex-1"
                type="url"
                required
                maxLength={2000}
                placeholder="https://www.notion.so/…"
                value={link}
                onChange={(event) => setLink(event.target.value)}
              />
              <button
                type="submit"
                className="ui-button ui-button-tinted min-h-11 shrink-0"
                disabled={saving || !link.trim()}
              >
                지정
              </button>
            </div>
          </form>
        </div>
      </details>
    </div>
  )
}
