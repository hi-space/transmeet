'use client'

import { useEffect, useId, useState, type FormEvent } from 'react'
import { api, apiErrorMessage, type NotionConnection } from '@/lib/api'
import NotionConnect from '@/components/NotionConnect'
import NotionPicker from '@/components/NotionPicker'

const TOKEN_URL = 'https://www.notion.so/developers/tokens'

/** 저장 위치를 사람이 읽는 말로. */
export function describeTarget({ title, place }: NonNullable<NotionConnection['target']>): string {
  const name = title ? `‘${title}’` : '제목 없는 위치'
  return { page: `${name} 페이지 맨 아래`, inside: `${name} 안`, after: `${name} 바로 뒤` }[place]
}

/** 새 하위 페이지가 생길 곳. */
export function describeParent({ title, place }: NonNullable<NotionConnection['target']>): string {
  if (!title) return '고른 위치가 있는 페이지의 하위'
  return place === 'page' ? `‘${title}’ 페이지의 하위` : `‘${title}’ 블록이 있는 페이지의 하위`
}

interface Props {
  /** 이미 불러온 연결 정보. 없으면 직접 불러온다. */
  initial?: NotionConnection
  onChange?: (connection: NotionConnection) => void
}

/** Notion 연결과 회의록을 넣을 위치. 토큰은 서버에만 저장하고 다시 보여 주지 않는다. */
export default function NotionSetting({ initial, onChange }: Props) {
  const [info, setInfo] = useState(initial)
  const [loadFailed, setLoadFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [token, setToken] = useState('')
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const id = useId()

  useEffect(() => {
    if (initial) return
    let active = true
    setLoadFailed(false)
    api.notion.status().then(
      (next) => active && setInfo(next),
      () => active && setLoadFailed(true)
    )
    return () => {
      active = false
    }
  }, [initial, attempt])

  const run = async (action: () => Promise<NotionConnection>, fallback: string) => {
    setBusy(true)
    setError(null)
    try {
      const next = await action()
      setInfo(next)
      setToken('')
      setEditing(false)
      onChange?.(next)
    } catch (cause) {
      setError(apiErrorMessage(cause, fallback))
    } finally {
      setBusy(false)
    }
  }

  const connect = (event: FormEvent) => {
    event.preventDefault()
    void run(
      () => api.notion.update({ token: token.trim() }),
      'Notion에 연결하지 못했습니다. 다시 시도해 주세요.'
    )
  }
  const update = (next: NotionConnection) => {
    setInfo(next)
    setEditing(false)
    setError(null)
    onChange?.(next)
  }
  const disconnect = () =>
    run(async () => {
      await api.notion.disconnect()
      return { connected: false, oauth: info?.oauth }
    }, '연결을 해제하지 못했습니다. 다시 시도해 주세요.')

  const tokenForm = (
    <form className="space-y-2" onSubmit={connect}>
      <label htmlFor={`${id}-token`} className="block text-xs text-ink">
        Notion 토큰
      </label>
      <div className="flex gap-2">
        <input
          id={`${id}-token`}
          className="ui-input min-w-0 flex-1"
          type="password"
          autoComplete="off"
          spellCheck={false}
          required
          maxLength={500}
          value={token}
          onChange={(event) => setToken(event.target.value)}
        />
        <button
          type="submit"
          className="ui-button ui-button-primary min-h-11 shrink-0"
          disabled={busy || !token.trim()}
        >
          {busy ? '확인 중…' : '연결'}
        </button>
      </div>
      <p className="ui-setting-hint">
        <a className="text-primary underline" href={TOKEN_URL} target="_blank" rel="noreferrer">
          Notion 토큰 페이지
        </a>
        에서 콘텐츠 읽기·생성·업데이트 권한을 켠 토큰을 만들어 붙여 넣으세요. 토큰은 암호화해
        보관하고 화면에 다시 표시하지 않습니다.
      </p>
    </form>
  )

  return (
    <div className="space-y-2">
      <span className="ui-setting-label">Notion에 저장</span>
      <p className="ui-setting-hint">
        녹음 시간에 맞는 일정을 찾아 요약에 반영하고, 회의록을 그 일정에 저장합니다. 일정을 찾지
        못했을 때 사용할 기본 저장 위치도 지정할 수 있습니다.
      </p>
      {!info ? (
        loadFailed ? (
          <button
            type="button"
            className="ui-button ui-button-tinted min-h-11"
            onClick={() => setAttempt((value) => value + 1)}
          >
            Notion 연결 다시 불러오기
          </button>
        ) : (
          <p role="status" className="text-xs text-muted">
            불러오는 중…
          </p>
        )
      ) : (
        <div className="space-y-3 rounded-lg border border-border p-3">
          {!info.connected ? (
            info.oauth ? (
              <>
                <NotionConnect onConnected={update} />
                <details>
                  <summary className="min-h-9 cursor-pointer text-xs leading-9 text-muted">
                    토큰으로 연결
                  </summary>
                  {tokenForm}
                </details>
              </>
            ) : (
              tokenForm
            )
          ) : (
            <>
              <div className="flex items-center justify-between gap-3">
                <p className="min-w-0 break-words text-xs text-ink">
                  연결됨{info.workspace ? ` · ${info.workspace}` : ''}{' '}
                  {info.last4 && <span className="text-muted">(토큰 끝 {info.last4})</span>}
                </p>
                <button
                  type="button"
                  className="ui-button ui-button-secondary min-h-11 shrink-0"
                  disabled={busy}
                  onClick={disconnect}
                >
                  연결 해제
                </button>
              </div>
              {info.target && !editing ? (
                <div className="flex items-center justify-between gap-3">
                  <p className="min-w-0 break-words text-xs text-ink">
                    저장 위치: {describeTarget(info.target)}
                  </p>
                  <button
                    type="button"
                    className="ui-button ui-button-tinted min-h-11 shrink-0"
                    disabled={busy}
                    onClick={() => setEditing(true)}
                  >
                    바꾸기
                  </button>
                </div>
              ) : (
                <NotionPicker
                  oauth={!!info.oauth && !info.last4}
                  onPicked={update}
                  onCancel={info.target ? () => setEditing(false) : undefined}
                />
              )}
            </>
          )}
          {error && (
            <p role="alert" className="text-xs text-red-600 dark:text-red-400">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
