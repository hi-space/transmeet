'use client'

import { useState, useRef, useCallback, useEffect } from 'react'
import type { WsStatus, WsServerMessage } from '@/lib/websocket'
import { AUTH_SESSION_REFRESHED_EVENT, getIdToken } from '@/lib/cognito'
import type { SttProvider } from '@/lib/sttProviders'
import type { SourceLanguage, TranslationTarget } from '@/lib/speechLanguages'
import type { PageStyle } from '@/lib/pageStyles'
import type { SummaryStyle } from '@/lib/summaryStyles'
import { AudioBacklog, type AudioChunk } from '@/lib/audioBacklog'

const RECONNECT_DELAY_MS = 2000
const RECONNECT_MAX_DELAY_MS = 15000
const MAX_RECONNECT_ATTEMPTS = 200
// 온라인인데도 토큰을 계속 못 얻으면 로그인이 만료된 것으로 본다
const MAX_TOKEN_FAILURES = 5
const PING_INTERVAL_MS = 10000
const PONG_TIMEOUT_MS = 25000
// 보관한 녹음은 실시간 오디오를 밀어내지 않게 조금씩 보낸다
const RECOVERY_INTERVAL_MS = 250
const RECOVERY_BATCH = 4
const RECOVERY_RETRY_MS = 5000
const RECOVERY_MAX_BUFFERED = 256 * 1024
// 백엔드가 토큰 없음·검증 실패로 닫는 코드 (backend/app/ws_handler.py WS_CLOSE_UNAUTHORIZED). 재연결해도 소용없다.
const WS_CLOSE_UNAUTHORIZED = 4401

interface UseWebSocketOptions {
  meetingId?: string
  onMessage: (msg: WsServerMessage) => void
}

/** 서버로 보내지 못해 이 기기에 보관 중인 녹음 */
export interface HeldAudio {
  ms: number
  overflowed: boolean
  error?: string
}

