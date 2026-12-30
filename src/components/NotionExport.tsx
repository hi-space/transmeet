'use client'

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  api,
  apiErrorMessage,
  type NotionConnection,
  type NotionDestination,
  type NotionKind,
  type NotionRecord,
} from '@/lib/api'
import IndeterminateProgress from '@/components/ui/IndeterminateProgress'
import NotionPicker from '@/components/NotionPicker'
import NotionSetting from '@/components/NotionSetting'
import type { ScheduleEntry } from '@/types/schedule'
import {
  isNotionExportContent,
  isNotionKind,
  notionKindOptions,
  type NotionExportContent,
} from '@/types/notion'
import Icon from '@/components/ui/Icon'

/** 저장 위치를 사람이 읽는 말로. */
function describeTarget({ title, place }: NotionDestination): string {
  const name = title ? `‘${title}’` : '제목 없는 위치'
  return { page: `${name} 페이지 맨 아래`, inside: `${name} 안`, after: `${name} 바로 뒤` }[place]
}

/** 새 하위 페이지가 생길 곳. */
function describeParent({ title, place }: NotionDestination): string {
  if (!title) return '고른 위치가 있는 페이지의 하위'
  return place === 'page' ? `‘${title}’ 페이지의 하위` : `‘${title}’ 블록이 있는 페이지의 하위`
}

const POLL_MS = 2_000
const contentOptions = [
  { value: 'summary', label: '요약' },
  { value: 'minutes', label: '회의록' },
] as const

interface Props {
  onConnectionChange: () => void
  meetingId: string
  scheduleExcerpt: string
  selectedContent: NotionExportContent
  onContentChange: (value?: NotionExportContent) => void
  contentNotice?: string
  children?: ReactNode
  content: () => { label: string; markdown: string; transcript?: string }
}

function Option({
  name,
  checked,
  onSelect,
  children,
}: {
  name: string
  checked: boolean
  onSelect: () => void
  children: string
}) {
  return (
    <label className="flex min-h-9 items-center gap-2 text-xs text-ink">
      <input type="radio" name={name} checked={checked} onChange={onSelect} />
      {children}
    </label>
  )
}

