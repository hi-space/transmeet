'use client'

import { useState, useRef, useCallback, useEffect } from 'react'
import type { WsStatus, WsServerMessage } from '@/lib/websocket'
import { AUTH_SESSION_REFRESHED_EVENT, getIdToken } from '@/lib/cognito'
import type { SttProvider } from '@/lib/sttProviders'
import type { SourceLanguage, TranslationTarget } from '@/lib/speechLanguages'
import type { PageStyle } from '@/lib/pageStyles'
import type { SummaryStyle } from '@/lib/summaryStyles'

const RECONNECT_DELAY_MS = 2000
const MAX_RECONNECT_ATTEMPTS = 50
const PONG_TIMEOUT_MS = 60000
// 백엔드가 토큰 없음·검증 실패로 닫는 코드 (backend/app/ws_handler.py WS_CLOSE_UNAUTHORIZED). 재연결해도 소용없다.
const WS_CLOSE_UNAUTHORIZED = 4401

interface UseWebSocketOptions {
  meetingId?: string
  onMessage: (msg: WsServerMessage) => void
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
  // Track whether the current session should reconnect on unexpected close
  const shouldReconnectRef = useRef(false)
  // Track the meetingId of the active connection to avoid redundant reconnects
  const connectedMeetingIdRef = useRef<string | undefined>(undefined)
  // connect 가 토큰을 기다리는 사이 다른 connect/disconnect 가 오면 먼저 시작한 시도를 버린다
  const connectSeqRef = useRef(0)
  const authRevisionRef = useRef(0)
  const refreshedTokenRef = useRef('')
  const authenticatedSocketRef = useRef<WebSocket | null>(null)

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
      wsRef.current.onclose = null
      wsRef.current.close(1000)
      wsRef.current = null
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
      const ws = new WebSocket(url)
      wsRef.current = ws

      ws.onopen = () => {
        // 첫 메시지는 인증 — 서버는 이걸 확인한 뒤에야 다른 메시지를 읽는다.
        // 토큰을 URL 에 싣지 않는 건 접속 로그에 남지 않게 하려는 것이다.
        const currentToken =
          authRevisionRef.current === authRevision ? token : refreshedTokenRef.current
        ws.send(JSON.stringify({ action: 'auth', token: currentToken }))
        authenticatedSocketRef.current = ws
        // Reset counter only on successful connection (preserves backoff on reconnect)
        reconnectCountRef.current = 0
        setStatus('connected')
        // Keepalive: send ping every 30s to prevent API Gateway idle timeout
        keepaliveRef.current = setInterval(() => {
          if (wsRef.current?.readyState === WebSocket.OPEN) {
            wsRef.current.send(JSON.stringify({ action: 'ping' }))
            // Clear previous pong timeout before setting a new one (prevents accumulation)
            if (pongTimeoutRef.current) {
              clearTimeout(pongTimeoutRef.current)
              pongTimeoutRef.current = null
            }
            // If no pong within 60s, connection is dead — force reconnect
            pongTimeoutRef.current = setTimeout(() => {
              console.warn('[WS] Pong timeout — forcing reconnect')
              wsRef.current?.close()
            }, PONG_TIMEOUT_MS)
          }
        }, 30000)
      }

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string) as WsServerMessage
          if (msg.type === 'pong') {
            if (pongTimeoutRef.current) {
              clearTimeout(pongTimeoutRef.current)
              pongTimeoutRef.current = null
            }
            return
          }
          onMessageRef.current(msg)
        } catch (err) {
          console.error('[WS] Failed to parse message:', err)
        }
      }

      ws.onclose = (event) => {
        if (keepaliveRef.current) {
          clearInterval(keepaliveRef.current)
          keepaliveRef.current = null
        }
        if (pongTimeoutRef.current) {
          clearTimeout(pongTimeoutRef.current)
          pongTimeoutRef.current = null
        }
        wsRef.current = null
        connectedMeetingIdRef.current = undefined

        // Normal close (code 1000) or explicitly disconnected
        if (!shouldReconnectRef.current || event.code === 1000) {
          setStatus('disconnected')
          return
        }

        if (event.code === WS_CLOSE_UNAUTHORIZED) {
          console.error('[WS] Unauthorized — not reconnecting')
          setStatus('error')
          shouldReconnectRef.current = false
          return
        }

        // Unexpected close — attempt reconnect with exponential backoff
        if (reconnectCountRef.current < MAX_RECONNECT_ATTEMPTS) {
          reconnectCountRef.current++
          const delay = RECONNECT_DELAY_MS * reconnectCountRef.current
          console.warn(
            '[WS] Unexpected close (code=%d), reconnecting in %dms (attempt %d/%d)',
            event.code,
            delay,
            reconnectCountRef.current,
            MAX_RECONNECT_ATTEMPTS
          )
          setStatus('connecting')
          reconnectTimerRef.current = setTimeout(connect, delay)
        } else {
          console.error('[WS] Max reconnect attempts reached, giving up')
          setStatus('error')
          shouldReconnectRef.current = false
        }
      }

      ws.onerror = () => {
        // onerror always precedes onclose; let onclose handle state transition
      }
    })
  }, []) // stable — all deps via refs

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
      const ws = wsRef.current
      const readyState = ws?.readyState
      if (!ws || readyState !== WebSocket.OPEN) {
        console.warn('[WS] sendAudio skipped — ws not open (readyState=%s)', readyState ?? 'null')
        return false
      }

      ws.send(
        JSON.stringify({
          action: 'sendAudio',
          audioData: audioBase64,
          meetingId: meetingIdRef.current,
          speaker,
          ...(sourceLang && { sourceLang }),
          ...(translationTarget && { translationTarget }),
          ...(modelId && { modelId }),
        })
      )
      return true
    },
    [] // stable — all deps via refs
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
      deviceTranslation?: boolean
    }): void => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      ws.send(
        JSON.stringify({
          action: 'startRecording',
          meetingId: meetingIdRef.current,
          ...opts,
        })
      )
    },
    [] // stable — all deps via refs
  )

  const stopRecording = useCallback((): void => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    ws.send(JSON.stringify({ action: 'stopRecording', meetingId: meetingIdRef.current }))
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
      if (!ws || ws.readyState !== WebSocket.OPEN) return false
      ws.send(
        JSON.stringify({
          action: 'summarize',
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
      summaryStyle?: SummaryStyle
    ): boolean => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return false
      ws.send(
        JSON.stringify({
          action: 'endMeeting',
          meetingId,
          emailOnEnd,
          ...(summaryStyle && { summaryStyle }),
          ...(messages && { messages }),
        })
      )
      return true
    },
    []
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
      modelId?: string
    ): boolean => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return false
      ws.send(
        JSON.stringify({
          action: 'translateMessage',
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
  }
}
