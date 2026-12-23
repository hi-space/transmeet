'use client'

import { useEffect, useId, useState, type FormEvent } from 'react'
import { api, apiErrorMessage, type NotionConnection } from '@/lib/api'

const TOKEN_URL = 'https://www.notion.so/developers/tokens'

/** 저장 위치를 사람이 읽는 말로. */
export function describeTarget({ title, place }: NonNullable<NotionConnection['target']>): string {
  const name = title ? `‘${title}’` : '제목 없는 위치'
  return { page: `${name} 페이지 맨 아래`, inside: `${name} 안`, after: `${name} 바로 뒤` }[place]
}

interface Props {
  /** 이미 불러온 연결 정보. 없으면 직접 불러온다. */
  initial?: NotionConnection
  onChange?: (connection: NotionConnection) => void
}

/** Notion 토큰과 회의록을 넣을 기본 위치. 토큰은 서버에만 저장하고 다시 보여 주지 않는다. */
export default function NotionSetting({ initial, onChange }: Props) {
  const [info, setInfo] = useState(initial)
  const [loadFailed, setLoadFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [token, setToken] = useState('')
  const [link, setLink] = useState('')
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
      setLink('')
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
  const saveTarget = (event: FormEvent) => {
    event.preventDefault()
    void run(
      () => api.notion.update({ targetUrl: link.trim() }),
      '위치를 확인하지 못했습니다. 다시 시도해 주세요.'
    )
  }
  const disconnect = () =>
    run(async () => {
      await api.notion.disconnect()
      return { connected: false }
    }, '연결을 해제하지 못했습니다. 다시 시도해 주세요.')

  return (
    <div className="space-y-2">
      <span className="ui-setting-label">Notion에 저장</span>
      <p className="ui-setting-hint">
        회의록 내보내기에서 요약과 회의 페이지를 내 Notion에 넣습니다.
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
                <a
                  className="text-primary underline"
                  href={TOKEN_URL}
                  target="_blank"
                  rel="noreferrer"
                >
                  Notion 토큰 페이지
                </a>
                에서 콘텐츠 읽기·생성·업데이트 권한을 켠 토큰을 만들어 붙여 넣으세요. 토큰은
                암호화해 보관하고 화면에 다시 표시하지 않습니다.
              </p>
            </form>
          ) : (
            <>
              <div className="flex items-center justify-between gap-3">
                <p className="min-w-0 break-words text-xs text-ink">
                  연결됨{info.workspace ? ` · ${info.workspace}` : ''}{' '}
                  <span className="text-muted">(토큰 끝 {info.last4})</span>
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
                    기본 위치: {describeTarget(info.target)}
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
                <form className="space-y-2" onSubmit={saveTarget}>
                  <label htmlFor={`${id}-link`} className="block text-xs text-ink">
                    회의록을 넣을 페이지나 블록의 링크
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
                      className="ui-button ui-button-primary min-h-11 shrink-0"
                      disabled={busy || !link.trim()}
                    >
                      {busy ? '확인 중…' : '저장'}
                    </button>
                  </div>
                  <p className="ui-setting-hint">
                    페이지 링크는 맨 아래에, 토글·목록의 블록 링크는 그 안에, 다른 블록은 바로 뒤에
                    넣습니다.
                  </p>
                </form>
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
