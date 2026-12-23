'use client'

import { useEffect, useRef, useState } from 'react'
import { api, apiErrorMessage, type NotionConnection } from '@/lib/api'

// public/noprecache/notion-callback.html 이 이 이름으로 결과를 남긴다
const RESULT_KEY = 'transmeet-notion-oauth'
const FAILED = 'Notion 연결을 마치지 못했습니다. 다시 연결해 주세요.'

interface Props {
  label?: string
  onConnected: (connection: NotionConnection) => void
}

/** Notion 팝업에서 로그인하고 쓸 페이지를 고르게 한다. */
export default function NotionConnect({ label = 'Notion 연결하기', onConnected }: Props) {
  // 팝업을 연 뒤 돌아올 때까지의 state. 다른 창이 시작한 연결은 건드리지 않는다.
  const [pending, setPending] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 연결을 마치는 동안 부모가 다시 그려져도 결과를 놓치지 않는다
  const connected = useRef(onConnected)
  connected.current = onConnected

  useEffect(() => {
    if (!pending) return
    let active = true
    // 팝업은 같은 주소의 다른 창이라 localStorage 이벤트로 알 수 있다
    const receive = async (event: StorageEvent) => {
      if (event.key !== RESULT_KEY || !event.newValue) return
      const result = JSON.parse(event.newValue) as {
        code: string | null
        error: string | null
        state: string
      }
      if (result.state !== pending) return
      localStorage.removeItem(RESULT_KEY)
      if (!result.code) {
        setPending(null)
        setError(result.error === 'access_denied' ? 'Notion에서 연결을 취소했습니다.' : FAILED)
        return
      }
      setBusy(true)
      try {
        const next = await api.notion.finishOAuth({ code: result.code, state: result.state })
        if (active) connected.current(next)
      } catch (cause) {
        if (active) setError(apiErrorMessage(cause, FAILED))
      } finally {
        if (active) {
          setBusy(false)
          setPending(null)
        }
      }
    }
    window.addEventListener('storage', receive)
    return () => {
      active = false
      window.removeEventListener('storage', receive)
    }
  }, [pending])

  const connect = async () => {
    setError(null)
    // 홈 화면 앱은 팝업이 별도 저장소에서 열려 결과를 돌려받지 못한다. 연결은 계정에 저장된다.
    if ((navigator as { standalone?: boolean }).standalone) {
      setError('Safari에서 TransMeet을 열어 한 번 연결하면 이 앱에서도 쓸 수 있습니다.')
      return
    }
    // 클릭한 순간에 열어야 팝업 차단에 걸리지 않는다
    const popup = window.open('', 'transmeet-notion', 'width=620,height=780')
    if (!popup) {
      setError('팝업이 차단됐습니다. 이 사이트의 팝업을 허용한 뒤 다시 눌러 주세요.')
      return
    }
    setBusy(true)
    try {
      const { url, state } = await api.notion.startOAuth()
      setPending(state)
      popup.location.href = url
    } catch (cause) {
      popup.close()
      setError(apiErrorMessage(cause, 'Notion 창을 열지 못했습니다. 다시 시도해 주세요.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2">
      <button
        type="button"
        className="ui-button ui-button-primary min-h-11 w-full"
        disabled={busy}
        onClick={connect}
      >
        {busy ? '연결하는 중…' : pending ? 'Notion 창 다시 열기' : label}
      </button>
      <p role="status" className="ui-setting-hint">
        {pending
          ? '열린 Notion 창에서 쓸 페이지를 고르고 허용해 주세요.'
          : 'Notion 창에서 로그인하고 TransMeet이 쓸 페이지를 고릅니다.'}
      </p>
      {error && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  )
}
