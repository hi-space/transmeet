'use client'

import { useEffect, useId, useState, type FormEvent } from 'react'
import { api, apiErrorMessage, type NotionConnection } from '@/lib/api'
import NotionConnect from '@/components/NotionConnect'
import Switch from '@/components/ui/Switch'
import { notionKindOptions, type NotionExportPreference } from '@/types/notion'

const TOKEN_URL = 'https://www.notion.so/developers/tokens'

interface Props {
  /** 이미 불러온 연결 정보. 없으면 직접 불러온다. */
  initial?: NotionConnection
  onChange?: (connection: NotionConnection) => void
}

/** Notion 연결과 접근 권한. 토큰은 서버에만 저장하고 다시 보여 주지 않는다. */
export default function NotionSetting({ initial, onChange }: Props) {
  const [info, setInfo] = useState(initial)
  const [loadFailed, setLoadFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const id = useId()

  useEffect(() => {
    if (initial) return
    let active = true
    setLoadFailed(false)
    api.notion.status(true).then(
      (next) => active && setInfo(next),
      () => active && setLoadFailed(true)
    )
    return () => {
      active = false
    }
  }, [initial, attempt])

  // 연결 응답에는 저장 기본값이 없다
  const keepDefaults = (next: NotionConnection) =>
    setInfo((current) => ({
      exportKind: current?.exportKind,
      autoExport: current?.autoExport,
      ...next,
    }))
  const setDefault = async (
    preference: Exclude<NotionExportPreference, { exportContent: unknown }>
  ) => {
    const before = info
    setInfo((current) => current && { ...current, ...preference })
    setBusy(true)
    setError(null)
    try {
      await api.notion.setExportPreference(preference)
    } catch (cause) {
      setInfo(before)
      setError(apiErrorMessage(cause, '저장 기본값을 바꾸지 못했습니다. 다시 시도해 주세요.'))
    } finally {
      setBusy(false)
    }
  }

  const run = async (action: () => Promise<NotionConnection>, fallback: string) => {
    setBusy(true)
    setError(null)
    try {
      const next = await action()
      keepDefaults(next)
      setToken('')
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
    keepDefaults(next)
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
      <span className="ui-setting-label">Notion 연결</span>
      <p className="ui-setting-hint">
        TransMeet이 읽고 쓸 페이지를 Notion에서 허용해 주세요. 회의록을 저장할 페이지는 회의마다
        정합니다.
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
              {info.oauth && !info.last4 ? (
                <NotionConnect label="허용할 페이지 변경" onConnected={update} />
              ) : (
                <p className="ui-setting-hint">
                  Notion에서 일정이 있는 페이지의 연결 메뉴에 이 통합을 추가해 주세요.
                </p>
              )}
              {!initial && (
                <div className="space-y-3 border-t border-subtle pt-3">
                  <fieldset disabled={busy}>
                    <legend className="ui-setting-label mb-1">기본 저장 방식</legend>
                    {notionKindOptions.map(({ value, label }) => (
                      <label
                        key={value}
                        className="flex min-h-9 items-center gap-2 text-xs text-ink"
                      >
                        <input
                          type="radio"
                          name={`${id}-kind`}
                          checked={(info.exportKind ?? 'inline') === value}
                          onChange={() => void setDefault({ exportKind: value })}
                        />
                        {label}
                      </label>
                    ))}
                    <p className="ui-setting-hint">
                      저장할 때 이번만 다른 방식을 고를 수도 있어요.
                    </p>
                  </fieldset>
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="ui-setting-label">요약이 만들어지면 자동 저장</p>
                      <p className="ui-setting-hint">
                        회의에 연결된 일정 페이지에 요약을 저장해요. 회의마다 한 번만 저장하고, 녹음
                        중에는 저장하지 않아요.
                      </p>
                    </div>
                    <Switch
                      label="요약이 만들어지면 자동 저장"
                      checked={info.autoExport === true}
                      disabled={busy}
                      onChange={(autoExport) => void setDefault({ autoExport })}
                    />
                  </div>
                </div>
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
