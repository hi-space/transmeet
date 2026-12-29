import type { NotionAutoExport } from '@/types/notion'
import type { MeetingPage, NoteSource } from '@/types/meeting'
import type { MeetingSchedule } from '@/types/schedule'
import type { SummaryStyle } from '@/lib/summaryStyles'

export type WsStatus = 'disconnected' | 'connecting' | 'connected' | 'error'

export interface SubtitleServerMessage {
  type: 'subtitle'
  originalText: string
  translatedText: string
  detectedLanguage?: 'ko' | 'en'
  speaker: string
  timestamp: string
}

export interface SubtitleStreamServerMessage {
  type: 'subtitle_stream'
  messageId: string
  phase: 'stt_partial' | 'stt' | 'translating' | 'done'
  speaker?: string
  timestamp: string
  originalText?: string
  partialTranslation?: string
  translatedText?: string
  detectedLanguage?: 'ko' | 'en'
  targetLanguage?: 'ko' | 'en'
  translationEngine?: 'device'
  sttProvider?: SttProvider
  streamId?: string
  utteranceId?: number
}

export interface TtsStreamServerMessage {
  type: 'tts_stream'
  messageId: string
  phase: 'translating' | 'done' | 'error'
  partialText?: string
  translatedText?: string
  audioData?: string
  timestamp: string
}

export interface SummaryStreamServerMessage {
  type: 'summary_stream'
  summaryGeneration?: string
  meetingId?: string
  phase: 'delta' | 'done' | 'error'
  summaryStyle?: SummaryStyle
  summaryLabel?: string // 내 양식 이름(custom 일 때만)
  text?: string
  summary?: string
  title?: string
  error?: string
}

/** 답변의 근거로 보내는 대화 한 말풍선 */
export interface QaContextMessage {
  id: string
  speaker: string
  original: string
  translation?: string
  /** 말하기 시작한 시각(ISO)과 화면에 보이는 시각 */
  at: string
  time: string
}

export interface QaStreamServerMessage {
  type: 'qa_stream'
  messageId: string
  phase: 'search' | 'delta' | 'done' | 'error'
  tool?: 'web_search' | 'aws_docs_search' | 'aws_docs_read'
  query?: string
  text?: string
  answer?: string
  sources?: NoteSource[]
  error?: string
}

export interface ReplyChoice {
  ko: string
  en: string
}

export const REPLY_TRANSLATION_PREFIX = '__reply_translation__'

export type MeetingReplyMessage = {
  type: 'meeting_reply'
  messageId: string
} & (
  | { phase: 'partial'; text: string }
  | { phase: 'done'; choices?: ReplyChoice[]; text?: string }
  | { phase: 'error' }
)

export interface PageStreamServerMessage {
  type: 'page_stream'
  meetingId?: string
  op?: 'unpublish' // 공유 해제 요청에 대한 이벤트
  phase: 'status' | 'delta' | 'done' | 'error' | 'unpublished'
  started?: boolean // 서버가 시작한 자동 생성도 진행 상태 추적을 시작한다
  text?: string
  page?: MeetingPage
  error?: string
}

/** 미팅 종료 진행. email 단계의 status 로 메일 결과를 안다 */
export interface MeetingEndServerMessage {
  type: 'meeting_end'
  meetingId?: string
  phase: 'audio' | 'summary' | 'email' | 'done' | 'error'
  status?: 'sent' | 'skipped' | 'unverified' | 'already_sent' | 'no_email' | 'failed'
  error?: string
}

/** prepare_audio 응답 — url(5분 유효) 또는 error */
export interface AudioReadyServerMessage {
  type: 'audio_ready'
  meetingId: string
  url?: string
  error?: string
}

export interface ErrorServerMessage {
  type: 'error'
  message: string
  timestamp: string
}

/** 선택한 엔진이 안 돼 이번 녹음을 다른 엔진으로 이어 받아 적는 중이다. 녹음은 계속된다. */
export interface SttFallbackServerMessage {
  type: 'stt_fallback'
  from: SttProvider
  to: SttProvider
  message: string
  timestamp: string
}

export interface PongServerMessage {
  type: 'pong'
  timestamp: string
  /** 서버가 이 연결에서 마지막으로 처리한 녹음 조각 순번 */
  audioSeq?: number | null
}

/** 끊긴 동안 보관했다가 다시 보낸 조각을 서버가 받았다 (error 면 받을 수 없는 조각이다) */
export interface RecoverAckServerMessage {
  type: 'recover_ack'
  audioStream: string
  audioSeq: number
  error?: string
  /** 지금은 받을 수 없다 — 잠시 뒤 다시 보낸다 */
  retry?: boolean
}

// ─── 파일 가져오기 ────────────────────────────────────────────────────────────
export type ImportPhase =
  'uploading' | 'reading' | 'transcribing' | 'translating' | 'done' | 'error'

export interface ImportUploadUrlServerMessage {
  type: 'import_upload_url'
  importId: string
  meetingId: string
  kind: 'text' | 'audio'
  uploadUrl: string
  contentType: string
}

export interface ImportStatusServerMessage {
  type: 'import_status'
  importId?: string
  meetingId?: string
  fileName?: string
  kind?: 'text' | 'audio'
  phase: ImportPhase
  done?: number
  total?: number
  message?: string
}

export interface ImportMessageServerMessage {
  type: 'import_message'
  importId: string
  meetingId: string
  message: {
    id: string
    speaker: string
    originalText: string
    translatedText: string
    detectedLanguage: string
    targetLanguage?: string
    timestamp: string
    importId: string
  }
}

/** 대화 비우기 결과 — 같은 사용자의 모든 연결로 온다 */
export interface MessagesClearedServerMessage {
  type: 'messages_cleared'
  meetingId?: string
  removed?: number
  stoppedImports?: number
  error?: string
}

export type WsServerMessage =
  | ({ type: 'notion_export'; meetingId: string } & NotionAutoExport)
  | { type: 'schedule_updated'; meetingId: string; schedule?: MeetingSchedule }
  | { type: 'schedule_lookup'; meetingId: string; status: 'searching' | 'error' | 'waiting' }
  | MessagesClearedServerMessage
  | ImportUploadUrlServerMessage
  | ImportStatusServerMessage
  | ImportMessageServerMessage
  | SttStatusServerMessage
  | SttFallbackServerMessage
  | SubtitleServerMessage
  | SubtitleStreamServerMessage
  | TtsStreamServerMessage
  | SummaryStreamServerMessage
  | QaStreamServerMessage
  | MeetingReplyMessage
  | PageStreamServerMessage
  | MeetingEndServerMessage
  | AudioReadyServerMessage
  | ErrorServerMessage
  | PongServerMessage
  | RecoverAckServerMessage
import type { SttProvider, SttStatus } from '@/lib/sttProviders'

export interface SttStatusServerMessage extends SttStatus {
  type: 'stt_status'
}
