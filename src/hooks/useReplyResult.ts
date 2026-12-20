import { useCallback, useEffect, useState } from 'react'
import type { MeetingReplyMessage, ReplyChoice } from '@/lib/websocket'

type Request = (id: string, signal: AbortSignal) => boolean | Promise<string>
type Response = {
  request: Request
  id: string
  phase: 'pending' | 'partial' | 'done' | 'error'
  text?: string
  choices?: ReplyChoice[]
}

export function useReplyResult(
  request: Request | null,
  active: boolean,
  delay: number,
  prefix = ''
) {
  const [response, setResponse] = useState<Response | null>(null)
  const [retry, setRetry] = useState<{ request: Request } | null>(null)
  const result = response?.request === request ? response : null
  const done = result?.phase === 'done'

  const receive = useCallback((message: MeetingReplyMessage) => {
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
    if (!active || !request || done) return
    const id = prefix + crypto.randomUUID()
    const controller = new AbortController()
    let cancelled = false
    let deadline: ReturnType<typeof setTimeout>
    const complete = (text: string) => {
      if (!cancelled)
        receive(
          text.trim()
            ? { type: 'meeting_reply', messageId: id, phase: 'done', text }
            : { type: 'meeting_reply', messageId: id, phase: 'error' }
        )
    }
    const timer = setTimeout(
      () => {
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
      retry?.request === request ? 0 : delay
    )
    return () => {
      cancelled = true
      controller.abort()
      clearTimeout(timer)
      clearTimeout(deadline)
    }
  }, [request, active, delay, prefix, done, retry, receive])

  return { result, receive, runNow: () => request && setRetry({ request }) }
}