/** 내보내기 창의 Notion 저장. 쓰기는 서버가 이어서 하므로 창을 닫아도 계속된다. */
export default function NotionExport({
  meetingId,
  scheduleExcerpt,
  selectedContent,
  onContentChange,
  contentNotice,
  children,
  content,
  onConnectionChange,
}: Props) {
  const [connection, setConnection] = useState<NotionConnection>()
  const [record, setRecord] = useState<NotionRecord>()
  const [loadFailed, setLoadFailed] = useState(false)
  // Undefined while locating the destination, null if the recording has no clear match.
  const [matched, setMatched] = useState<ScheduleEntry | null>()
  const excerpt = useRef(scheduleExcerpt)
  useEffect(() => {
    excerpt.current = scheduleExcerpt
  }, [scheduleExcerpt])
  const hasSpeech = !!scheduleExcerpt
  const [lookupFailed, setLookupFailed] = useState(false)
  const [lookupAttempt, setLookupAttempt] = useState(0)
  const override = record?.destination
  const [setup, setSetup] = useState(false)
  const [kind, setKind] = useState<NotionKind>('inline')
  const [replace, setReplace] = useState(false)
  const [picking, setPicking] = useState(false)
  // 기본이 테이블이어도 이번만 일정 페이지에 저장할 수 있다
  const [toSchedule, setToSchedule] = useState(false)
  const [starting, setStarting] = useState(false)
  const [savingPreference, setSavingPreference] = useState(false)
  const preferenceVersion = useRef(0)
  const [error, setError] = useState<string | null>(null)
  // 이 창에서 시작했거나 지켜본 저장의 결과만 알린다. 지난번 실패를 열 때마다 보여 주지 않는다.
  const [watching, setWatching] = useState(false)
  const id = useId()

  const load = useCallback(async () => {
    const version = preferenceVersion.current
    setLoadFailed(false)
    try {
      const [nextConnection, nextRecord] = await Promise.all([
        api.notion.status(true),
        api.notion.record(meetingId),
      ])
      setConnection(nextConnection)
      if (version === preferenceVersion.current) {
        onContentChange(
          isNotionExportContent(nextConnection.exportContent)
            ? nextConnection.exportContent
            : undefined
        )
        setKind(isNotionKind(nextConnection.exportKind) ? nextConnection.exportKind : 'inline')
      }
      setRecord(nextRecord)
      if (nextRecord.job?.status === 'running') setWatching(true)
    } catch {
      setLoadFailed(true)
    }
  }, [meetingId, onContentChange])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    setMatched(undefined)
    setLookupFailed(false)
    if (!connection?.connected) return
    const controller = new AbortController()
    api.notion.exportSchedule(meetingId, excerpt.current, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setMatched(result.selected ?? null)
      },
      () => {
        if (controller.signal.aborted) return
        setLookupFailed(true)
        setMatched(null)
      }
    )
    return () => controller.abort()
  }, [connection?.connected, connection?.workspace, meetingId, hasSpeech, lookupAttempt])

  const job = record?.job
  const running = job?.status === 'running'
  useEffect(() => {
    if (!running) return
    let timer: ReturnType<typeof setTimeout>
    let active = true
    const poll = async () => {
      try {
        const next = await api.notion.record(meetingId)
        if (!active) return
        setRecord(next)
        if (next.job?.status !== 'running') {
          setReplace(false)
          return
        }
      } catch {
        // 잠깐 끊긴 것일 수 있다. 저장은 서버에서 계속되므로 다시 물어본다.
      }
      if (active) timer = setTimeout(poll, POLL_MS)
    }
    timer = setTimeout(poll, POLL_MS)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [running, meetingId])

  const saved = record?.saved
  const replacing = replace && !!saved
  // 교체는 같은 자리에 하므로 새 페이지로는 바꾸지 않는다
  const layout = replacing && kind === 'page' ? 'inline' : kind
  const table = override || (toSchedule && matched) ? undefined : connection?.table
  const sameRow = !!table && saved?.kind === 'row' && saved.tableId === table.id
  const intoRow = replacing ? saved?.kind === 'row' : !!table
  const save = async () => {
    setStarting(true)
    setError(null)
    const destination = table
      ? { tableId: table.id }
      : matched && !override
        ? { scheduleEntryId: matched.id }
        : { targetUrl: override?.url }
    try {
      const next = await api.notion.save(meetingId, {
        ...content(),
        content: selectedContent,
        kind: layout,
        ...(replacing ? { replace: true } : destination),
      })
      setRecord((current) => ({ ...current, ...next }))
      setWatching(true)
    } catch (cause) {
      setError(apiErrorMessage(cause, 'Notion에 저장하지 못했습니다. 다시 시도해 주세요.'))
      if (
        cause instanceof Error &&
        cause.message.startsWith('API 409:') &&
        !replacing &&
        !override
      ) {
        if (table) void load()
        else if (matched) setLookupAttempt((attempt) => attempt + 1)
      }
    } finally {
      setStarting(false)
    }
  }

  const chooseDestination = async (url: string | null) => {
    const { destination } = await api.notion.setDestination(meetingId, url)
    setRecord((current) => ({ ...current, destination }))
    setToSchedule(false)
    setPicking(false)
    setError(null)
  }
  const chooseContent = async (exportContent: NotionExportContent) => {
    preferenceVersion.current++
    setSavingPreference(true)
    setError(null)
    onContentChange(exportContent)
    try {
      await api.notion.setExportPreference({ exportContent })
    } catch (cause) {
      onContentChange(selectedContent)
      setError(
        apiErrorMessage(cause, '다음 회의에 쓸 기본값을 저장하지 못했어요. 다시 선택해 주세요.')
      )
    } finally {
      setSavingPreference(false)
    }
  }
  if (!connection || !record) {
    return loadFailed ? (
      <button
        type="button"
        className="ui-button ui-button-secondary min-h-11 w-full"
        onClick={() => void load()}
      >
        Notion 연결 다시 불러오기
      </button>
    ) : (
      <div className="space-y-1.5">
        <p role="status" className="text-center text-xs text-muted">
          Notion 연결을 확인하는 중…
        </p>
        <IndeterminateProgress label="Notion 연결을 확인하는 중…" />
      </div>
    )
  }
  if (!connection.connected) {
    return setup || connection.oauth ? (
      <NotionSetting
        initial={connection}
        onChange={(next) => {
          setConnection(next)
          onConnectionChange()
        }}
      />
    ) : (
      <button
        type="button"
        className="ui-button ui-button-secondary min-h-11 w-full"
        onClick={() => setSetup(true)}
      >
        Notion 연결하기
      </button>
    )
  }

  const progress = job?.total ? ` ${Math.min(99, Math.floor((job.done / job.total) * 100))}%` : ''
  return (
    <section aria-labelledby={`${id}-title`} className="space-y-3 border-t border-subtle pt-4">
      <h3 id={`${id}-title`} className="text-sm font-semibold text-ink">
        Notion
      </h3>
      <fieldset disabled={running || starting || savingPreference}>
        <legend className="ui-setting-label mb-2">저장할 내용</legend>
        <div className="grid grid-cols-2 gap-1.5">
          {contentOptions.map(({ value, label }) => (
            <label key={value} className="relative">
              <input
                type="radio"
                name={`${id}-content`}
                checked={selectedContent === value}
                onChange={() => void chooseContent(value)}
                className="peer absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-default"
              />
              <span
                className={`ui-button min-h-10 w-full cursor-pointer peer-focus-visible:ring-2 peer-focus-visible:ring-primary peer-disabled:cursor-default ${selectedContent === value ? 'ui-button-tinted' : 'ui-button-secondary'}`}
              >
                {label}
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {children}
      {contentNotice && (
        <p role="status" className="text-xs text-muted">
          {contentNotice}
        </p>
      )}
      {saved && (
        <p className="text-xs text-muted">
          {new Date(saved.savedAt).toLocaleString('ko-KR', {
            dateStyle: 'medium',
            timeStyle: 'short',
          })}
          에 저장함 ·{' '}
          <a className="text-primary underline" href={saved.url} target="_blank" rel="noreferrer">
            Notion에서 열기
          </a>
        </p>
      )}
      <fieldset disabled={running || starting || savingPreference} className="space-y-2">
        <legend className="sr-only">저장 방식</legend>
        {saved && (
          <div>
            <Option name={`${id}-mode`} checked={!replacing} onSelect={() => setReplace(false)}>
              새로 추가
            </Option>
            <Option name={`${id}-mode`} checked={replacing} onSelect={() => setReplace(true)}>
              이전에 저장한 내용 교체
            </Option>
          </div>
        )}
        {!intoRow && !(replacing && saved?.kind === 'page') && (
          <div>
            <div className="flex flex-wrap gap-x-4">
              {notionKindOptions
                .filter(({ value }) => !(replacing && value === 'page'))
                .map(({ value, label }) => (
                  <Option
                    key={value}
                    name={`${id}-kind`}
                    checked={layout === value}
                    onSelect={() => setKind(value)}
                  >
                    {label}
                  </Option>
                ))}
            </div>
            <p className="ui-setting-hint">
              이번 저장에만 적용돼요. 기본 방식은 설정의 계정·연결에서 바꿀 수 있어요.
            </p>
          </div>
        )}
        {replacing ? (
          <p className="text-xs text-amber-700 dark:text-amber-400">
            {saved?.kind === 'row'
              ? '이 회의의 행에 저장했던 내용을 휴지통으로 옮기고 새로 씁니다. 다른 칸과 직접 적은 줄은 남습니다.'
              : saved?.kind === 'inline'
                ? '이전에 저장한 블록을 휴지통으로 옮깁니다. 그 블록을 고친 내용은 사라지고, 사이에 새로 적은 줄은 남습니다.'
                : `이전 ${saved?.kind === 'page' ? '페이지' : '토글'}를 휴지통으로 옮깁니다. 그 안에 직접 적은 메모도 함께 옮겨집니다.`}
          </p>
        ) : (
          <>
            {lookupFailed && !matched && !table && (
              <p role="status" className="text-xs text-muted">
                일정을 불러오지 못했습니다. 이 회의의 저장 위치를 선택할 수 있어요.
              </p>
            )}
            {matched === undefined && !override && !table && (
              <div className="space-y-1.5">
                <p role="status" className="text-xs text-muted">
                  회의 일정에서 저장 위치를 찾는 중…
                </p>
                <IndeterminateProgress label="회의 일정에서 저장 위치를 찾는 중…" />
              </div>
            )}
            {picking || (matched === null && !override && !table) ? (
              <div className="space-y-2">
                <p className="text-xs font-medium text-ink">이 회의의 저장 위치 선택</p>
                <NotionPicker
                  oauth={!!connection.oauth && !connection.last4}
                  onPick={chooseDestination}
                  onAccessChanged={() => {
                    void load()
                    setLookupAttempt((attempt) => attempt + 1)
                  }}
                  onCancel={override || matched || table ? () => setPicking(false) : undefined}
                />
              </div>
            ) : (
              (matched || override || table) && (
                <div className="flex items-center justify-between gap-3">
                  <p className="min-w-0 break-words text-xs text-ink">
                    {table ? (
                      <>
                        <a href={table.url} target="_blank" rel="noreferrer" className="underline">
                          {table.title || '제목 없는 테이블'}
                        </a>{' '}
                        {sameRow ? '테이블의 이 회의 행에 이어서' : '테이블에 새 행으로'}
                      </>
                    ) : override ? (
                      <>
                        이 회의의 저장 위치 ·{' '}
                        {layout === 'page' ? describeParent(override) : describeTarget(override)}
                      </>
                    ) : (
                      matched && (
                        <>
                          <span>연결된 일정 · </span>
                          <a
                            href={matched.url}
                            target="_blank"
                            rel="noreferrer"
                            className="underline"
                          >
                            {matched.title}
                          </a>
                          {layout === 'page' ? ' 페이지 아래에 새 하위 페이지' : ''}
                        </>
                      )
                    )}
                  </p>
                  {!override && connection.table && matched && (
                    <button
                      type="button"
                      className="ui-button min-h-11"
                      onClick={() => setToSchedule(!toSchedule)}
                    >
                      {table ? '일정 위치로' : '테이블로'}
                    </button>
                  )}
                  {override && (matched || connection.table) && (
                    <button
                      type="button"
                      className="ui-button min-h-11"
                      onClick={async () => {
                        setStarting(true)
                        try {
                          await chooseDestination(null)
                        } catch (e) {
                          setError(apiErrorMessage(e, '저장 위치를 바꾸지 못했습니다.'))
                        } finally {
                          setStarting(false)
                        }
                      }}
                    >
                      {connection.table ? '테이블로' : '일정 위치로'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="ui-button ui-button-tinted min-h-11 shrink-0"
                    onClick={() => setPicking(true)}
                  >
                    바꾸기
                  </button>
                </div>
              )
            )}
          </>
        )}
      </fieldset>
      <div role="status" aria-live="polite" className="text-xs">
        {running && (
          <p className="text-muted">Notion에 쓰는 중…{progress} 창을 닫아도 계속됩니다.</p>
        )}
        {watching && job?.status === 'done' && (
          <p className="text-emerald-700 dark:text-emerald-400">
            {job.message ?? 'Notion에 저장했습니다.'}
          </p>
        )}
      </div>
      {(error || ((watching || job?.auto) && job?.status === 'failed')) && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">
          {error ?? job?.message}
        </p>
      )}
      <button
        type="button"
        className="ui-button ui-button-secondary min-h-11 w-full"
        disabled={
          !!contentNotice ||
          savingPreference ||
          running ||
          starting ||
          (!replacing && (picking || (!override && !matched && !table)))
        }
        onClick={save}
      >
        <Icon name="upload" className="h-4 w-4" />
        {running || starting ? '저장하는 중…' : 'Notion에 저장'}
      </button>
    </section>
  )
}
