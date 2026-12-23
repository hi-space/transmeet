import { useCallback, useEffect, useRef, useState } from 'react'
import type { MeetingReplyMessage, ReplyChoice } from '@/lib/websocket'

type Request = (id: string, signal: AbortSignal) => boolean | Promise<string>
type Response = {
  request: Request
  id: string
  phase: 'pending' | 'partial' | 'done' | 'error'
  text?: string
  choices?: ReplyChoice[]
}

/**
 * live 면 입력이 이어지는 동안에도 delay 마다 요청하고, 다음 요청에 밀린 결과도 latest 로 알려 준다.
 * 아니면 입력이 delay 만큼 멈췄을 때만 요청하고 이전 요청은 버린다.
 */
export function useReplyResult(
  request: Request | null,
  active: boolean,
  delay: number,
  prefix = '',
  live = false
) {
  const [response, setResponse] = useState<Response | null>(null)
  const [retry, setRetry] = useState<{ request: Request } | null>(null)
  const result = response?.request === request ? response : null
  const done = result?.phase === 'done'

  const [latest, setLatest] = useState<string | null>(null)
  const sent = useRef(new Map<string, number>())
  const order = useRef(0)
  const newest = useRef(0)
  const waitingSince = useRef<number | null>(null)

  /** 지금까지 보낸 요청의 결과를 latest 로 보여 주지 않는다 */
  const forget = useCallback(() => {
    sent.current.clear()
    setLatest(null)
  }, [])

  const receive = useCallback((message: MeetingReplyMessage) => {
    const arrived = sent.current.get(message.messageId)
    // 응답 순서가 바뀌어도 더 나중에 쓴 글의 번역을 남긴다
    if (arrived !== undefined && message.phase !== 'error' && message.text?.trim()) {
      if (arrived >= newest.current && message.phase === 'done') setLatest(message.text)
      newest.current = Math.max(newest.current, arrived)
    }
    if (message.phase === 'done' || message.phase === 'error')
      sent.current.delete(message.messageId)
    setResponse((current) => {
      if (
        !current ||
        current.id !== message.messageId ||
        current.phase === 'done' ||
        current.phase === 'error'
      )
        return current
      return {
        request: current.request,
        id: current.id,
        phase: message.phase,
        text: message.phase === 'error' ? undefined : message.text,
        choices: message.phase === 'done' ? message.choices : undefined,
      }
    })
  }, [])

  useEffect(() => {
    if (!active || !request || done) {
      waitingSince.current = null
      return
    }
    const now = Date.now()
    waitingSince.current ??= now
    const wait = live ? Math.max(0, waitingSince.current + delay - now) : delay
    const id = prefix + crypto.randomUUID()
    const controller = new AbortController()
    let cancelled = false
    let deadline: ReturnType<typeof setTimeout>
    const complete = (text: string) => {
      if (!cancelled || (live && text.trim()))
        receive(
          text.trim()
            ? { type: 'meeting_reply', messageId: id, phase: 'done', text }
            : { type: 'meeting_reply', messageId: id, phase: 'error' }
        )
    }
    const timer = setTimeout(
      () => {
        waitingSince.current = null
        if (live) sent.current.set(id, ++order.current)
        setResponse({ id, request, phase: 'pending' })
        try {
          const started = request(id, controller.signal)
          if (typeof started !== 'boolean') void started.then(complete, () => complete(''))
          else if (!started) complete('')
          else deadline = setTimeout(() => complete(''), 22000)
        } catch {
          complete('')
        }
      },
      retry?.request === request ? 0 : wait
    )
    return () => {
      cancelled = true
      controller.abort()
      clearTimeout(timer)
      clearTimeout(deadline)
    }
  }, [request, active, delay, prefix, live, done, retry, receive])

  return { result, latest, forget, receive, runNow: () => request && setRetry({ request }) }
}
