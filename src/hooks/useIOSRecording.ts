'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { AUTH_SESSION_REFRESHED_EVENT } from '@/lib/cognito'
import {
  iosRecordingChannel,
  iosRecordingCommand,
  type IOSRecordingState,
} from '@/lib/iosRecording'
import type { WsServerMessage } from '@/lib/websocket'

const idle: IOSRecordingState = { phase: 'idle', meetingId: null }

export function useIOSRecording(
  meetingId: string,
  signedIn: boolean,
  onMessage: (event: WsServerMessage) => void,
  reload: (id: string) => void
) {
  const [available, setAvailable] = useState(false)
  const [state, setState] = useState<IOSRecordingState>(idle)
  const [error, setError] = useState('')
  const handlers = useRef({ meetingId, onMessage, reload })
  handlers.current = { meetingId, onMessage, reload }

  useEffect(() => {
    if (!iosRecordingChannel()) return
    setAvailable(true)
    if (!signedIn) return
    let alive = true
    const sync = async (retryPending = false) => {
      try {
        const snapshot = await iosRecordingCommand('status')
        if (alive) setState(snapshot)
        if (
          alive &&
          retryPending &&
          snapshot.phase === 'pending' &&
          snapshot.meetingId === handlers.current.meetingId
        ) {
          const drained = await iosRecordingCommand('retry', { meetingId: snapshot.meetingId })
          if (alive) setState(drained)
        }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e))
      }
    }
    const receive = (event: Event) => {
      const detail = (event as CustomEvent).detail
      if (!detail) return
      if (detail.state) setState(detail.state)
      if (detail.meetingId === handlers.current.meetingId && detail.event) {
        handlers.current.onMessage(detail.event)
      }
    }
    let wasHidden = false
    let lastReturn = 0
    const returned = () => {
      if (Date.now() - lastReturn < 1000) return
      lastReturn = Date.now()
      void sync(true)
      if (handlers.current.meetingId) handlers.current.reload(handlers.current.meetingId)
    }
    const visibility = () => {
      if (document.hidden) {
        wasHidden = true
        return
      }
      if (wasHidden) returned()
      wasHidden = false
    }
    void sync()
    // Cognito rotates tokens on getSession. Refresh before a connection loss requires a new handshake.
    const refresh = () => {
      void sync()
    }
    const timer = window.setInterval(refresh, 20 * 60 * 1000)
    window.addEventListener('transmeet:native-recording', receive)
    window.addEventListener('transmeet:native-foreground', returned)
    window.addEventListener(AUTH_SESSION_REFRESHED_EVENT, refresh)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      alive = false
      window.clearInterval(timer)
      window.removeEventListener('transmeet:native-recording', receive)
      window.removeEventListener('transmeet:native-foreground', returned)
      window.removeEventListener(AUTH_SESSION_REFRESHED_EVENT, refresh)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [signedIn])

  useEffect(() => {
    if (!available || !signedIn || !meetingId) return
    let current = true
    iosRecordingCommand('select', { meetingId })
      .then(async (snapshot) => {
        if (!current) return
        setError('')
        setState(snapshot)
        if (snapshot.phase === 'pending' && snapshot.meetingId === meetingId) {
          const drained = await iosRecordingCommand('retry', { meetingId })
          if (current) setState(drained)
        }
      })
      .catch((e) => {
        if (current) setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      current = false
    }
  }, [available, signedIn, meetingId])

  const command = useCallback(
    async (action: string, fields: Record<string, unknown> = {}) => {
      setError('')
      try {
        setState(await iosRecordingCommand(action, { meetingId, ...fields }))
        return true
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
        return false
      }
    },
    [meetingId]
  )
  return { available, state, error, command }
}