export function useWebSocket({ meetingId, onMessage }: UseWebSocketOptions) {
  const [status, setStatus] = useState<WsStatus>('disconnected')

  const wsRef = useRef<WebSocket | null>(null)
  const reconnectCountRef = useRef(0)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const keepaliveRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const pongTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const onMessageRef = useRef(onMessage)
  const meetingIdRef = useRef(meetingId)
  const captureStart = useRef<{ meetingId?: string; time: string }>()
  // Track whether the current session should reconnect on unexpected close
  const shouldReconnectRef = useRef(false)
  // Track the meetingId of the active connection to avoid redundant reconnects
  const connectedMeetingIdRef = useRef<string | undefined>(undefined)
  // connect 가 토큰을 기다리는 사이 다른 connect/disconnect 가 오면 먼저 시작한 시도를 버린다
  const connectSeqRef = useRef(0)
  const authRevisionRef = useRef(0)
  const refreshedTokenRef = useRef('')
  const authenticatedSocketRef = useRef<WebSocket | null>(null)
  const [heldAudio, setHeldAudio] = useState<HeldAudio>({ ms: 0, overflowed: false })
  const backlogRef = useRef<AudioBacklog | null>(null)
  // startRecording 을 보낸 소켓. 그 전에 보낸 오디오는 서버가 버리므로 보관한다.
  const recordingSocketRef = useRef<WebSocket | null>(null)
  const recoveryTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const lostConnectionRef = useRef(false)
  const loseConnectionRef = useRef<((reason: string) => void) | null>(null)

  const backlog = useCallback(() => {
    backlogRef.current ??= new AudioBacklog(crypto.randomUUID())
    return backlogRef.current
  }, [])
  const publishHeld = useCallback((error?: string) => {
    const current = backlogRef.current
    if (!current) return
    setHeldAudio((previous) => {
      const next = {
        ms: current.heldMs,
        overflowed: current.overflowed,
        error: error ?? previous.error,
      }
      return next.ms === previous.ms &&
        next.overflowed === previous.overflowed &&
        next.error === previous.error
        ? previous
        : next
    })
  }, [])

  const sendHeld = useCallback(
    (ws: WebSocket, limit: number) => {
      const current = backlog()
      for (const chunk of current.take(limit)) {
        ws.send(
          JSON.stringify({
            action: 'recoverAudio',
            audioStream: current.streamId,
            audioSeq: chunk.seq,
            meetingId: chunk.meetingId,
            capturedAt: chunk.capturedAt,
            sentAt: Date.now(),
            audioData: chunk.audio,
            ...chunk.settings,
          })
        )
      }
    },
    [backlog]
  )

  /** 이 소켓에 걸린 타이머를 정리하고, 확인받지 못한 녹음을 보관함으로 옮긴다. */
  const releaseSocket = useCallback(() => {
    for (const ref of [keepaliveRef, recoveryTimerRef]) {
      if (ref.current) clearInterval(ref.current)
      ref.current = null
    }
    if (pongTimeoutRef.current) {
      clearTimeout(pongTimeoutRef.current)
      pongTimeoutRef.current = null
    }
    wsRef.current = null
    recordingSocketRef.current = null
    connectedMeetingIdRef.current = undefined
    backlogRef.current?.connectionLost()
    publishHeld()
  }, [publishHeld])

  useEffect(() => {
    const refreshAuth = (event: Event) => {
      const token = (event as CustomEvent<string>).detail
      if (typeof token !== 'string' || !token) return
      refreshedTokenRef.current = token
      authRevisionRef.current++
      const ws = wsRef.current
      if (ws?.readyState === WebSocket.OPEN && authenticatedSocketRef.current === ws) {
        ws.send(JSON.stringify({ action: 'refreshAuth', token }))
      }
    }
    window.addEventListener(AUTH_SESSION_REFRESHED_EVENT, refreshAuth)
    return () => window.removeEventListener(AUTH_SESSION_REFRESHED_EVENT, refreshAuth)
  }, [])

  useEffect(() => {
    onMessageRef.current = onMessage
  }, [onMessage])

  useEffect(() => {
    meetingIdRef.current = meetingId
  }, [meetingId])

  const connect = useCallback(() => {
    const endpoint = process.env.NEXT_PUBLIC_WS_ENDPOINT
    if (!endpoint) {
      setStatus('error')
      return
    }

    const targetMeetingId = meetingIdRef.current

    // Skip if already open or connecting to the same meeting
    const existing = wsRef.current
    if (
      existing &&
      (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING) &&
      connectedMeetingIdRef.current === targetMeetingId
    ) {
      return
    }

    // Clear any pending reconnect timer to avoid duplicate connections
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }

    // Clean up any existing connection
    if (wsRef.current) {
      const previous = wsRef.current
      previous.onclose = null
      previous.onmessage = null
      previous.close(1000)
      releaseSocket()
    }

    const scheduleReconnect = (reason: string) => {
      if (reconnectCountRef.current >= MAX_RECONNECT_ATTEMPTS) {
        console.error('[WS] Max reconnect attempts reached, giving up')
        setStatus('error')
        shouldReconnectRef.current = false
        return
      }
      reconnectCountRef.current++
      const delay = Math.min(RECONNECT_DELAY_MS * reconnectCountRef.current, RECONNECT_MAX_DELAY_MS)
      console.warn(
        '[WS] %s, reconnecting in %dms (attempt %d/%d)',
        reason,
        delay,
        reconnectCountRef.current,
        MAX_RECONNECT_ATTEMPTS
      )
      setStatus('connecting')
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null
        connect()
      }, delay)
    }

    shouldReconnectRef.current = true
    connectedMeetingIdRef.current = targetMeetingId

    const url = targetMeetingId
      ? `${endpoint}?meetingId=${encodeURIComponent(targetMeetingId)}`
      : endpoint
    const seq = ++connectSeqRef.current
    const authRevision = authRevisionRef.current

    setStatus('connecting')
    getIdToken().then((token) => {
      if (seq !== connectSeqRef.current || !shouldReconnectRef.current) return
      if (!token && process.env.NEXT_PUBLIC_COGNITO_USER_POOL_ID) {
        // 오프라인이면 만료된 토큰을 갱신하지 못한다. 빈 토큰으로 붙으면 4401 로 끝나 다시 시도하지 않는다.
        if (navigator.onLine && reconnectCountRef.current >= MAX_TOKEN_FAILURES) {
          setStatus('error')
          shouldReconnectRef.current = false
        } else {
          scheduleReconnect('No valid session token')
        }
        return
      }
      const ws = new WebSocket(url)
      wsRef.current = ws

      ws.onopen = () => {
        // 첫 메시지는 인증 — 서버는 이걸 확인한 뒤에야 다른 메시지를 읽는다.
        // 토큰을 URL 에 싣지 않는 건 접속 로그에 남지 않게 하려는 것이다.
        const currentToken =
          authRevisionRef.current === authRevision ? token : refreshedTokenRef.current
        ws.send(JSON.stringify({ action: 'auth', token: currentToken }))
        authenticatedSocketRef.current = ws
        if (lostConnectionRef.current) {
          // 끊긴 사이 서버가 마무리한 발화를 받는다
          ws.send(JSON.stringify({ action: 'resume' }))
          lostConnectionRef.current = false
        }
        recoveryTimerRef.current = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < RECOVERY_MAX_BUFFERED)
            sendHeld(ws, RECOVERY_BATCH)
        }, RECOVERY_INTERVAL_MS)
        // Reset counter only on successful connection (preserves backoff on reconnect)
        reconnectCountRef.current = 0
        setStatus('connected')
        // 응답이 없으면 끊긴 것으로 본다. 이미 기다리는 중이면 타이머를 다시 걸지 않는다 —
        // ping 마다 새로 걸면 만료되지 않아 조용히 끊긴 연결을 알아채지 못한다.
        keepaliveRef.current = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return
          ws.send(JSON.stringify({ action: 'ping' }))
          pongTimeoutRef.current ??= setTimeout(
            () => loseConnection('Pong timeout'),
            PONG_TIMEOUT_MS
          )
        }, PING_INTERVAL_MS)
      }

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string) as WsServerMessage
          if (pongTimeoutRef.current) {
            clearTimeout(pongTimeoutRef.current)
            pongTimeoutRef.current = null
          }
          if (msg.type === 'pong') {
            if (typeof msg.audioSeq === 'number') backlogRef.current?.confirm(msg.audioSeq)
            return
          }
          if (msg.type === 'recover_ack') {
            const current = backlog()
            if (msg.audioStream !== current.streamId) return
            if (msg.retry) {
              setTimeout(() => current.release(msg.audioSeq), RECOVERY_RETRY_MS)
              return
            }
            const finished = current.ack(msg.audioSeq)
            if (finished) {
              ws.send(
                JSON.stringify({
                  action: 'recoverEnd',
                  meetingId: finished,
                  audioStream: current.streamId,
                })
              )
            }
            publishHeld(msg.error)
            return
          }
          onMessageRef.current(msg)
        } catch (err) {
          console.error('[WS] Failed to parse message:', err)
        }
      }

      const handleClose = (code: number, reason: string) => {
        releaseSocket()

        // Normal close (code 1000) or explicitly disconnected
        if (!shouldReconnectRef.current || code === 1000) {
          setStatus('disconnected')
          return
        }

        lostConnectionRef.current = true
        if (code === WS_CLOSE_UNAUTHORIZED) {
          console.error('[WS] Unauthorized — not reconnecting')
          setStatus('error')
          shouldReconnectRef.current = false
          return
        }
        scheduleReconnect(reason)
      }
      ws.onclose = (event) => handleClose(event.code, `Unexpected close (code=${event.code})`)

      // 죽은 네트워크에서는 close() 를 불러도 onclose 가 한참 뒤에 온다. 기다리지 않고 바로 정리한다.
      const loseConnection = (reason: string) => {
        if (wsRef.current !== ws) return
        ws.onopen = null
        ws.onclose = null
        ws.onmessage = null
        ws.close()
        handleClose(1006, reason)
      }
      loseConnectionRef.current = loseConnection

      ws.onerror = () => {
        // onerror always precedes onclose; let onclose handle state transition
      }
    })
  }, [backlog, publishHeld, releaseSocket, sendHeld]) // stable — all deps via refs

  useEffect(() => {
    const offline = () => loseConnectionRef.current?.('Browser went offline')
    const online = () => {
      // 대기 시간을 다 채우지 않고 바로 다시 붙는다
      if (!reconnectTimerRef.current) return
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
      connect()
    }
    window.addEventListener('offline', offline)
    window.addEventListener('online', online)
    return () => {
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', online)
    }
  }, [connect])

  useEffect(() => {
    if (!heldAudio.error) return
    const timer = setTimeout(
      () => setHeldAudio((previous) => ({ ...previous, error: undefined })),
      15000
    )
    return () => clearTimeout(timer)
  }, [heldAudio.error])

  // 보관한 녹음은 이 탭의 메모리에만 있다
  const hasHeldAudio = heldAudio.ms > 0
  useEffect(() => {
    if (!hasHeldAudio) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [hasHeldAudio])

  const disconnect = useCallback(() => {
    connectSeqRef.current++
    shouldReconnectRef.current = false
    reconnectCountRef.current = MAX_RECONNECT_ATTEMPTS

    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }

    if (wsRef.current) {
      wsRef.current.close(1000)
      wsRef.current = null
    }

    setStatus('disconnected')
  }, [])

  const sendAudio = useCallback(
    (
      audioBase64: string,
      speaker: string = 'speaker1',
      sourceLang?: SourceLanguage,
      translationTarget?: TranslationTarget,
      modelId?: string
    ): boolean => {
      const meetingId = meetingIdRef.current
      if (!process.env.NEXT_PUBLIC_WS_ENDPOINT || !meetingId) return false
      const current = backlog()
      const settings: AudioChunk['settings'] = {
        ...(sourceLang && { sourceLang }),
        ...(translationTarget && { translationTarget }),
        ...(modelId && { modelId }),
      }
      const chunk = current.create(meetingId, audioBase64, settings, Date.now())
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN || recordingSocketRef.current !== ws) {
        current.hold(chunk)
        publishHeld()
        return false
      }

      ws.send(
        JSON.stringify({
          action: 'sendAudio',
          audioData: audioBase64,
          audioStream: current.streamId,
          audioSeq: chunk.seq,
          meetingId,
          speaker,
          ...settings,
        })
      )
      current.sent(chunk)
      return true
    },
    [backlog, publishHeld]
  )

  const startRecording = useCallback(
    (opts: {
      sttProvider: string
      /** Opt into the model stream only after discovering its backend capability. */
      sttStreaming?: boolean
      sourceLang?: SourceLanguage
      translationTarget?: TranslationTarget
      modelId?: string
      speaker?: string
      translationTiming?: string
    }): void => {
      const meetingId = meetingIdRef.current
      if (!captureStart.current || captureStart.current.meetingId !== meetingId) {
        captureStart.current = { meetingId, time: new Date().toISOString() }
      }
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      ws.send(
        JSON.stringify({
          action: 'startRecording',
          meetingId,
          recordingStartedAt: captureStart.current.time,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          ...opts,
        })
      )
      recordingSocketRef.current = ws
    },
    [] // stable — all deps via refs
  )

  const stopRecording = useCallback((): void => {
    captureStart.current = undefined
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    ws.send(JSON.stringify({ action: 'stopRecording', meetingId: meetingIdRef.current }))
  }, [])

  const refreshRecordingSchedule = useCallback((meetingId: string, revision?: string) => {
    const ws = wsRef.current
    if (ws?.readyState === WebSocket.OPEN && connectedMeetingIdRef.current === meetingId)
      ws.send(JSON.stringify({ action: 'refreshRecordingSchedule', meetingId, revision }))
  }, [])

  const retryRecordingSchedule = useCallback((meetingId: string) => {
    const ws = wsRef.current
    if (ws?.readyState !== WebSocket.OPEN || connectedMeetingIdRef.current !== meetingId)
      return false
    ws.send(JSON.stringify({ action: 'retryRecordingSchedule', meetingId }))
    return true
  }, [])

  const sendSttRequest = useCallback(
    (action: 'prepareStt' | 'sttStatus', provider: SttProvider) => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return false
      ws.send(JSON.stringify({ action, sttProvider: provider }))
      return true
    },
    []
  )

  const prepareStt = useCallback(
    (provider: SttProvider) => sendSttRequest('prepareStt', provider),
    [sendSttRequest]
  )
  const requestSttStatus = useCallback(
    (provider: SttProvider) => sendSttRequest('sttStatus', provider),
    [sendSttRequest]
  )

  const sendSummarize = useCallback(
    (
      meetingId: string,
      messages?: { speaker: string; original: string; timestamp?: string }[],
      summaryStyle?: SummaryStyle
    ): boolean => {
      const ws = wsRef.current
      if (ws?.readyState !== WebSocket.OPEN || connectedMeetingIdRef.current !== meetingId)
        return false
      ws.send(
        JSON.stringify({
          action: 'summarize',
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          meetingId,
          ...(summaryStyle && { summaryStyle }),
          ...(messages && { messages }),
        })
      )
      return true
    },
    []
  )

  // 미팅 페이지 생성 — 녹음 중이면 아직 저장되지 않은 메시지를 함께 보낸다
  const sendGeneratePage = useCallback(
    (
      meetingId: string,
      messages?: {
        speaker: string
        original: string
        translation?: string
        timestamp?: string
        detectedLanguage?: string
      }[],
      pageStyle?: PageStyle
    ): boolean => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return false
      ws.send(
        JSON.stringify({
          action: 'generate_page',
          meetingId,
          ...(pageStyle && { pageStyle }),
          ...(messages && { messages }),
        })
      )
      return true
    },
    []
  )

  // discover는 시작 이벤트를 놓친 자동 생성도 찾는다. 생성 이력이 없어도 오류가 아니다.
  const sendPageStatus = useCallback((meetingId: string, discover = false): boolean => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    ws.send(JSON.stringify({ action: 'page_status', meetingId, ...(discover && { discover }) }))
    return true
  }, [])

  // 미팅 종료: 오디오 → 요약 → 페이지 자동 생성·(켜져 있으면) 메일
  const sendEndMeeting = useCallback(
    (
      meetingId: string,
      emailOnEnd: boolean,
      messages?: {
        speaker: string
        original: string
        translation?: string
        timestamp?: string
        detectedLanguage?: string
      }[],
      summaryStyle?: SummaryStyle,
      pageStyle?: PageStyle
    ): boolean => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return false
      // 끊긴 동안의 녹음을 먼저 다 보내야 요약과 페이지에 들어간다. 서버가 받아쓰기를 기다린다.
      sendHeld(ws, Infinity)
      ws.send(
        JSON.stringify({
          action: 'endMeeting',
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          meetingId,
          emailOnEnd,
          ...(summaryStyle && { summaryStyle }),
          ...(pageStyle && { pageStyle }),
          ...(messages && { messages }),
        })
      )
      return true
    },
    [sendHeld]
  )

  // 그 순간까지의 녹음을 합친 MP3 서명 URL 을 요청한다 — 응답은 audio_ready
  const sendPrepareAudio = useCallback((meetingId: string): boolean => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    ws.send(JSON.stringify({ action: 'prepare_audio', meetingId }))
    return true
  }, [])

  // 파일 가져오기 — importUploadUrl / startImport 를 그대로 보낸다
  const sendImportAction = useCallback((payload: Record<string, unknown>): boolean => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    ws.send(JSON.stringify(payload))
    return true
  }, [])

  const sendUnpublishPage = useCallback((meetingId: string): boolean => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    ws.send(JSON.stringify({ action: 'unpublish_page', meetingId }))
    return true
  }, [])

  const sendTtsRequest = useCallback(
    (
      messageId: string,
      text: string,
      modelId?: string,
      pollyEngine?: string,
      pollyVoiceId?: string
    ): void => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      ws.send(
        JSON.stringify({
          action: 'ttsRequest',
          messageId,
          text,
          ...(modelId && { modelId }),
          ...(pollyEngine && { pollyEngine }),
          ...(pollyVoiceId && { pollyVoiceId }),
        })
      )
    },
    [] // stable — all deps via refs
  )

  const sendTranslate = useCallback(
    (
      messageId: string,
      originalText: string,
      speaker: string,
      sourceLang?: string,
      targetLang?: string,
      modelId?: string,
      fast = false
    ): boolean => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return false
      ws.send(
        JSON.stringify({
          action: 'translateMessage',
          ...(fast && { fast }),
          messageId,
          originalText,
          speaker,
          ...(sourceLang && { sourceLang }),
          ...(targetLang && { targetLang }),
          ...(modelId && { modelId }),
        })
      )
      return true
    },
    [] // stable — all deps via refs
  )

  const sendReplyRequest = useCallback(
    (messageId: string, utterance: string, intent: string, modelId: string) => {
      const ws = wsRef.current
      if (ws?.readyState !== WebSocket.OPEN) return false
      ws.send(JSON.stringify({ action: 'prepareReply', messageId, utterance, intent, modelId }))
      return true
    },
    []
  )

  const sendQaRequest = useCallback(
    (
      messageId: string,
      question: string,
      messages?: { speaker: string; original: string }[],
      modelId?: string
    ): boolean => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return false
      ws.send(
        JSON.stringify({
          action: 'qaRequest',
          messageId,
          question,
          ...(messages && { messages }),
          ...(modelId && { modelId }),
        })
      )
      return true
    },
    []
  )

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      shouldReconnectRef.current = false
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current)
      if (keepaliveRef.current) clearInterval(keepaliveRef.current)
      if (pongTimeoutRef.current) clearTimeout(pongTimeoutRef.current)
      wsRef.current?.close(1000)
    }
  }, [])

  return {
    status,
    connect,
    disconnect,
    sendAudio,
    startRecording,
    stopRecording,
    refreshRecordingSchedule,
    retryRecordingSchedule,
    prepareStt,
    requestSttStatus,
    sendSummarize,
    sendTranslate,
    sendReplyRequest,
    sendTtsRequest,
    sendQaRequest,
    sendGeneratePage,
    sendPageStatus,
    sendUnpublishPage,
    sendEndMeeting,
    sendPrepareAudio,
    sendImportAction,
    heldAudio,
  }
}
