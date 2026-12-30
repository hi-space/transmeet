'use client'

import {
  useState,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ChangeEvent,
  type CSSProperties,
} from 'react'
import Header from '@/components/Header'
import { MOCK_MEETINGS } from '@/lib/demoMeetings'
import MeetingSidebar from '@/components/MeetingSidebar'
import SummaryPanel from '@/components/SummaryPanel'
import MeetingSchedulePanel, {
  RecordingScheduleStatus,
  type ScheduleLookupStatus,
} from '@/components/MeetingSchedulePanel'
import ConfirmDialog from '@/components/ui/ConfirmDialog'
import ControlPanel from '@/components/ControlPanel'
import SettingsPanel, { type SettingsSection } from '@/components/SettingsPanel'
import QuickTranslatePopup from '@/components/QuickTranslatePopup'
import MeetingReplyComposer from '@/components/MeetingReplyComposer'
import AuthScreen from '@/components/AuthScreen'
import MobileTabBar from '@/components/MobileTabBar'
import MeetingPagePanel, { PAGE_GEN_IDLE, type PageGenState } from '@/components/MeetingPagePanel'
import NotesArea from '@/components/NotesArea'
import NotesComposer from '@/components/NotesComposer'
import {
  applyNoteEdit,
  formatTime,
  hideRawCitations,
  insertNote,
  lookupLabel,
  mergeNotesAfterLoad,
  spokenMessages,
} from '@/lib/notes'
import type { QaContextMessage } from '@/lib/websocket'
import { insertByTime } from '@/lib/messageOrder'
import VoiceArea, { VoiceFontSizeControl } from '@/components/VoiceArea'
import ConversationCopyButton from '@/components/ConversationCopyButton'
import MeetingContentStatus from '@/components/MeetingContentStatus'
import EditableTitle from '@/components/EditableTitle'
import MeetingInfoPanel, { type InfoJump } from '@/components/MeetingInfoPanel'
import Icon from '@/components/ui/Icon'
import Tabs from '@/components/ui/Tabs'
import Dialog from '@/components/ui/Dialog'
import MeetingActions, {
  isEnding,
  MeetingStatus,
  type AudioPrepState,
  type MeetingEndState,
} from '@/components/MeetingActions'
import { Meeting, Message, type MeetingBrief } from '@/types/meeting'
import type { MeetingSchedule } from '@/types/schedule'
import { useAudioCapture } from '@/hooks/useAudioCapture'
import { useIOSRecording } from '@/hooks/useIOSRecording'
import { iosRecordingChannel, iosRecordingCommand } from '@/lib/iosRecording'
import { useWebSocket } from '@/hooks/useWebSocket'
import { IMPORT_ACCEPT, useFileImport } from '@/hooks/useFileImport'
import FileImportStatus from '@/components/FileImportStatus'
import ExportDialog, { type ExportMode } from '@/components/ExportDialog'
import HeldAudioStatus from '@/components/HeldAudioStatus'
import { useSettings } from '@/hooks/useSettings'
import { useSummaryResize } from '@/hooks/useSummaryResize'
import { useMeetingBrief } from '@/hooks/useMeetingBrief'
import { useAuth } from '@/context/AuthContext'
import { useSummaryTemplates } from '@/hooks/useSummaryTemplates'
import {
  REPLY_TRANSLATION_PREFIX,
  type MeetingReplyMessage,
  type WsServerMessage,
} from '@/lib/websocket'
import type { MeetingTags } from '@/lib/meetingTags'
import { meetingGroup, titleForGroup } from '@/lib/meetingTitle'
import { api, toMeeting, parseSummary } from '@/lib/api'
import {
  getVisibleUtilityTab,
  utilityTabs,
  type UtilityTab,
  type WorkspaceTab,
} from '@/lib/workspace'
import { normalizePageStyle, type PageStyle } from '@/lib/pageStyles'
import { normalizeSummaryStyle, type SummaryCustom, type SummaryStyle } from '@/lib/summaryStyles'
import {
  effectiveSourceLanguage,
  resolveDirection,
  type SourceLanguage,
  type TranslationTarget,
} from '@/lib/speechLanguages'
import {
  sttChunkDuration,
  sttRecordingAction,
  isManagedStt,
  isStreamingStt,
  shouldStopSttRecording,
  shouldTranslateSttPartial,
  matchesSttUtterance,
  type SttProvider,
  type SttStatus,
} from '@/lib/sttProviders'
import SttStatusPanel from '@/components/SttStatusPanel'

const HAS_COGNITO = !!process.env.NEXT_PUBLIC_COGNITO_USER_POOL_ID

// ─── Dev fallback when API is not configured ────────────────────────────────

interface PendingSummary {
  previousGeneration?: string
  style: SummaryStyle
  timer?: ReturnType<typeof setTimeout>
}

const SCHEDULE_READ_TIMEOUT_MS = 15_000
const HAS_API = !!process.env.NEXT_PUBLIC_API_ENDPOINT

// 미팅 페이지 생성: 하네스 제한(15분) + 여유 1분 뒤에도 소식이 없으면 오류로 본다
const PAGE_GEN_TIMEOUT_MS = 31 * 60 * 1000 // 하네스 TimeoutSeconds(1800) + 여유
const PAGE_GEN_TIMEOUT_MESSAGE = '응답이 없습니다. 미팅을 다시 열어 확인하세요'
const PAGE_GEN_POLL_MS = 20 * 1000
const PAGE_GEN_CLOCK_SKEW_MS = 5 * 60 * 1000

// ─── Audio helpers ──────────────────────────────────────────────────────────

function playBase64Audio(
  base64: string,
  onAudio?: (audio: HTMLAudioElement) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    const blob = new Blob([bytes], { type: 'audio/mp3' })
    const url = URL.createObjectURL(blob)
    const audio = new Audio(url)
    onAudio?.(audio)
    audio.onended = () => {
      URL.revokeObjectURL(url)
      resolve()
    }
    audio.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Audio playback failed'))
    }
    audio.play().catch(reject)
  })
}

function countSentences(text: string): number {
  const matches = text.match(/[.?!。？！]/g)
  return matches ? matches.length : 0
}

// ─── Partial 번역 헬퍼 ────────────────────────────────────────────────────────

/**
 * 텍스트에서 완성된 문장(마지막 .?! 까지)을 반환.
 * 불완전한 끝 문장은 제외.
 * 예: "Hello. How are you" → "Hello."
 *     "Hello. How are you?" → "Hello. How are you?"
 */
function extractCompleteSentences(text: string): string {
  const match = text.match(/^([\s\S]*[.?!])(?:\s|$)/)
  return match ? match[1].trim() : ''
}

// ─── 빈 회의 정리 ─────────────────────────────────────────────────────────────

/**
 * 내용이 하나도 없는 회의인지 판단 — 진입 시 자동 정리 대상.
 * messageCount 는 목록 API 가 내려주는 값. 과거 레코드에는 없을 수 있으므로
 * undefined 는 "알 수 없음"으로 보고 절대 삭제하지 않는다 (메시지 있는 회의 유실 방지).
 */
function isPrunable(m: Meeting): boolean {
  if (m.summary || m.hasAudio) return false
  return m.messageCount === 0
}

// ─── Page ────────────────────────────────────────────────────────────────────

export default function Home() {
  const { user, isLoading: authLoading, setUser, logout } = useAuth()
  const summaryTemplates = useSummaryTemplates(HAS_API && !authLoading && (!HAS_COGNITO || !!user))
  const { settings, updateSettings } = useSettings()
  const [sttStatuses, setSttStatuses] = useState<Partial<Record<SttProvider, SttStatus>>>({})
  const selectedSttStatus = sttStatuses[settings.sttProvider]
  // 백엔드가 이번 녹음을 다른 엔진(Transcribe)으로 넘겼다. 녹음이 끝나면 지운다.
  const [sttFallback, setSttFallback] = useState<{
    from: SttProvider
    to: SttProvider
    message: string
  } | null>(null)
  const sttFallbackRef = useRef(sttFallback)
  sttFallbackRef.current = sttFallback
  const selectedSttStreaming = isStreamingStt(settings.sttProvider, selectedSttStatus)
  const sttStreamingRequested =
    selectedSttStatus?.provider === settings.sttProvider && selectedSttStatus.streaming === true
  const speechSourceLang = effectiveSourceLanguage(
    settings.sttProvider,
    settings.sourceLang,
    selectedSttStreaming
  )
  const {
    width: summaryWidth,
    minWidth: summaryMinWidth,
    maxWidth: summaryMaxWidth,
    handlePointerDown: handleSummaryResize,
    handleKeyDown: handleResizeKeyDown,
  } = useSummaryResize(360)

  const [meetings, setMeetings] = useState<Meeting[]>(HAS_API ? [] : MOCK_MEETINGS)
  const [activeMeetingId, setActiveMeetingId] = useState(HAS_API ? '' : MOCK_MEETINGS[0].id)
  const [scheduleRecord, setScheduleRecord] = useState<{ id: string; value: MeetingSchedule }>()
  const applySchedule = useCallback((id: string, value: MeetingSchedule) => {
    setScheduleRecord({ id, value })
    const title = value.meetingTitle
    if (title) {
      setMeetings((prev) =>
        prev.map((m) => (m.id === id && m.title !== title ? { ...m, title } : m))
      )
    }
  }, [])
  const [lookup, setLookup] = useState<{ id: string; status: ScheduleLookupStatus }>()
  const [scheduleReadError, setScheduleReadError] = useState('')
  const [scheduleVersion, setScheduleVersion] = useState(0)
  const reloadSchedule = useCallback(() => setScheduleVersion((version) => version + 1), [])
  const scheduleRequest = useRef<AbortController>()
  const meetingSchedule = scheduleRecord?.id === activeMeetingId ? scheduleRecord.value : undefined
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [mobileBriefOpen, setMobileBriefOpen] = useState(false)
  const [desktopLayout, setDesktopLayout] = useState(false)
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false)
  const [summaryOpen, setSummaryOpen] = useState(true)
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null)
  const [quickTranslateOpen, setQuickTranslateOpen] = useState(false)
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('voice')
  const [rightPanel, setRightPanel] = useState<UtilityTab>('summary')
  const [infoJump, setInfoJump] = useState<InfoJump | null>(null)
  // pageGen 은 현재 미팅의 생성 상태, 원본은 미팅별 Map — 다른 미팅을 보다 돌아와도 "생성 중"이 이어진다
  const [pageGen, setPageGen] = useState<PageGenState>(PAGE_GEN_IDLE)
  const pageGenByMeetingRef = useRef<Map<string, PageGenState>>(new Map())
  const pageGenTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const [hasNewPage, setHasNewPage] = useState(false)
  // meetingId 가 없는 (구버전 백엔드) page_stream 이벤트는 마지막으로 요청한 미팅에 귀속한다
  const pageGenMeetingIdRef = useRef<string | null>(null)
  // 공유 해제는 생성과 별도 상태 — 실패해도 생성 오류 화면을 덮지 않는다
  const [unpublishState, setUnpublishState] = useState<{
    meetingId: string
    status: 'pending' | 'error'
    error?: string
  } | null>(null)
  const unpublishingRef = useRef<Set<string>>(new Set())
  const [hasNewVoice, setHasNewVoice] = useState(false)
  // 미팅 종료(오디오 → 요약 → 페이지 생성·메일) 진행과 녹음 파일 준비 상태
  const [meetingEnd, setMeetingEnd] = useState<MeetingEndState | null>(null)
  const [audioPrep, setAudioPrep] = useState<AudioPrepState | null>(null)
  const [pausedMeetings, setPausedMeetings] = useState<Record<string, boolean>>({})
  const [hasNewNotes, setHasNewNotes] = useState(false)
  const [ttsInput, setTtsInput] = useState('')
  // 메모를 쓰기 시작한 순간. 다 쓰는 동안 대화가 지나가도 그때 들은 말 옆에 붙인다.
  // awaitingSpeech: 말하는 도중에 쓰기 시작했으면 그 발언이 확정될 때까지 시각을 미룬다.
  const noteDraftRef = useRef<{ meetingId: string; at: string; awaitingSpeech: boolean } | null>(
    null
  )
  const [messageJump, setMessageJump] = useState<{ id: string; target: 'voice' | 'notes' } | null>(
    null
  )
  const pendingSummaries = useRef(new Map<string, PendingSummary>())
  const [summarizingMeetings, setSummarizingMeetings] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  const isSummarizing = summarizingMeetings.has(activeMeetingId)
  const finishSummary = useCallback((id: string, expected?: PendingSummary) => {
    const pending = pendingSummaries.current
    const run = pending.get(id)
    if (!run || (expected && run !== expected)) return
    clearTimeout(run.timer)
    pending.delete(id)
    setSummarizingMeetings(new Set(pending.keys()))
  }, [])
  useEffect(() => {
    const pending = pendingSummaries.current
    return () => {
      pending.forEach((run) => clearTimeout(run.timer))
      pending.clear()
    }
  }, [])
  const [summaryStyleSaving, setSummaryStyleSaving] = useState<Record<string, boolean>>({})
  const [summaryStyleErrors, setSummaryStyleErrors] = useState<Record<string, string | undefined>>(
    {}
  )
  const summaryStyleSavingRef = useRef(new Map<string, Promise<SummaryStyle>>())
  const [pageStyleSaving, setPageStyleSaving] = useState<Record<string, boolean>>({})
  const [pageStyleErrors, setPageStyleErrors] = useState<Record<string, string | undefined>>({})
  const summaryRequestRef = useRef<{ meetingId: string; style: SummaryStyle } | null>(null)
  const summaryStreamsRef = useRef(new Set<string>())
  const [isTtsPending, setIsTtsPending] = useState(false)
  const [noteError, setNoteError] = useState<string | null>(null)
  const pendingRepliesRef = useRef(
    new Map<string, { meetingId: string; text: string; reply: boolean }>()
  )
  const savingNotesRef = useRef(new Set<string>())
  const [pendingTranscript, setPendingTranscript] = useState<{
    messageId: string
    text: string
    speaker: string
    translation?: string
  } | null>(null)
  const [isLoadingMeetings, setIsLoadingMeetings] = useState(HAS_API)
  const [meetingLoadStates, setMeetingLoadStates] = useState<
    Record<string, 'loading' | 'error' | undefined>
  >({})
  // 요약·페이지 탭은 회의 정보만 있으면 된다 — 대화(meetingLoadStates)를 기다리지 않는다.
  const [meetingInfoLoadStates, setMeetingInfoLoadStates] = useState<
    Record<string, 'loading' | 'error' | undefined>
  >({})
  const loadingMeetingIdsRef = useRef(new Set<string>())
  const [meetingListError, setMeetingListError] = useState<string | null>(null)
  const [isCreatingMeeting, setIsCreatingMeeting] = useState(HAS_API)
  const [playingMessageId, setPlayingMessageId] = useState<string | null>(null)
  const [isMessageLoading, setIsMessageLoading] = useState(false)
  const [quickTranslateStream, setQuickTranslateStream] = useState<{
    text: string
    phase: 'translating' | 'done'
  } | null>(null)

  const voicePanelRef = useRef<HTMLElement>(null)
  const replyComposerRef = useRef<HTMLDivElement>(null)
  const replyStreamRef = useRef<(message: MeetingReplyMessage) => void>(null)
  const utilityPanelRef = useRef<HTMLElement>(null)
  const notesComposerRef = useRef<HTMLFormElement>(null)
  const summaryFooterRef = useRef<HTMLDivElement>(null)
  const pageFooterRef = useRef<HTMLDivElement>(null)
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null)
  const msgAudioRef = useRef<HTMLAudioElement | null>(null)
  const meetingsRef = useRef(meetings)
  // Older streams can finish after a manual calendar correction on another device.
  const summaryGenerations = useRef(new Map<string, string>())
  const acceptSummaryGeneration = useCallback((meetingId: string, generation?: string) => {
    if (!generation) return true
    const inMemory = summaryGenerations.current.get(meetingId) ?? ''
    const saved = meetingsRef.current.find((m) => m.id === meetingId)?.summaryGeneration ?? ''
    if (generation < inMemory || generation < saved) return false
    if (generation !== inMemory) summaryStreamsRef.current.delete(meetingId)
    summaryGenerations.current.set(meetingId, generation)
    return true
  }, [])
  meetingsRef.current = meetings
  const activeMeetingIdRef = useRef(activeMeetingId)
  activeMeetingIdRef.current = activeMeetingId
  const nativeCaptureMeetingRef = useRef<string | null>(null)
  const nativeProtectedMeetings = useRef(new Set<string>())
  const nativeControlBusy = useRef(false)

  const setPageGenFor = useCallback(
    (meetingId: string, next: PageGenState | ((prev: PageGenState) => PageGenState)) => {
      const map = pageGenByMeetingRef.current
      const prev = map.get(meetingId) ?? PAGE_GEN_IDLE
      const value = typeof next === 'function' ? next(prev) : next
      if (value.status === 'idle') map.delete(meetingId)
      else map.set(meetingId, value)
      if (value.status !== 'generating') {
        const timer = pageGenTimersRef.current.get(meetingId)
        if (timer) clearTimeout(timer)
        pageGenTimersRef.current.delete(meetingId)
      }
      if (meetingId === activeMeetingIdRef.current) setPageGen(value)
    },
    []
  )

  // 수동 요청과 서버의 자동 생성이 같은 타임아웃·재연결 확인 경로를 쓴다.
  const startPageGenFor = useCallback(
    (meetingId: string) => {
      if (pageGenByMeetingRef.current.get(meetingId)?.status === 'generating') return
      pageGenMeetingIdRef.current = meetingId
      setUnpublishState((s) => (s?.meetingId === meetingId ? null : s))
      const startedAt = Date.now()
      setPageGenFor(meetingId, {
        status: 'generating',
        log: [],
        startedAt,
        prevPageId: meetingsRef.current.find((m) => m.id === meetingId)?.page?.pageId,
      })
      // 하네스 제한(30분)을 넘겨도 아무 이벤트가 없으면 오류로 바꾼다.
      const prevTimer = pageGenTimersRef.current.get(meetingId)
      if (prevTimer) clearTimeout(prevTimer)
      pageGenTimersRef.current.set(
        meetingId,
        setTimeout(() => {
          setPageGenFor(meetingId, (g) =>
            g.status === 'generating' && g.startedAt === startedAt
              ? { ...g, status: 'error', error: PAGE_GEN_TIMEOUT_MESSAGE }
              : g
          )
        }, PAGE_GEN_TIMEOUT_MS)
      )
    },
    [setPageGenFor]
  )
  // partial 번역 carry over: handleWsMessage가 memoize되어 pendingTranscript가 deps에 없으므로 ref로 동기화
  const pendingTranscriptRef = useRef<typeof pendingTranscript>(null)

  // Track last auto-summarized message count per meeting
  const lastSummarizedCountRef = useRef<Record<string, number>>({})
  // Stable ref for handleSummarize to avoid stale closure in timers
  const handleSummarizeRef = useRef<() => Promise<void>>(() => Promise.resolve())
  // partial 번역: 마지막으로 번역 요청한 완성 문장 텍스트
  const lastTranslatedPartialRef = useRef<string>('')
  // realtime 모드 스로틀: 1.5초 간격으로 최신 partial 번역
  const partialThrottleRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingPartialRef = useRef<string>('')
  const pendingDirectionRef = useRef<
    | (ReturnType<typeof resolveDirection> & {
        sttProvider?: SttProvider
        streamId?: string
        utteranceId?: number
      })
    | null
  >(null)
  // AUTO 모드: 마지막으로 감지된 언어. ref 는 handleWsMessage 안에서 즉시 비교하려고,
  // state 는 헤더 배지 렌더링용 — 둘을 함께 갱신한다.
  const detectedLangRef = useRef<'ko' | 'en' | null>(null)
  const [detectedLang, setDetectedLang] = useState<'ko' | 'en' | null>(null)
  // 같은 서버 에러가 반복될 때 alert 이 도배되지 않도록 마지막 메시지를 기억한다
  const lastWsErrorRef = useRef<string | null>(null)
  // 녹음 중 서버 오류는 alert 대신 이 문구로 보인다 — 모달이 메인 스레드를 막으면 안 된다.
  const [recordingNotice, setRecordingNotice] = useState<string | null>(null)
  // 요약 뒤 서버가 시작한 Notion 자동 저장. 시작했으면 끝날 때까지 결과를 물어본다
  const [notionSave, setNotionSave] = useState<{
    meetingId: string
    status: 'started' | 'skipped' | 'failed' | 'done'
    message?: string
    url?: string
  } | null>(null)
  useEffect(() => {
    if (notionSave?.status !== 'started') return
    const { meetingId } = notionSave
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      const { job, saved } = await api.notion.record(meetingId).catch(() => ({
        job: undefined,
        saved: undefined,
      }))
      if (!active) return
      if (job?.status === 'done' && saved)
        setNotionSave({ meetingId, status: 'done', url: saved.url, message: job.message })
      else if (job?.status === 'failed')
        setNotionSave({ meetingId, status: 'failed', message: job.message })
      else timer = setTimeout(poll, 3_000)
    }
    timer = setTimeout(poll, 2_000)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [notionSave])
  const isRecordingRef = useRef(false)
  // sendTranslate ref: handleWsMessage보다 먼저 선언되어야 하므로 ref 패턴 사용
  const sendTranslateRef = useRef<
    (
      messageId: string,
      originalText: string,
      speaker: string,
      sourceLang?: string,
      targetLang?: string,
      modelId?: string
    ) => void
  >(() => {})
  const requestNoteReplyRef = useRef<(meetingId: string, noteId: string, text: string) => void>(
    () => {}
  )
  const sendQaRequestRef = useRef<
    (
      messageId: string,
      question: string,
      meetingId: string,
      messages: QaContextMessage[]
    ) => boolean
  >(() => false)
  // Per-message translation timeouts: auto-unblock messages stuck in stt/translating
  const translationTimeoutsRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  // STT health watchdog: last time any STT event was received (for stuck session detection)
  const lastSttActivityTimeRef = useRef<number>(Date.now())
  // 마운트 초기화(새 회의 생성)를 한 번만 실행하기 위한 가드
  const didInitRef = useRef(false)
  // 초기 요청이 끝나기 전에 사용하거나 삭제한 회의를 오래된 목록 응답으로 되돌리지 않는다.
  const openedMeetingIdsRef = useRef(new Set<string>())
  const deletedMeetingIdsRef = useRef(new Set<string>())

  const [archiveJump, setArchiveJump] = useState<{ meetingId: string; messageId: string } | null>(
    null
  )
  const [archiveVoiceMeeting, setArchiveVoiceMeeting] = useState('')
  const conversationVisible =
    settings.showConversation || (!!activeMeetingId && archiveVoiceMeeting === activeMeetingId)
  const activeMeeting = meetings.find((m) => m.id === activeMeetingId)
  // An STT bubble already contains committed speech. Speculative partials live in pendingTranscript.
  const replyUtterance = useMemo(() => {
    const messages = activeMeeting?.messages ?? []
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (message.speaker !== 'me' && message.original.trim())
        return message.original.trim().slice(-1600)
    }
    return ''
  }, [activeMeeting?.messages])
  const activeMeetingLoadState = meetingLoadStates[activeMeetingId]
  useEffect(() => {
    if (!archiveJump || archiveJump.meetingId !== activeMeeting?.id || activeMeetingLoadState)
      return
    const message = activeMeeting.messages.find(
      (m) => m.id === archiveJump.messageId || m.sourceIds?.includes(archiveJump.messageId)
    )
    if (message) {
      setArchiveVoiceMeeting(activeMeeting.id)
      setActiveTab('voice')
      setMessageJump({ id: message.id, target: 'voice' })
    } else {
      setRecordingNotice('원래 발언을 찾을 수 없어 회의만 열었습니다.')
    }
    setArchiveJump(null)
  }, [archiveJump, activeMeeting, activeMeetingLoadState])
  const activeMeetingInfoLoadState = meetingInfoLoadStates[activeMeetingId]
  const handleBriefUpdate = useCallback((meetingId: string, brief: MeetingBrief) => {
    setMeetings((prev) =>
      prev.map((meeting) =>
        meeting.id === meetingId &&
        (!meeting.briefUpdatedAt || brief.briefUpdatedAt >= meeting.briefUpdatedAt)
          ? { ...meeting, ...brief }
          : meeting
      )
    )
  }, [])
  const isBriefRefreshing = useMeetingBrief(
    activeMeeting,
    HAS_API && !activeMeetingLoadState,
    handleBriefUpdate
  )

  // 탭 배지: 비활성 탭에 새 메시지 도착 시 표시
  const lastSeenMessageIdRef = useRef<string | null>(null)
  useEffect(() => {
    const msgs = activeMeeting?.messages ?? []
    if (msgs.length === 0) return
    const lastMsg = msgs[msgs.length - 1]
    // 메모를 지우거나 중간에 끼워 넣어 개수만 바뀐 것은 새 메시지가 아니다.
    if (lastMsg.id === lastSeenMessageIdRef.current) return
    lastSeenMessageIdRef.current = lastMsg.id
    if (lastMsg.speaker !== 'me' && activeTab !== 'voice') setHasNewVoice(true)
    if (lastMsg.speaker === 'me' && activeTab !== 'notes') setHasNewNotes(true)
  }, [activeMeeting?.messages?.length]) // eslint-disable-line react-hooks/exhaustive-deps

  // pendingTranscript를 ref로 동기화 — handleWsMessage 클로저에서 stale 없이 읽기 위해
  useEffect(() => {
    pendingTranscriptRef.current = pendingTranscript
    const draft = noteDraftRef.current
    if (draft?.awaitingSpeech && !pendingTranscript?.text) {
      draft.at = new Date().toISOString()
      draft.awaitingSpeech = false
    }
  }, [pendingTranscript])

  // ─── Task #10: Load meetings on mount ──────────────────────────────────────

  const loadMeetingMessages = useCallback(
    async (id: string) => {
      // 회의를 빠르게 오가도 진행 중인 요청은 재사용하고, 상태는 회의별로 유지한다.
      if (loadingMeetingIdsRef.current.has(id)) return
      loadingMeetingIdsRef.current.add(id)
      openedMeetingIdsRef.current.add(id)
      setMeetingLoadStates((prev) => ({ ...prev, [id]: 'loading' }))
      setMeetingInfoLoadStates((prev) => ({ ...prev, [id]: 'loading' }))
      // 회의 정보(요약·페이지)와 대화를 동시에 받는다. 정보는 몇 KB 라 먼저 도착해
      // 요약·페이지 탭을 바로 띄우고, 수백 KB 인 대화는 도착하면 채운다.
      const runAtOpen = pendingSummaries.current.get(id)
      const titleAtOpen = meetingsRef.current.find((m) => m.id === id)?.title
      const infoRequest = api.meetings.getInfo(id)
      const messagesRequest = api.meetings.messages(id)
      infoRequest
        .then((info) => {
          const infoMeeting = toMeeting({ ...info, messages: [] })
          // The original socket may have closed when the user switched meetings.
          if (
            runAtOpen &&
            infoMeeting.summary &&
            infoMeeting.summaryGeneration &&
            infoMeeting.summaryGeneration > (runAtOpen.previousGeneration ?? '') &&
            infoMeeting.summaryGeneration >= (summaryGenerations.current.get(id) ?? '')
          ) {
            finishSummary(id, runAtOpen)
          }
          setMeetings((prev) =>
            prev.map((current) =>
              current.id !== id
                ? current
                : {
                    ...infoMeeting,
                    title: current.title === titleAtOpen ? infoMeeting.title : current.title,
                    // 대화와 brief 체크포인트는 대화가 도착한 뒤 아래에서 함께 맞춘다.
                    messages: current.messages,
                    brief: current.brief ?? infoMeeting.brief,
                    briefUpdatedAt: current.briefUpdatedAt ?? infoMeeting.briefUpdatedAt,
                    briefMessageCount: current.briefMessageCount,
                    briefLastMessageId:
                      current.briefLastMessageId ?? infoMeeting.briefLastMessageId,
                  }
            )
          )
          setMeetingInfoLoadStates((prev) => {
            const next = { ...prev }
            delete next[id]
            return next
          })
        })
        .catch(() => setMeetingInfoLoadStates((prev) => ({ ...prev, [id]: 'error' })))
      try {
        const [info, messages] = await Promise.all([infoRequest, messagesRequest])
        const full = { ...info, messages }
        const meeting = toMeeting(full)
        // 이미 요약이 있다면 현재 메시지 수를 마지막 요약 시점으로 간주 —
        // 로드 자체가 자동 요약을 재실행하지 않도록 한다.
        if (meeting.summary) {
          lastSummarizedCountRef.current[id] = spokenMessages(meeting.messages).length
        }
        setMeetings((prev) =>
          prev.map((current) => {
            if (current.id !== id) return current
            const preservedMessages = mergeNotesAfterLoad(meeting.messages, current.messages)
            const title = current.title === titleAtOpen ? meeting.title : current.title
            // A brief may finish while this older meeting snapshot is in flight.
            if (
              current.briefUpdatedAt &&
              (!meeting.briefUpdatedAt || current.briefUpdatedAt > meeting.briefUpdatedAt)
            ) {
              return {
                ...toMeeting({
                  ...full,
                  brief: current.brief,
                  briefUpdatedAt: current.briefUpdatedAt,
                  briefMessageCount: current.briefMessageCount,
                  briefLastMessageId: current.briefLastMessageId,
                }),
                messages: preservedMessages,
                title,
              }
            }
            return { ...meeting, title, messages: preservedMessages }
          })
        )
        setMeetingLoadStates((prev) => {
          const next = { ...prev }
          delete next[id]
          return next
        })
      } catch {
        setMeetingLoadStates((prev) => ({ ...prev, [id]: 'error' }))
      } finally {
        loadingMeetingIdsRef.current.delete(id)
      }
    },
    [finishSummary]
  )

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const requested = params.get('meeting')
    const fromArchive = params.get('from') === 'archive'
    const messageId = params.get('message')
    const linkedTab = params.get('tab') === 'info' ? 'info' : 'summary'
    if (!HAS_API) {
      if (requested && MOCK_MEETINGS.some((m) => m.id === requested)) {
        setActiveMeetingId(requested)
        if (messageId) setArchiveJump({ meetingId: requested, messageId })
        else if (fromArchive && linkedTab === 'info') {
          setRightPanel('info')
          setActiveTab('info')
        }
      }
      return
    }
    // 목록은 사용자별이다 — 인증을 마친 뒤에 한 번 불러온다.
    if (HAS_COGNITO && !user) return
    // StrictMode 는 개발 중 effect 를 두 번 실행한다 — 회의가 두 개 생기지 않도록 막는다
    if (didInitRef.current) return
    didInitRef.current = true

    async function init() {
      let linked = requested
      // WebKit can recreate the page while the native microphone keeps its original meeting.
      if (iosRecordingChannel()) {
        const restored = await iosRecordingCommand('status').catch(() => null)
        nativeProtectedMeetings.current = new Set(restored?.protectedMeetingIds)
        linked = restored?.meetingId || linked
        if (restored?.meetingId) setActiveMeetingId(restored.meetingId)
      }
      if (linked && !fromArchive) window.history.replaceState(null, '', window.location.pathname)

      // 목록과 새 회의 생성은 서로 기다리지 않는다. 도착한 결과부터 화면에 반영한다.
      const listRequest = api.meetings
        .list()
        .then((items) => {
          const list = items.map(toMeeting).filter((m) => !deletedMeetingIdsRef.current.has(m.id))
          setMeetings((prev) => {
            const existingIds = new Set(prev.map((m) => m.id))
            return [...prev, ...list.filter((m) => !existingIds.has(m.id))]
          })
          if (linked && list.some((m) => m.id === linked)) {
            setActiveMeetingId((current) => current || linked)
            loadMeetingMessages(linked)
            if (fromArchive && requested === linked) {
              if (messageId) setArchiveJump({ meetingId: linked, messageId })
              else {
                setRightPanel(linkedTab)
                setSummaryOpen(true)
                setActiveTab(linkedTab)
              }
            }
          } else if (fromArchive && requested) {
            setMeetingListError('선택한 회의를 찾을 수 없습니다.')
          }
          return list
        })
        .catch((error: unknown) => {
          setMeetingListError('회의 목록을 불러오지 못했습니다. 새로고침해 다시 시도해 주세요.')
          throw error
        })
        .finally(() => setIsLoadingMeetings(false))

      if (fromArchive && requested) {
        // Opening evidence must not create a meeting or prune another recording tab's empty meeting.
        setIsCreatingMeeting(false)
        await listRequest.catch(() => {})
        return
      }

      // 이전 회의에 이어 붙지 않도록 새 회의를 준비하되, 사용자가 고른 회의는 유지한다.
      const createRequest = api.meetings
        .create()
        .then((item) => {
          const created = toMeeting(item)
          if (deletedMeetingIdsRef.current.has(created.id)) return created
          setMeetings((prev) => [
            prev.find((m) => m.id === created.id) ?? created,
            ...prev.filter((m) => m.id !== created.id),
          ])
          if (!linked) setActiveMeetingId((current) => current || created.id)
          return created
        })
        .finally(() => setIsCreatingMeeting(false))

      const [listed, creation] = await Promise.allSettled([listRequest, createRequest])
      const list =
        listed.status === 'fulfilled'
          ? listed.value.filter((m) => !deletedMeetingIdsRef.current.has(m.id))
          : []
      if (creation.status === 'rejected') {
        // 생성 실패 시 기존 회의를 열고 정리는 건너뛴다.
        const fallback = list.find((m) => m.id === linked) ?? list[0]
        if (fallback && !activeMeetingIdRef.current) {
          setActiveMeetingId((current) => current || fallback.id)
          loadMeetingMessages(fallback.id)
        }
        return
      }

      const created = creation.value
      const fallback = deletedMeetingIdsRef.current.has(created.id) ? list[0] : created
      if (fallback && !activeMeetingIdRef.current) {
        setActiveMeetingId((current) => current || fallback.id)
        if (fallback.id !== created.id) loadMeetingMessages(fallback.id)
      }

      // The recorder may still be open in the tab that launched the archive.
      if (fromArchive) return

      // 초기 목록 이후 사용한 회의는 다른 회의로 이동했더라도 정리하지 않는다.
      const stale = list.filter(
        (m) =>
          m.id !== created.id &&
          m.id !== linked &&
          m.id !== activeMeetingIdRef.current &&
          !openedMeetingIdsRef.current.has(m.id) &&
          !nativeProtectedMeetings.current.has(m.id) &&
          isPrunable(m)
      )
      const staleIds = new Set(stale.map((m) => m.id))
      setMeetings((prev) => prev.filter((m) => !staleIds.has(m.id)))

      // 삭제는 화면을 그린 뒤 백그라운드로 — 실패해도 사용자 흐름을 막지 않는다
      for (const m of stale) {
        api.meetings.delete(m.id).catch(() => {})
      }
    }

    init()
  }, [user]) // eslint-disable-line react-hooks/exhaustive-deps

  // ─── Task #10: Create new meeting ──────────────────────────────────────────

  const handleNewMeeting = useCallback(async () => {
    if (nativeControlBusy.current || nativeCaptureMeetingRef.current) {
      setRecordingNotice('현재 녹음을 일시정지한 뒤 새 회의를 열어 주세요.')
      return
    }
    if (isCreatingMeeting) return
    setIsCreatingMeeting(true)

    if (!HAS_API) {
      const now = new Date()
      const mock: Meeting = {
        id: `m${Date.now()}`,
        title: `새 회의 ${now.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}`,
        startedAt: now.toISOString(),
        messages: [],
      }
      setMeetings((prev) => [mock, ...prev])
      setActiveMeetingId(mock.id)
      setSidebarOpen(false)
      setIsCreatingMeeting(false)
      return
    }

    try {
      const m = await api.meetings.create()
      const meeting = toMeeting(m)
      openedMeetingIdsRef.current.add(meeting.id)
      setMeetings((prev) => [meeting, ...prev])
      setActiveMeetingId(meeting.id)
      setSidebarOpen(false)
    } finally {
      setIsCreatingMeeting(false)
    }
  }, [isCreatingMeeting])

  // ─── Issue #33: Generate meeting title ────────────────────────────────────

  const [generatingTitleId, setGeneratingTitleId] = useState<string | null>(null)

  const handleGenerateTitle = useCallback(
    async (id: string) => {
      if (!HAS_API || generatingTitleId) return
      openedMeetingIdsRef.current.add(id)
      setGeneratingTitleId(id)
      try {
        const { title } = await api.meetings.generateTitle(id)
        setMeetings((prev) => prev.map((m) => (m.id === id ? { ...m, title } : m)))
      } catch {
        // Silent — user can retry
      } finally {
        setGeneratingTitleId(null)
      }
    },
    [generatingTitleId]
  )

  const handleUpdateTitle = useCallback(async (id: string, title: string) => {
    openedMeetingIdsRef.current.add(id)
    const apply = () => setMeetings((prev) => prev.map((m) => (m.id === id ? { ...m, title } : m)))
    if (!HAS_API) {
      apply()
      return
    }
    try {
      await api.meetings.updateTitle(id, title)
      apply()
    } catch {
      // Silent — user can retry
    }
  }, [])

  const handleUpdateGroup = useCallback(async (id: string, group: string) => {
    openedMeetingIdsRef.current.add(id)
    const meeting = meetingsRef.current.find((m) => m.id === id)
    if (!meeting) return
    const title = titleForGroup(meeting, group, meeting.startedAt)
    try {
      if (HAS_API) await api.meetings.updateGroup(id, group, title)
      setMeetings((prev) =>
        prev.map((m) => (m.id === id ? { ...m, group, title: title ?? m.title } : m))
      )
    } catch {
      // Silent — user can retry
    }
  }, [])

  const handleUpdateTags = useCallback(async (id: string, tags: MeetingTags) => {
    openedMeetingIdsRef.current.add(id)
    const apply = (next?: MeetingTags) =>
      setMeetings((prev) => prev.map((m) => (m.id === id ? { ...m, tags: next } : m)))
    const before = meetingsRef.current.find((m) => m.id === id)?.tags
    // 태그를 잇달아 고칠 수 있게 먼저 보여 주고, 저장하지 못하면 되돌린다
    apply(tags)
    if (!HAS_API) return
    try {
      await api.meetings.updateTags(id, tags)
    } catch {
      apply(before)
    }
  }, [])

  // ─── Issue #30: Delete meeting ─────────────────────────────────────────────

  const handleDeleteMeeting = useCallback(
    async (id: string) => {
      if (
        nativeCaptureMeetingRef.current === id ||
        nativeProtectedMeetings.current.has(id) ||
        nativeControlBusy.current
      ) {
        setRecordingNotice('녹음을 마친 뒤 회의를 삭제해 주세요.')
        return
      }
      if (HAS_API) {
        try {
          await api.meetings.delete(id)
        } catch {
          return
        }
      }
      deletedMeetingIdsRef.current.add(id)
      setMeetings((prev) => prev.filter((m) => m.id !== id))
      if (activeMeetingIdRef.current === id) {
        const next = meetingsRef.current.find(
          (m) => m.id !== id && !deletedMeetingIdsRef.current.has(m.id)
        )
        activeMeetingIdRef.current = next?.id ?? ''
        setActiveMeetingId(next?.id ?? '')
        if (next) {
          if (HAS_API) loadMeetingMessages(next.id)
        }
      }
    },
    [loadMeetingMessages]
  )

  // ─── Task #5: WebSocket subtitle handler ───────────────────────────────────

  // 파일 가져오기 이벤트 처리기 — useFileImport 가 useWebSocket 뒤에 있어 ref 로 넘긴다
  const importEventRef = useRef<(msg: WsServerMessage) => boolean>(() => false)
  const handleWsMessage = useCallback(
    (msg: WsServerMessage) => {
      if (msg.type === 'notion_export') {
        setNotionSave({ meetingId: msg.meetingId, status: msg.status, message: msg.message })
        return
      }
      if (msg.type === 'schedule_lookup' || msg.type === 'schedule_updated') {
        if (msg.meetingId !== activeMeetingIdRef.current) return
        if (msg.type === 'schedule_lookup') setLookup({ id: msg.meetingId, status: msg.status })
        else if (msg.schedule && typeof msg.schedule.connected === 'boolean') {
          scheduleRequest.current?.abort()
          setScheduleReadError('')
          applySchedule(msg.meetingId, msg.schedule)
          setLookup({ id: msg.meetingId, status: 'ready' })
        } else {
          reloadSchedule()
        }
        return
      }
      if (msg.type === 'subtitle_stream' && msg.messageId.startsWith(REPLY_TRANSLATION_PREFIX)) {
        if (msg.phase === 'translating' || msg.phase === 'done') {
          const text = msg.phase === 'done' ? msg.translatedText : msg.partialTranslation
          replyStreamRef.current?.(
            msg.phase === 'done' && !text?.trim()
              ? { type: 'meeting_reply', messageId: msg.messageId, phase: 'error' }
              : {
                  type: 'meeting_reply',
                  messageId: msg.messageId,
                  phase: msg.phase === 'done' ? 'done' : 'partial',
                  text: text ?? '',
                }
          )
        }
        return
      }
      if (msg.type === 'meeting_reply') {
        replyStreamRef.current?.(msg)
        return
      }
      if (importEventRef.current(msg)) return
      if (msg.type === 'messages_cleared') {
        if (msg.error || !msg.meetingId) {
          setRecordingNotice(msg.error ?? '대화를 지우지 못했습니다.')
          return
        }
        const clearedId = msg.meetingId
        setMeetings((prev) =>
          prev.map((meeting) =>
            meeting.id === clearedId
              ? {
                  ...meeting,
                  messages: [],
                  messageCount: 0,
                  summary: undefined,
                  summaryGeneratedStyle: undefined,
                  summaryGeneratedLabel: undefined,
                  brief: undefined,
                  briefUpdatedAt: undefined,
                  briefMessageCount: 0,
                  briefLastMessageId: undefined,
                }
              : meeting
          )
        )
        setRecordingNotice(
          msg.stoppedImports
            ? '대화를 비우고 진행 중이던 파일 가져오기를 멈췄습니다.'
            : '대화를 비웠습니다.'
        )
        return
      }
      if (msg.type === 'stt_status') {
        setSttStatuses((previous) => ({ ...previous, [msg.provider]: msg }))
        return
      }
      if (msg.type === 'stt_fallback') {
        // alert 대신 상태 표시만 — 녹음은 끊기지 않고 계속된다
        console.warn('[WS] STT fallback:', msg.from, '→', msg.to, msg.message)
        setSttFallback({ from: msg.from, to: msg.to, message: msg.message })
        return
      }
      if (msg.type === 'meeting_end') {
        // 서버는 그 미팅을 보고 있는 연결 전부에 보낸다 — 다른 미팅 이벤트도 상태엔 남겨 두고 표시만 거른다
        if (msg.meetingId)
          setMeetingEnd({
            meetingId: msg.meetingId,
            phase: msg.phase,
            status: msg.status,
            error: msg.error,
          })
        return
      }
      if (msg.type === 'audio_ready') {
        if (msg.url) {
          setAudioPrep(null)
          // Content-Disposition: attachment 라 페이지를 떠나지 않고 내려받는다
          window.location.href = msg.url
        } else {
          setAudioPrep({
            meetingId: msg.meetingId,
            pending: false,
            error: msg.error ?? '녹음 파일을 준비하지 못했습니다',
          })
        }
        return
      }
      if (msg.type === 'error') {
        // 이 분기가 없어서 백엔드 에러가 조용히 삼켜졌다 — STT 세션이 죽어도
        // 화면에는 아무 변화가 없어 마이크 문제로 오해하게 된다.
        console.error('[WS] server error:', msg.message)
        if (isRecordingRef.current) {
          setRecordingNotice(msg.message)
          return
        }
        if (lastWsErrorRef.current !== msg.message) {
          lastWsErrorRef.current = msg.message
          alert(msg.message)
        }
        return
      }
      if (msg.type === 'subtitle') {
        // Legacy non-streaming path
        const newMsg: Message = {
          id: `ws-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          speaker: (msg.speaker as Message['speaker']) ?? 'speaker1',
          original: msg.originalText,
          translation: msg.translatedText,
          detectedLanguage: msg.detectedLanguage,
          timestamp: msg.timestamp,
        }
        setMeetings((prev) =>
          prev.map((m) =>
            m.id === activeMeetingId ? { ...m, messages: [...m.messages, newMsg] } : m
          )
        )
      } else if (msg.type === 'subtitle_stream') {
        lastSttActivityTimeRef.current = Date.now()
        const SILENCE_TIMEOUT_MS = settings.silenceTimeout
        const MAX_SENTENCES = settings.maxSentencesPerBubble
        const pendingDirection = pendingDirectionRef.current
        const matchesPendingUtterance = matchesSttUtterance(msg, pendingDirection)

        // 확정된 발화의 감지 언어를 헤더 배지에 반영한다. 배치 모드는 partial 이
        // 없어서 이 경로가 유일한 갱신 지점이다. __pending__/__manual__/__quick__ 는
        // 우리가 보낸 방향을 되돌려주는 것이므로 근거가 아니다.
        if (
          (msg.phase === 'stt' || msg.phase === 'done') &&
          msg.detectedLanguage &&
          !msg.messageId.startsWith('__')
        ) {
          // An older utterance finishing cannot replace a newer partial's language.
          const currentLanguage =
            pendingDirection && (msg.phase === 'done' || !matchesPendingUtterance)
              ? pendingDirection.source
              : msg.detectedLanguage
          if (detectedLangRef.current !== currentLanguage) {
            detectedLangRef.current = currentLanguage
            setDetectedLang(currentLanguage)
          }
        }
        if (msg.phase === 'stt_partial') {
          if (msg.sttProvider && msg.sttProvider !== settings.sttProvider) return
          // Each partial replaces the complete pending hypothesis.
          const partialText = msg.originalText ?? ''
          const partialSpeaker = msg.speaker ?? 'speaker1'
          if (!partialText) {
            if (!matchesPendingUtterance) return
            setPendingTranscript(null)
            pendingDirectionRef.current = null
            lastTranslatedPartialRef.current = ''
            pendingPartialRef.current = ''
            if (partialThrottleRef.current) {
              clearTimeout(partialThrottleRef.current)
              partialThrottleRef.current = null
            }
            return
          }

          // AUTO 모드: 백엔드가 partial 에 실어 보낸 감지 언어로 방향을 잡는다.
          // 감지 언어가 바뀌면 이전 언어로 쌓인 partial 번역을 버려야 한다 —
          // 영어 번역 위에 한국어 번역이 이어붙으면 두 언어가 한 말풍선에 섞인다.
          const partialDetected =
            msg.detectedLanguage ?? pendingDirectionRef.current?.source ?? detectedLangRef.current
          const langFlipped =
            partialDetected != null &&
            pendingDirectionRef.current != null &&
            partialDetected !== pendingDirectionRef.current.source
          if (partialDetected && partialDetected !== detectedLangRef.current) {
            detectedLangRef.current = partialDetected
            setDetectedLang(partialDetected)
          }
          if (langFlipped) {
            lastTranslatedPartialRef.current = ''
            pendingPartialRef.current = ''
            if (partialThrottleRef.current) {
              clearTimeout(partialThrottleRef.current)
              partialThrottleRef.current = null
            }
          }

          setPendingTranscript((prev) => ({
            messageId: msg.messageId,
            text: partialText,
            speaker: partialSpeaker,
            // 언어가 뒤집혔으면 이전 언어 번역은 버린다
            translation:
              langFlipped ||
              !shouldTranslateSttPartial(sttFallbackRef.current?.to ?? settings.sttProvider)
                ? undefined
                : prev?.translation,
          }))

          const { source: srcLang, target: tgtLang } = resolveDirection(
            speechSourceLang,
            settings.translationTarget,
            partialDetected
          )
          pendingDirectionRef.current = {
            source: srcLang,
            target: tgtLang,
            sttProvider: msg.sttProvider ?? settings.sttProvider,
            streamId: msg.streamId,
            utteranceId: msg.utteranceId,
          }

          // SageMaker models can revise a hypothesis; translate only the final utterance.
          if (!shouldTranslateSttPartial(sttFallbackRef.current?.to ?? settings.sttProvider)) {
            lastTranslatedPartialRef.current = ''
            pendingPartialRef.current = ''
            if (partialThrottleRef.current) {
              clearTimeout(partialThrottleRef.current)
              partialThrottleRef.current = null
            }
            return
          }

          if (settings.partialTranslationMode === 'realtime') {
            // 스로틀: 타이머가 없을 때만 새 타이머 등록 (1.5초 간격)
            // partial마다 최신 텍스트를 pendingPartialRef에 저장하고,
            // 타이머 만료 시 최신 텍스트로 번역 — 연속 발화 중에도 주기적으로 번역됨
            if (partialText) {
              pendingPartialRef.current = partialText
              if (!partialThrottleRef.current) {
                partialThrottleRef.current = setTimeout(() => {
                  partialThrottleRef.current = null
                  const text = pendingPartialRef.current
                  if (text && text !== lastTranslatedPartialRef.current) {
                    lastTranslatedPartialRef.current = text
                    sendTranslateRef.current(
                      '__pending__',
                      text,
                      partialSpeaker,
                      srcLang,
                      tgtLang,
                      settings.translationModel
                    )
                  }
                }, settings.partialThrottleMs)
              }
            }
          } else {
            // sentence: 문장 종결 부호 감지 → 증분 번역
            const allComplete = extractCompleteSentences(partialText)
            const lastTranslated = lastTranslatedPartialRef.current
            if (allComplete && allComplete !== lastTranslated) {
              if (allComplete.startsWith(lastTranslated)) {
                // 새로 완성된 문장만 번역 후 기존 번역에 append
                const newPart = allComplete.slice(lastTranslated.length).trim()
                if (newPart) {
                  lastTranslatedPartialRef.current = allComplete
                  sendTranslateRef.current(
                    '__pending_append__',
                    newPart,
                    partialSpeaker,
                    srcLang,
                    tgtLang,
                    settings.translationModel
                  )
                }
              } else {
                // Transcribe가 이전 텍스트 수정 → 전체 재번역
                lastTranslatedPartialRef.current = allComplete
                setPendingTranscript((prev) => (prev ? { ...prev, translation: '' } : prev))
                sendTranslateRef.current(
                  '__pending__',
                  allComplete,
                  partialSpeaker,
                  srcLang,
                  tgtLang,
                  settings.translationModel
                )
              }
            }
          }
          return
        }
        // 번역 고착 방지: displayId에 대해 15초 타임아웃 설정
        const scheduleTranslationTimeout = (displayId: string) => {
          const existing = translationTimeoutsRef.current.get(displayId)
          if (existing) clearTimeout(existing)
          const t = setTimeout(() => {
            translationTimeoutsRef.current.delete(displayId)
            setMeetings((prev) =>
              prev.map((m) =>
                m.id === activeMeetingId
                  ? {
                      ...m,
                      messages: m.messages.map((existing) =>
                        existing.id === displayId &&
                        (existing.streamPhase === 'stt' || existing.streamPhase === 'translating')
                          ? { ...existing, streamPhase: 'done' as const }
                          : existing
                      ),
                    }
                  : m
              )
            )
          }, 15000)
          translationTimeoutsRef.current.set(displayId, t)
        }

        if (msg.phase === 'stt') {
          // Only the matching final clears a pending hypothesis; legacy events have no IDs.
          const carryoverTranslation = matchesPendingUtterance
            ? (pendingTranscriptRef.current?.translation ?? '')
            : ''
          if (matchesPendingUtterance) {
            lastTranslatedPartialRef.current = ''
            pendingDirectionRef.current = null
            pendingPartialRef.current = ''
            if (partialThrottleRef.current) {
              clearTimeout(partialThrottleRef.current)
              partialThrottleRef.current = null
            }
            setPendingTranscript(null)
          }
          const streamSpeaker = (msg.speaker as Message['speaker']) ?? 'speaker1'
          setMeetings((prev) =>
            prev.map((m) => {
              if (m.id !== activeMeetingId) return m
              // 병합 조건 (같은 화자일 때만):
              // - 이전 말풍선이 미완성 문장(종결부호 없음) → 무조건 병합.
              //   잘린 문장을 이어붙이는 처리라 문장 수 상한/침묵 시간보다 우선한다.
              // - 이전 말풍선이 완성 문장 → 문장 수 상한 미만 + silenceTimeout 이내일 때만 병합
              const lastMsg = m.messages.at(-1)
              const isSentenceComplete = /[.?!。？！]\s*$/.test((lastMsg?.original ?? '').trimEnd())
              const timeDiff = lastMsg
                ? Date.now() - new Date(lastMsg.timestamp).getTime()
                : Infinity
              const canMerge =
                !msg.translationEngine &&
                !lastMsg?.translationEngine &&
                lastMsg &&
                (lastMsg.streamPhase === undefined || lastMsg.streamPhase === 'done') &&
                lastMsg.pendingSttMessageId === undefined &&
                !lastMsg.imported &&
                lastMsg.speaker === streamSpeaker &&
                lastMsg.detectedLanguage === msg.detectedLanguage &&
                lastMsg.targetLanguage === msg.targetLanguage &&
                (!isSentenceComplete ||
                  (countSentences(lastMsg.original) < MAX_SENTENCES &&
                    timeDiff < SILENCE_TIMEOUT_MS))
              if (canMerge && lastMsg) {
                // Keep the completion identity in the same state update as the merged text.
                return {
                  ...m,
                  messages: m.messages.map((existing) =>
                    existing.id === lastMsg.id
                      ? {
                          ...existing,
                          original: existing.original + ' ' + (msg.originalText ?? ''),
                          streamPhase: 'stt' as const,
                          pendingSttMessageId: msg.messageId,
                        }
                      : existing
                  ),
                }
              }
              // 조건 불충족 — 새 말풍선 생성
              const newMsg: Message = {
                id: msg.messageId,
                speaker: streamSpeaker,
                original: msg.originalText ?? '',
                translation: carryoverTranslation,
                translationEngine: msg.translationEngine,
                detectedLanguage: msg.detectedLanguage,
                targetLanguage: msg.targetLanguage,
                streamPhase: 'stt',
                pendingSttMessageId: msg.messageId,
                timestamp: msg.timestamp,
              }
              return { ...m, messages: [...m.messages, newMsg] }
            })
          )
          scheduleTranslationTimeout(msg.messageId)
        } else if (msg.phase === 'translating') {
          const isManual = msg.messageId.startsWith('__manual__')
          // 빠른 번역 팝업 스트리밍
          if (msg.messageId === '__quick__') {
            setQuickTranslateStream({ text: msg.partialTranslation ?? '', phase: 'translating' })
            return
          }
          // pending/append 자동 번역: translating 무시, done에서 한번에 업데이트
          if (msg.messageId === '__pending__' || msg.messageId === '__pending_append__') return
          // 자동 번역: translating phase 무시, done에서 한번에 업데이트
          if (!isManual) return
          const resolvedId = msg.messageId.slice('__manual__'.length)
          scheduleTranslationTimeout(resolvedId)
          setMeetings((prev) =>
            prev.map((m) =>
              m.id === activeMeetingId
                ? {
                    ...m,
                    messages: m.messages.map((existing) =>
                      existing.id === resolvedId
                        ? {
                            ...existing,
                            // 'me': EN 번역 결과 → original / others: KO 번역 결과 → translation
                            ...(existing.speaker === 'me'
                              ? { original: msg.partialTranslation ?? '' }
                              : { translation: msg.partialTranslation ?? '' }),
                            streamPhase: 'translating' as const,
                          }
                        : existing
                    ),
                  }
                : m
            )
          )
        } else if (msg.phase === 'done') {
          // 빠른 번역 팝업 완료
          if (msg.messageId === '__quick__') {
            setQuickTranslateStream({ text: msg.translatedText ?? '', phase: 'done' })
            return
          }
          if (msg.messageId === '__pending__' || msg.messageId === '__pending_append__') {
            const currentDirection = pendingDirectionRef.current
            if (
              !shouldTranslateSttPartial(sttFallbackRef.current?.to ?? settings.sttProvider) ||
              !currentDirection ||
              (msg.detectedLanguage && msg.detectedLanguage !== currentDirection.source) ||
              (msg.targetLanguage && msg.targetLanguage !== currentDirection.target)
            ) {
              return
            }
          }
          // pending 버블 번역 완료
          if (msg.messageId === '__pending__') {
            setPendingTranscript((prev) =>
              prev ? { ...prev, translation: msg.translatedText ?? '' } : prev
            )
            return
          }
          // pending 버블 증분 번역 append
          if (msg.messageId === '__pending_append__') {
            const appended = msg.translatedText ?? ''
            if (appended) {
              setPendingTranscript((prev) =>
                prev
                  ? {
                      ...prev,
                      translation: prev.translation ? prev.translation + ' ' + appended : appended,
                    }
                  : prev
              )
            }
            return
          }
          // manual 번역 done: 실제 messageId 추출 후 단순 교체
          if (msg.messageId.startsWith('__manual__')) {
            const targetId = msg.messageId.slice('__manual__'.length)
            const t = translationTimeoutsRef.current.get(targetId)
            if (t) {
              clearTimeout(t)
              translationTimeoutsRef.current.delete(targetId)
            }
            setMeetings((prev) =>
              prev.map((m) =>
                m.id === activeMeetingId
                  ? {
                      ...m,
                      messages: m.messages.map((existing) =>
                        existing.id === targetId
                          ? existing.speaker === 'me'
                            ? {
                                ...existing,
                                original: msg.translatedText ?? '',
                                streamPhase: 'done' as const,
                              }
                            : {
                                ...existing,
                                original: msg.originalText ?? existing.original,
                                translation: msg.translatedText ?? '',
                                detectedLanguage: msg.detectedLanguage,
                                targetLanguage: msg.targetLanguage ?? existing.targetLanguage,
                                streamPhase: 'done' as const,
                              }
                          : existing
                      ),
                    }
                  : m
              )
            )
            return
          }
          // Timers use the incoming utterance ID, including merged utterances.
          const t = translationTimeoutsRef.current.get(msg.messageId)
          if (t) {
            clearTimeout(t)
            translationTimeoutsRef.current.delete(msg.messageId)
          }
          setMeetings((prev) =>
            prev.map((m) => {
              if (m.id !== activeMeetingId) return m
              // Resolve after earlier STT updates, even when both arrive in one JS turn.
              const target = m.messages.find(
                (existing) =>
                  existing.id === msg.messageId || existing.pendingSttMessageId === msg.messageId
              )
              if (!target) return m
              const isMerged = target.id !== msg.messageId
              return {
                ...m,
                messages: m.messages.map((existing) =>
                  existing.id === target.id
                    ? existing.speaker === 'me'
                      ? {
                          // 'me': EN 번역 결과 → original, KO 원본(translation) 유지
                          ...existing,
                          original: isMerged
                            ? (existing.original || '') + ' ' + (msg.translatedText ?? '')
                            : (msg.translatedText ?? ''),
                          streamPhase: 'done' as const,
                          pendingSttMessageId: undefined,
                        }
                      : {
                          ...existing,
                          // 병합 시 원문은 stt phase에서 이미 append됨
                          original: isMerged
                            ? existing.original
                            : (msg.originalText ?? existing.original),
                          translation: isMerged
                            ? (existing.translation || '') + ' ' + (msg.translatedText ?? '')
                            : (msg.translatedText ?? ''),
                          detectedLanguage: msg.detectedLanguage,
                          targetLanguage: msg.targetLanguage,
                          streamPhase: 'done' as const,
                          pendingSttMessageId: undefined,
                        }
                    : existing
                ),
              }
            })
          )
        }
      } else if (msg.type === 'tts_stream') {
        const request = pendingRepliesRef.current.get(msg.messageId)
        const targetId =
          request?.meetingId ??
          meetingsRef.current.find((meeting) =>
            meeting.messages.some((message) => message.id === msg.messageId)
          )?.id
        if (msg.phase === 'translating') {
          setMeetings((prev) =>
            prev.map((m) =>
              m.id === targetId
                ? {
                    ...m,
                    messages: m.messages.map((existing) =>
                      existing.id === msg.messageId
                        ? {
                            ...existing,
                            original: msg.partialText ?? '',
                            streamPhase: 'translating' as const,
                          }
                        : existing
                    ),
                  }
                : m
            )
          )
        } else if (msg.phase === 'done') {
          setMeetings((prev) =>
            prev.map((m) =>
              m.id === targetId
                ? {
                    ...m,
                    messages: m.messages.map((existing) =>
                      existing.id === msg.messageId
                        ? {
                            ...existing,
                            original: msg.translatedText ?? '',
                            streamPhase: 'done' as const,
                          }
                        : existing
                    ),
                  }
                : m
            )
          )
          if (request) {
            pendingRepliesRef.current.delete(msg.messageId)
            if (request.reply)
              requestNoteReplyRef.current(request.meetingId, msg.messageId, request.text)
          }
          setIsTtsPending(false)
          if (msg.audioData && settings.ttsAutoPlay) {
            playBase64Audio(msg.audioData, (audio) => {
              ttsAudioRef.current = audio
            })
              .then(() => {
                ttsAudioRef.current = null
              })
              .catch(() => {})
          }
        } else if (msg.phase === 'error') {
          pendingRepliesRef.current.delete(msg.messageId)
          setNoteError('메모 처리에 실패했습니다. 다시 보내 주세요.')
          setMeetings((prev) =>
            prev.map((meeting) => ({
              ...meeting,
              messages: meeting.messages.map((item) =>
                item.id === msg.messageId
                  ? {
                      ...item,
                      streamPhase: 'done' as const,
                      qaStreamPhase: 'error' as const,
                      qaResponse: '번역하지 못했습니다. 메모를 다시 보내 주세요.',
                    }
                  : item
              ),
            }))
          )
          setIsTtsPending(false)
        }
      } else if (msg.type === 'summary_stream') {
        const targetId = msg.meetingId ?? summaryRequestRef.current?.meetingId ?? activeMeetingId
        if (!acceptSummaryGeneration(targetId, msg.summaryGeneration)) return
        const generatedStyle = normalizeSummaryStyle(
          msg.summaryStyle ??
            pendingSummaries.current.get(targetId)?.style ??
            (summaryRequestRef.current?.meetingId === targetId
              ? summaryRequestRef.current.style
              : undefined)
        )
        const generatedLabel = generatedStyle === 'custom' ? msg.summaryLabel : undefined
        if (msg.phase === 'delta') {
          const firstChunk = !summaryStreamsRef.current.has(targetId)
          summaryStreamsRef.current.add(targetId)
          setMeetings((prev) =>
            prev.map((m) =>
              m.id === targetId
                ? {
                    ...m,
                    summary: (firstChunk ? '' : (m.summary ?? '')) + (msg.text ?? ''),
                    summaryGeneration: msg.summaryGeneration ?? m.summaryGeneration,
                    summaryGeneratedStyle: generatedStyle,
                    summaryGeneratedLabel: generatedLabel,
                  }
                : m
            )
          )
        } else if (msg.phase === 'done') {
          summaryStreamsRef.current.delete(targetId)
          setMeetings((prev) =>
            prev.map((m) =>
              m.id === targetId
                ? {
                    ...m,
                    summary: msg.summary ?? m.summary,
                    summaryGeneration: msg.summaryGeneration ?? m.summaryGeneration,
                    summaryGeneratedStyle: generatedStyle,
                    summaryGeneratedLabel: generatedLabel,
                    title: msg.title ?? m.title,
                  }
                : m
            )
          )
          finishSummary(targetId)
          if (targetId === activeMeetingIdRef.current) reloadSchedule()
        } else if (msg.phase === 'error') {
          summaryStreamsRef.current.delete(targetId)
          finishSummary(targetId)
          setMeetings((prev) =>
            prev.map((m) =>
              m.id === targetId
                ? { ...m, summary: `요약 실패: ${msg.error ?? '알 수 없는 오류'}` }
                : m
            )
          )
        }
      } else if (msg.type === 'page_stream') {
        const targetId = msg.meetingId ?? pageGenMeetingIdRef.current
        if (!targetId) return
        if (msg.phase === 'unpublished') {
          unpublishingRef.current.delete(targetId)
          setUnpublishState((s) => (s?.meetingId === targetId ? null : s))
          setMeetings((prev) =>
            prev.map((m) => (m.id === targetId ? { ...m, page: undefined } : m))
          )
        } else if (msg.op === 'unpublish') {
          unpublishingRef.current.delete(targetId)
          setUnpublishState({
            meetingId: targetId,
            status: 'error',
            error: msg.error ?? '회의록을 삭제하지 못했습니다',
          })
        } else if (msg.phase === 'status' || msg.phase === 'delta') {
          if (msg.started) {
            // 자동 생성은 탭의 표시로만 알리고, 보고 있던 요약을 회의록으로 바꾸지 않는다.
            startPageGenFor(targetId)
          }
          const line = (msg.text ?? '').trim()
          if (line) {
            // 이미 끝난(idle/error·타임아웃) 생성의 늦은 이벤트는 무시한다
            setPageGenFor(targetId, (g) =>
              g.status !== 'generating'
                ? g
                : {
                    ...g,
                    status: 'generating',
                    log: msg.phase === 'status' ? [...g.log, line] : g.log,
                  }
            )
          }
        } else if (msg.phase === 'done') {
          setPageGenFor(targetId, PAGE_GEN_IDLE)
          if (msg.page) {
            const isNewPage =
              meetingsRef.current.find((m) => m.id === targetId)?.page?.pageId !== msg.page.pageId
            setMeetings((prev) =>
              prev.map((m) => (m.id === targetId ? { ...m, page: msg.page } : m))
            )
            if (isNewPage && activeTab !== 'page') setHasNewPage(true)
          }
        } else if (msg.phase === 'error') {
          setPageGenFor(targetId, (g) => ({
            ...g,
            status: 'error',
            error: msg.error ?? '알 수 없는 오류',
          }))
        }
      } else if (msg.type === 'qa_stream') {
        const update = (note: Message): Partial<Message> =>
          msg.phase === 'search'
            ? {
                // 찾기 전에 쓴 글은 답변이 아니다
                qaResponse: undefined,
                qaSearch: lookupLabel(msg.tool, msg.query),
                qaStreamPhase: 'streaming',
              }
            : msg.phase === 'delta'
              ? {
                  qaResponse: (note.qaResponse ?? '') + (msg.text ?? ''),
                  qaSearch: undefined,
                  qaStreamPhase: 'streaming',
                }
              : msg.phase === 'done'
                ? {
                    qaResponse: msg.answer ?? note.qaResponse,
                    qaSources: msg.sources,
                    qaSearch: undefined,
                    qaStreamPhase: 'done',
                  }
                : {
                    qaResponse: msg.error ?? '답변을 만들지 못했습니다.',
                    qaSearch: undefined,
                    qaStreamPhase: 'error',
                  }
        setMeetings((prev) =>
          prev.map((m) =>
            m.messages.some((item) => item.id === msg.messageId)
              ? {
                  ...m,
                  messages: m.messages.map((item) =>
                    item.id === msg.messageId && !item.editedAt
                      ? { ...item, ...update(item) }
                      : item
                  ),
                }
              : m
          )
        )
      }
    },
    [
      activeMeetingId,
      activeTab,
      settings.silenceTimeout,
      settings.maxSentencesPerBubble,
      settings.ttsAutoPlay,
      settings.partialTranslationMode,
      settings.partialThrottleMs,
      settings.sttProvider,
      speechSourceLang,
      settings.translationTarget,
      settings.translationModel,
      acceptSummaryGeneration,
      finishSummary,
      applySchedule,
      reloadSchedule,
      setPageGenFor,
      startPageGenFor,
    ]
  )

  const {
    status: wsStatus,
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
  } = useWebSocket({
    meetingId: activeMeetingId,
    onMessage: handleWsMessage,
  })

  // ─── 파일 가져오기: 올린 텍스트·오디오를 대화 발화로 등록 ─────────────────────
  const importInputRef = useRef<HTMLInputElement>(null)
  const appendImportedMessage = useCallback(
    (
      meetingId: string,
      raw: {
        id: string
        speaker: string
        originalText: string
        translatedText: string
        detectedLanguage: string
        targetLanguage?: string
        timestamp: string
      }
    ) => {
      const message: Message = {
        id: raw.id,
        speaker: raw.speaker === 'me' ? 'me' : (raw.speaker as Message['speaker']),
        original: raw.originalText,
        translation: raw.translatedText,
        detectedLanguage: raw.detectedLanguage === 'en' ? 'en' : 'ko',
        targetLanguage:
          raw.targetLanguage === 'en' ? 'en' : raw.targetLanguage === 'ko' ? 'ko' : undefined,
        timestamp: raw.timestamp,
        streamPhase: 'done',
        imported: true,
      }
      setMeetings((prev) =>
        prev.map((meeting) =>
          meeting.id === meetingId && !meeting.messages.some((m) => m.id === message.id)
            ? {
                ...meeting,
                messages: insertByTime(meeting.messages, message),
                messageCount: (meeting.messageCount ?? meeting.messages.length) + 1,
              }
            : meeting
        )
      )
    },
    []
  )
  const fileImport = useFileImport({
    send: sendImportAction,
    languageSettings: () => ({
      sourceLang: settings.sourceLang,
      translationTarget: settings.translationTarget,
      modelId: settings.translationModel,
    }),
    onImportedMessage: appendImportedMessage,
  })
  importEventRef.current = fileImport.handleImportEvent
  const handleImportFileChosen = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? [])
      event.target.value = '' // 같은 파일을 다시 고를 수 있게
      if (!activeMeetingId) return
      for (const file of files) fileImport.startFileImport(activeMeetingId, file)
    },
    [activeMeetingId, fileImport]
  )
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  const confirmClearMessages = useCallback(() => {
    setClearConfirmOpen(false)
    if (!activeMeetingId) return
    if (!sendImportAction({ action: 'clearMessages', meetingId: activeMeetingId }))
      setRecordingNotice('서버에 연결되지 않아 대화를 지우지 못했습니다.')
  }, [activeMeetingId, sendImportAction])
  const [exportMode, setExportMode] = useState<ExportMode | null>(null)
  const activeImports = Object.values(fileImport.imports).filter(
    (item) => item.meetingId === activeMeetingId
  )

  const translateReply = useCallback(
    (id: string, text: string, fast: boolean) =>
      sendTranslate(id, text, 'me', 'ko', 'en', settings.translationModel, fast),
    [sendTranslate, settings.translationModel]
  )
  const prepareReply = useCallback(
    (id: string, utterance: string, intent: string) =>
      sendReplyRequest(id, utterance, intent, settings.translationModel),
    [sendReplyRequest, settings.translationModel]
  )

  // sendTranslateRef 업데이트 (handleWsMessage 선언 이후에 useWebSocket이 오므로 ref로 전달)
  useEffect(() => {
    sendTranslateRef.current = sendTranslate
  }, [sendTranslate])

  useEffect(() => {
    sendQaRequestRef.current = sendQaRequest
  }, [sendQaRequest])

  /** 메모에 대한 답변을 요청한다. 번역과 무관하게 한글 원문으로 묻는다. */
  const requestNoteReply = useCallback((meetingId: string, noteId: string, text: string) => {
    const context = (meetingsRef.current.find((item) => item.id === meetingId)?.messages ?? [])
      .filter((item) => item.original && item.id !== noteId)
      .map((item) => {
        const at = item.startedAt ?? item.timestamp
        return {
          id: item.id,
          speaker: item.speaker,
          original: item.original,
          at,
          time: formatTime(at),
        }
      })
    const error = !sendQaRequestRef.current(noteId, text, meetingId, context)
      ? '연결이 끊겨 답변을 요청하지 못했습니다. 다시 보내 주세요.'
      : null
    setMeetings((prev) =>
      prev.map((meeting) =>
        meeting.id === meetingId
          ? {
              ...meeting,
              messages: meeting.messages.map((item) =>
                item.id === noteId
                  ? {
                      ...item,
                      qaStreamPhase: error ? ('error' as const) : ('streaming' as const),
                      qaResponse: error ?? undefined,
                      qaSources: undefined,
                    }
                  : item
              ),
            }
          : meeting
      )
    )
  }, [])
  useEffect(() => {
    requestNoteReplyRef.current = requestNoteReply
  }, [requestNoteReply])

  // 답변 도중 연결이 끊기면 나머지는 오지 않는다 — "작성 중"에 갇히지 않게 한다.
  useEffect(() => {
    if (wsStatus === 'connected') return
    setMeetings((prev) =>
      prev.some((meeting) => meeting.messages.some((m) => m.qaStreamPhase === 'streaming'))
        ? prev.map((meeting) => ({
            ...meeting,
            messages: meeting.messages.map((item) =>
              item.qaStreamPhase === 'streaming'
                ? {
                    ...item,
                    qaStreamPhase: 'error' as const,
                    qaSearch: undefined,
                    qaResponse:
                      hideRawCitations(item.qaResponse ?? '') ||
                      '연결이 끊겨 답변을 받지 못했습니다.',
                  }
                : item
            ),
          }))
        : prev
    )
  }, [wsStatus])

  // ─── Task #3: Audio capture ─────────────────────────────────────────────────

  const handleChunk = useCallback(
    (wav: string) => {
      sendAudio(
        wav,
        'speaker1',
        speechSourceLang,
        settings.translationTarget,
        settings.translationModel
      )
    },
    [sendAudio, speechSourceLang, settings.translationTarget, settings.translationModel]
  )

  const {
    isRecording: webRecording,
    audioLevel,
    error: audioError,
    interruption: captureInterruption,
    start: startAudio,
    stop: stopAudio,
    flush: flushAudio,
  } = useAudioCapture({
    onChunk: handleChunk,
    chunkDurationMs: sttChunkDuration(
      settings.sttProvider,
      settings.sttChunkSeconds,
      selectedSttStatus
    ),
    audioSource: settings.audioSource,
  })

  const {
    available: nativeApp,
    state: nativeState,
    error: nativeError,
    command: nativeCommand,
  } = useIOSRecording(activeMeetingId, !!user, handleWsMessage, loadMeetingMessages)
  const ownsNativeSession = !!activeMeetingId && nativeState.meetingId === activeMeetingId
  const nativeRecording =
    ownsNativeSession && ['recording', 'interrupted'].includes(nativeState.phase)
  const nativeBusy = ['starting', 'uploading'].includes(nativeState.phase)
  const nativePending = ownsNativeSession && nativeState.phase === 'pending'
  nativeCaptureMeetingRef.current = nativeRecording || nativeBusy ? nativeState.meetingId : null
  if (nativeState.protectedMeetingIds)
    nativeProtectedMeetings.current = new Set(nativeState.protectedMeetingIds)
  const isRecording = webRecording || nativeRecording
  const recordingOffline = HAS_API && webRecording && wsStatus !== 'connected'
  const nativeSettings = useMemo(
    () => ({
      sttProvider: settings.sttProvider,
      sttStreaming: sttStreamingRequested,
      sourceLang: speechSourceLang,
      translationTarget: settings.translationTarget,
      modelId: settings.translationModel,
      translationTiming: settings.translationTiming,
      speaker: 'speaker1',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      chunkMs: Math.max(
        1000,
        sttChunkDuration(settings.sttProvider, settings.sttChunkSeconds, selectedSttStatus)
      ),
    }),
    [
      settings.sttProvider,
      settings.sttChunkSeconds,
      sttStreamingRequested,
      speechSourceLang,
      settings.translationTarget,
      settings.translationModel,
      settings.translationTiming,
      selectedSttStatus,
    ]
  )
  const nativeSettingsJSON = JSON.stringify(nativeSettings)
  useEffect(() => {
    if (nativeRecording)
      void nativeCommand('settings', { settings: JSON.parse(nativeSettingsJSON) })
  }, [nativeRecording, nativeSettingsJSON, nativeCommand])

  isRecordingRef.current = isRecording

  useEffect(() => {
    if (!recordingNotice) return
    const timer = setTimeout(() => setRecordingNotice(null), 8000)
    return () => clearTimeout(timer)
  }, [recordingNotice])

  const recordingAction = sttRecordingAction(
    settings.sttProvider,
    !HAS_API && settings.sttProvider === 'whisper'
      ? { provider: 'whisper', status: 'ready' }
      : selectedSttStatus,
    isRecording
  )
  const prepareSelectedStt = useCallback(
    (provider: SttProvider = settings.sttProvider) => {
      const sent = prepareStt(provider)
      setSttStatuses((previous) => ({
        ...previous,
        [provider]: {
          provider,
          streaming: previous[provider]?.streaming,
          status: sent ? 'starting' : 'error',
          message: sent
            ? '음성 인식 엔진을 준비하고 있습니다. 몇 분 걸릴 수 있습니다.'
            : '서버에 연결한 뒤 다시 준비해 주세요.',
        },
      }))
    },
    [prepareStt, settings.sttProvider]
  )

  useEffect(() => {
    // Whisper also needs capability discovery before choosing batch or stream frames.
    if (wsStatus !== 'connected' || settings.sttProvider === 'transcribe') return
    requestSttStatus(settings.sttProvider)
    const timer = setInterval(() => requestSttStatus(settings.sttProvider), 5000)
    return () => clearInterval(timer)
  }, [wsStatus, settings.sttProvider, requestSttStatus])

  useEffect(() => {
    if (audioError) alert(audioError)
  }, [audioError])

  // WS 재연결 감지: 녹음 중에 연결이 끊겼다 재연결되면 startRecording 재전송
  const prevWsStatusRef = useRef<typeof wsStatus>('disconnected')
  useEffect(() => {
    const prev = prevWsStatusRef.current
    prevWsStatusRef.current = wsStatus
    if (wsStatus === 'connected' && prev !== 'connected' && webRecording) {
      console.warn('[WS] Reconnected during recording — resending startRecording')
      // 백엔드가 선택한 엔진을 다시 시도한다 — 안 되면 다시 stt_fallback 이 온다
      setSttFallback(null)
      // 끊기기 전의 미확정 자막 — 서버가 확정해 따로 보내 준다
      setPendingTranscript(null)
      startRecording({
        sttProvider: settings.sttProvider,
        sttStreaming: sttStreamingRequested,
        sourceLang: speechSourceLang,
        translationTarget: settings.translationTarget,
        modelId: settings.translationModel,
        speaker: 'speaker1',
        translationTiming: settings.translationTiming,
      })
    }
  }, [
    wsStatus,
    webRecording,
    startRecording,
    settings.sttProvider,
    sttStreamingRequested,
    speechSourceLang,
    settings.translationTarget,
    settings.translationModel,
    settings.translationTiming,
  ])

  // 언어 또는 엔진을 변경하면 기존 발화를 마무리하고 새 설정으로 인식한다.
  const prevSourceLangRef = useRef(speechSourceLang)
  const prevTranslationTargetRef = useRef(settings.translationTarget)
  const prevSttProviderRef = useRef(settings.sttProvider)
  useEffect(() => {
    const prev = prevSourceLangRef.current
    const prevTarget = prevTranslationTargetRef.current
    const prevProvider = prevSttProviderRef.current
    prevSourceLangRef.current = speechSourceLang
    prevTranslationTargetRef.current = settings.translationTarget
    prevSttProviderRef.current = settings.sttProvider
    if (
      prev === speechSourceLang &&
      prevTarget === settings.translationTarget &&
      prevProvider === settings.sttProvider
    ) {
      return
    }
    if (!webRecording || wsStatus !== 'connected') return

    console.warn(
      '[WS] speech settings changed during recording (%s/%s → %s/%s)',
      prevProvider,
      prev,
      settings.sttProvider,
      speechSourceLang
    )
    // 이전 언어로 쌓인 partial 은 버린다 — 새 언어 결과와 섞이면 안 된다
    setPendingTranscript(null)
    lastTranslatedPartialRef.current = ''
    pendingPartialRef.current = ''
    pendingDirectionRef.current = null
    // 감지 배지도 리셋 — 이전 모드의 감지값이 남으면 AUTO 진입 직후 오해를 준다
    if (prev !== speechSourceLang || prevProvider !== settings.sttProvider) {
      detectedLangRef.current = null
      setDetectedLang(null)
    }
    if (partialThrottleRef.current) {
      clearTimeout(partialThrottleRef.current)
      partialThrottleRef.current = null
    }
    // WebSocket preserves send order: buffered audio belongs to the old session.
    flushAudio()
    startRecording({
      sttProvider: settings.sttProvider,
      sttStreaming: sttStreamingRequested,
      sourceLang: speechSourceLang,
      translationTarget: settings.translationTarget,
      modelId: settings.translationModel,
      speaker: 'speaker1',
      translationTiming: settings.translationTiming,
    })
  }, [
    speechSourceLang,
    webRecording,
    wsStatus,
    startRecording,
    flushAudio,
    settings.sttProvider,
    sttStreamingRequested,
    settings.translationTarget,
    settings.translationModel,
    settings.translationTiming,
  ])

  // STT 헬스 워치독: Transcribe 녹음 중 25초 무응답 시 startRecording 재전송 (백엔드 세션 자동 재시작 유도)
  useEffect(() => {
    if (!webRecording || settings.sttProvider !== 'transcribe' || wsStatus !== 'connected') return
    lastSttActivityTimeRef.current = Date.now()
    const id = setInterval(() => {
      if (Date.now() - lastSttActivityTimeRef.current > 25_000) {
        console.warn('[STT-Watchdog] 25s 무응답 — startRecording 재전송')
        startRecording({
          sttProvider: settings.sttProvider,
          sttStreaming: sttStreamingRequested,
          sourceLang: speechSourceLang,
          translationTarget: settings.translationTarget,
          modelId: settings.translationModel,
          speaker: 'speaker1',
          translationTiming: settings.translationTiming,
        })
        lastSttActivityTimeRef.current = Date.now()
      }
    }, 10_000)
    return () => clearInterval(id)
  }, [
    webRecording,
    settings.sttProvider,
    sttStreamingRequested,
    wsStatus,
    speechSourceLang,
    settings.translationTarget,
    settings.translationModel,
    settings.translationTiming,
    startRecording,
  ])

  // Connect on page load (and reconnect when active meeting changes); cleanup on unmount
  useEffect(() => {
    if (!HAS_API || !activeMeetingId) return
    connect()
  }, [activeMeetingId]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // 미팅을 바꾸면 그 미팅의 생성 상태를 복원한다 (생성 중이던 미팅으로 돌아오면 "생성 중")
    setPageGen(pageGenByMeetingRef.current.get(activeMeetingId) ?? PAGE_GEN_IDLE)
  }, [activeMeetingId])

  // 마이크를 끄고 화면의 진행 중 자막 상태를 정리한다 (서버에 보내는 정지 신호는 호출부가 고른다)
  const resetLocalRecording = useCallback(() => {
    stopAudio()
    setPendingTranscript(null)
    pendingDirectionRef.current = null
    lastTranslatedPartialRef.current = ''
    if (partialThrottleRef.current) {
      clearTimeout(partialThrottleRef.current)
      partialThrottleRef.current = null
    }
    pendingPartialRef.current = ''
    translationTimeoutsRef.current.forEach((t) => clearTimeout(t))
    translationTimeoutsRef.current.clear()
  }, [stopAudio])

  useEffect(() => {
    // 폴백 중에는 선택한 엔진 상태와 무관하게 녹음이 돈다 — 엔진이 죽었다고 녹음을 끊지 않는다.
    if (
      webRecording &&
      !sttFallback &&
      shouldStopSttRecording(settings.sttProvider, selectedSttStatus)
    ) {
      resetLocalRecording()
      stopRecording()
    }
  }, [
    webRecording,
    sttFallback,
    settings.sttProvider,
    selectedSttStatus,
    resetLocalRecording,
    stopRecording,
  ])

  useEffect(() => {
    if (!isRecording) {
      setSttFallback(null)
      setRecordingNotice(null)
    }
  }, [isRecording])

  const handleSttSelect = useCallback(
    (provider: SttProvider) => {
      if (isRecording && provider === settings.sttProvider) return
      if (webRecording) {
        resetLocalRecording()
        stopRecording()
      }
      updateSettings({ sttProvider: provider })
      if (isManagedStt(provider, sttStatuses[provider])) prepareSelectedStt(provider)
    },
    [
      isRecording,
      webRecording,
      settings.sttProvider,
      resetLocalRecording,
      stopRecording,
      updateSettings,
      prepareSelectedStt,
      sttStatuses,
    ]
  )

  const handleToggleRecording = useCallback(async () => {
    if (HAS_API && !activeMeetingId && !isRecording) return
    if (iosRecordingChannel()) {
      if (nativeControlBusy.current || nativeBusy) return
      nativeControlBusy.current = true
      try {
        const action = nativeRecording ? 'stop' : nativePending ? 'retry' : 'start'
        if (await nativeCommand(action, { settings: nativeSettings })) {
          setPausedMeetings((prev) => ({ ...prev, [activeMeetingId]: action !== 'start' }))
          if (action === 'stop' && settings.autoSummarizeMessageCount > 0)
            handleSummarizeRef.current()
        }
      } finally {
        nativeControlBusy.current = false
      }
      return
    }
    if (recordingAction === 'prepare') {
      prepareSelectedStt()
      return
    }
    if (recordingAction === 'wait') return
    if (isRecording) {
      resetLocalRecording()
      stopRecording()
      setPausedMeetings((previous) => ({ ...previous, [activeMeetingId]: true }))
      // 녹음 종료 시 자동 요약 (autoSummarizeMessageCount > 0 일 때)
      if (settings.autoSummarizeMessageCount > 0) {
        handleSummarizeRef.current()
      }
    } else {
      if (!(await startAudio())) return
      setPausedMeetings((previous) => ({ ...previous, [activeMeetingId]: false }))
      startRecording({
        sttProvider: settings.sttProvider,
        sttStreaming: sttStreamingRequested,
        sourceLang: speechSourceLang,
        translationTarget: settings.translationTarget,
        modelId: settings.translationModel,
        speaker: 'speaker1',
        translationTiming: settings.translationTiming,
      })
    }
  }, [
    activeMeetingId,
    nativeBusy,
    nativeRecording,
    nativePending,
    nativeSettings,
    nativeCommand,
    isRecording,
    startAudio,
    resetLocalRecording,
    startRecording,
    stopRecording,
    settings.sttProvider,
    sttStreamingRequested,
    speechSourceLang,
    settings.translationTarget,
    settings.translationModel,
    settings.translationTiming,
    settings.autoSummarizeMessageCount,
    recordingAction,
    prepareSelectedStt,
  ])

  // ─── Task #8: Summarize ─────────────────────────────────────────────────────

  const handleSummaryStyleChange = useCallback(
    async (style: SummaryStyle, templateId?: string) => {
      const meetingId = activeMeetingId
      if (
        !meetingId ||
        summaryStyleSavingRef.current.has(meetingId) ||
        pendingSummaries.current.has(meetingId) ||
        (meetingEnd?.meetingId === meetingId && isEnding(meetingEnd))
      )
        return
      // 내 양식은 서버가 사본을 만들어 돌려준다 — 같은 회의의 다음 요약은 그 사본을 쓴다
      let savedCustom: SummaryCustom | undefined
      const saving = HAS_API
        ? api.meetings.updateSummaryStyle(meetingId, style, templateId).then((result) => {
            savedCustom = result.summaryCustom
            return normalizeSummaryStyle(result.summaryStyle)
          })
        : Promise.resolve(style)
      summaryStyleSavingRef.current.set(meetingId, saving)
      setSummaryStyleSaving((prev) => ({ ...prev, [meetingId]: true }))
      setSummaryStyleErrors((prev) => ({ ...prev, [meetingId]: undefined }))
      try {
        const saved = await saving
        setMeetings((prev) =>
          prev.map((meeting) =>
            meeting.id === meetingId
              ? {
                  ...meeting,
                  summaryStyle: normalizeSummaryStyle(saved),
                  summaryCustom: savedCustom ?? meeting.summaryCustom,
                }
              : meeting
          )
        )
      } catch {
        setSummaryStyleErrors((prev) => ({
          ...prev,
          [meetingId]: '요약 방식을 저장하지 못했습니다. 다시 선택해 주세요.',
        }))
      } finally {
        summaryStyleSavingRef.current.delete(meetingId)
        setSummaryStyleSaving((prev) => ({ ...prev, [meetingId]: false }))
      }
    },
    [activeMeetingId, meetingEnd]
  )

  // force=true: 버튼 클릭 시 stuck 상태 강제 리셋 후 재시도
  // force=false (기본): 자동 요약 트리거 — 이미 진행 중이면 skip
  const handleSummarize = useCallback(
    async (force = false) => {
      if (!activeMeetingId) return
      // A recording-stop trigger must survive a pending preference save,
      // even when there are fewer than N new messages for the periodic trigger.
      const saving = summaryStyleSavingRef.current.get(activeMeetingId)
      const savedStyle = saving ? await saving.catch(() => undefined) : undefined
      const previousRun = pendingSummaries.current.get(activeMeetingId)
      if (previousRun && !force) return

      const currentMeeting = meetingsRef.current.find((m) => m.id === activeMeetingId)
      const currentMessages = spokenMessages(currentMeeting?.messages ?? [])
      const summaryStyle = savedStyle ?? normalizeSummaryStyle(currentMeeting?.summaryStyle)
      const msgCount = currentMessages.length

      if (msgCount === 0) return

      // Navigate when the user asks for a summary, not when an asynchronous
      // result arrives: background updates must not interrupt writing notes.
      if (force) {
        setRightPanel('summary')
        setSummaryOpen(true)
      }

      clearTimeout(previousRun?.timer)
      const run: PendingSummary = {
        style: summaryStyle,
        previousGeneration: currentMeeting?.summaryGeneration,
      }
      pendingSummaries.current.set(activeMeetingId, run)
      setSummarizingMeetings(new Set(pendingSummaries.current.keys()))
      summaryRequestRef.current = { meetingId: activeMeetingId, style: summaryStyle }
      summaryStreamsRef.current.delete(activeMeetingId)

      if (!HAS_API) {
        setMeetings((prev) =>
          prev.map((m) =>
            m.id === activeMeetingId
              ? { ...m, summary: 'API 엔드포인트를 설정하면 Bedrock Claude로 요약이 생성됩니다.' }
              : m
          )
        )
        finishSummary(activeMeetingId, run)
        return
      }

      // WS 경로: connected이고 실제로 send 성공한 경우에만
      if (wsStatus === 'connected') {
        const wsMessages = currentMessages
          .filter((m) => m.original)
          .map((m) => ({ speaker: m.speaker, original: m.original, timestamp: m.timestamp }))
        const sent = sendSummarize(activeMeetingId, wsMessages, summaryStyle)
        if (sent) {
          setMeetings((prev) =>
            prev.map((m) => (m.id === activeMeetingId ? { ...m, summary: '' } : m))
          )
          lastSummarizedCountRef.current[activeMeetingId] = msgCount
          // Safety: 5분 후 강제 리셋 (WS done/error 미수신 대비). 상세 요약은 긴 미팅에서 1~3분 걸린다.
          run.timer = setTimeout(() => finishSummary(activeMeetingId, run), 300_000)
          return
        }
        // WS status는 connected이지만 실제 소켓 not OPEN → REST fallback
      }

      // REST API fallback
      try {
        const { summary, summaryGeneration, title, summaryGeneratedStyle, summaryGeneratedLabel } =
          await api.meetings.summarize(activeMeetingId, summaryStyle)
        if (
          pendingSummaries.current.get(activeMeetingId) !== run ||
          !acceptSummaryGeneration(activeMeetingId, summaryGeneration)
        )
          return
        if (activeMeetingIdRef.current === activeMeetingId) reloadSchedule()
        lastSummarizedCountRef.current[activeMeetingId] = msgCount
        setMeetings((prev) =>
          prev.map((m) =>
            m.id === activeMeetingId
              ? {
                  ...m,
                  summary: parseSummary(summary),
                  summaryGeneration,
                  summaryGeneratedStyle: normalizeSummaryStyle(
                    summaryGeneratedStyle ?? summaryStyle
                  ),
                  summaryGeneratedLabel,
                  title: title ?? m.title,
                }
              : m
          )
        )
      } catch {
        // Silent — user can retry via button
      } finally {
        finishSummary(activeMeetingId, run)
      }
    },
    [
      activeMeetingId,
      wsStatus,
      sendSummarize,
      acceptSummaryGeneration,
      finishSummary,
      reloadSchedule,
    ]
  )

  // Keep ref in sync for use inside timers
  useEffect(() => {
    handleSummarizeRef.current = handleSummarize
  })

  // ─── 미팅 종료 · 녹음 파일 ─────────────────────────────────────────────────

  // 서버가 마지막 발언 저장 후 페이지를 자동 생성하고, 오디오·요약·메일을 마무리한다.
  const handleEndMeeting = useCallback(async () => {
    if (
      !activeMeetingId ||
      activeMeetingLoadState ||
      summaryStyleSavingRef.current.has(activeMeetingId)
    )
      return
    if (nativeApp && (nativeControlBusy.current || nativeBusy)) return
    if (nativeApp && (nativeRecording || nativePending)) {
      nativeControlBusy.current = true
      try {
        if (
          !(await nativeCommand(nativeRecording ? 'stop' : 'retry', { settings: nativeSettings }))
        )
          return
        setPausedMeetings((previous) => ({ ...previous, [activeMeetingId]: true }))
      } finally {
        nativeControlBusy.current = false
      }
    }
    const currentMeeting = meetingsRef.current.find((m) => m.id === activeMeetingId)
    const currentMessages = spokenMessages(currentMeeting?.messages ?? [])
    const summaryStyle = normalizeSummaryStyle(currentMeeting?.summaryStyle)
    const wsMessages = currentMessages
      .filter((m) => m.original)
      .map((m) => ({
        speaker: m.speaker,
        original: m.original,
        translation: m.translation,
        timestamp: m.timestamp,
        detectedLanguage: m.detectedLanguage,
      }))
    // endMeeting closes server-side audio intake, so enqueue the buffered tail first.
    if (webRecording) flushAudio()
    if (
      !sendEndMeeting(
        activeMeetingId,
        settings.emailOnEnd,
        nativeApp ? undefined : wsMessages,
        summaryStyle,
        normalizePageStyle(currentMeeting?.pageStyle, settings.defaultPageStyle)
      )
    ) {
      setMeetingEnd({
        meetingId: activeMeetingId,
        phase: 'error',
        error: '서버와 연결되어 있지 않습니다.',
      })
      return
    }
    if (webRecording) resetLocalRecording()
    setPausedMeetings((previous) => ({ ...previous, [activeMeetingId]: false }))
    const meetingId = activeMeetingId
    summaryRequestRef.current = { meetingId, style: summaryStyle }
    summaryStreamsRef.current.delete(meetingId)
    setMeetingEnd({ meetingId, phase: 'audio' })
    // 진행 중에 다른 미팅으로 옮기거나 소켓이 끊기면 결과 이벤트를 못 받는다 — 버튼이 "종료 중"에 갇히지 않게.
    // 서버 쪽 처리(요약 최대 수 분 + 메일)는 그와 무관하게 끝까지 간다.
    setTimeout(() => {
      setMeetingEnd((s) =>
        s?.meetingId === meetingId && (s.phase === 'audio' || s.phase === 'summary')
          ? {
              meetingId,
              phase: 'error',
              error: '종료 결과를 받지 못했습니다. 메일함이나 요약 패널을 확인해 주세요.',
            }
          : s
      )
    }, 360_000)
    // 서버 요약이 summary_stream 으로 흘러 들어온다 — 요약 패널을 열어 둔다
    if (currentMessages.length > 0) {
      lastSummarizedCountRef.current[activeMeetingId] = currentMessages.length
      setMeetings((prev) => prev.map((m) => (m.id === activeMeetingId ? { ...m, summary: '' } : m)))
      setRightPanel('summary')
      setSummaryOpen(true)
      setActiveTab('summary')
    }
  }, [
    activeMeetingId,
    activeMeetingLoadState,
    webRecording,
    nativeApp,
    nativeBusy,
    nativeRecording,
    nativePending,
    nativeCommand,
    nativeSettings,
    flushAudio,
    sendEndMeeting,
    settings.emailOnEnd,
    settings.defaultPageStyle,
    resetLocalRecording,
  ])

  const handleDownloadAudio = useCallback(() => {
    if (!activeMeetingId) return
    if (!sendPrepareAudio(activeMeetingId)) {
      setAudioPrep({
        meetingId: activeMeetingId,
        pending: false,
        error: '서버와 연결되어 있지 않습니다.',
      })
      return
    }
    const meetingId = activeMeetingId
    setAudioPrep({ meetingId, pending: true })
    // 응답을 놓치면(재접속 등) 버튼이 "준비 중"에 갇히지 않게 — 1시간 녹음 합치기도 수십 초면 끝난다
    setTimeout(() => {
      setAudioPrep((p) =>
        p?.meetingId === meetingId && p.pending
          ? { meetingId, pending: false, error: '응답이 없습니다. 다시 시도해 주세요.' }
          : p
      )
    }, 120_000)
  }, [activeMeetingId, sendPrepareAudio])

  // ─── Meeting page (AgentCore Harness) ───────────────────────────────────────

  // 회의록을 만든 뒤에 일정을 연결한 회의. 회의록에는 그 일정이 아직 반영되지 않았다
  const [pageMissingSchedule, setPageMissingSchedule] = useState('')
  const handleGeneratePage = useCallback(() => {
    if (!activeMeetingId || !HAS_API) return
    const meetingId = activeMeetingId
    if (pageGenByMeetingRef.current.get(meetingId)?.status === 'generating') return
    const meeting = meetingsRef.current.find((m) => m.id === meetingId)
    const currentMessages = spokenMessages(meeting?.messages ?? [])
    if (currentMessages.length === 0) return
    // 녹음 중에는 DynamoDB 에 아직 없는 메시지가 있을 수 있어 인라인으로 함께 보낸다
    const inline = isRecording
      ? currentMessages
          .filter((m) => m.original)
          .map((m) => ({
            speaker: m.speaker,
            original: m.original,
            translation: m.translation,
            timestamp: m.timestamp,
            detectedLanguage: m.detectedLanguage,
          }))
      : undefined
    const sent = sendGeneratePage(
      meetingId,
      inline,
      normalizePageStyle(meeting?.pageStyle, settings.defaultPageStyle)
    )
    if (!sent) {
      setPageGenFor(meetingId, {
        status: 'error',
        log: [],
        error: '서버와 연결되어 있지 않습니다.',
      })
      return
    }
    startPageGenFor(meetingId)
    setPageMissingSchedule('')
    setRightPanel('page')
    setSummaryOpen(true)
    setActiveTab('page')
  }, [
    activeMeetingId,
    isRecording,
    sendGeneratePage,
    setPageGenFor,
    startPageGenFor,
    settings.defaultPageStyle,
  ])

  // 회의 종료 시 자동으로 만드는 페이지에도 쓰이도록 선택을 회의에 저장한다
  const handlePageStyleChange = useCallback(
    async (style: PageStyle) => {
      const meetingId = activeMeetingId
      if (!meetingId || pageStyleSaving[meetingId]) return
      setPageStyleSaving((prev) => ({ ...prev, [meetingId]: true }))
      setPageStyleErrors((prev) => ({ ...prev, [meetingId]: undefined }))
      try {
        if (HAS_API) await api.meetings.updatePageStyle(meetingId, style)
        setMeetings((prev) =>
          prev.map((m) => (m.id === meetingId ? { ...m, pageStyle: style } : m))
        )
      } catch {
        setPageStyleErrors((prev) => ({
          ...prev,
          [meetingId]: '회의록 스타일을 저장하지 못했습니다. 다시 선택해 주세요.',
        }))
      } finally {
        setPageStyleSaving((prev) => ({ ...prev, [meetingId]: false }))
      }
    },
    [activeMeetingId, pageStyleSaving]
  )

  const handleSharePage = useCallback(
    async (shared: boolean) => {
      const meetingId = activeMeetingId
      const pageId = meetingsRef.current.find((m) => m.id === meetingId)?.page?.pageId
      if (!meetingId || !pageId) return
      const { page } = await api.meetings.sharePage(meetingId, pageId, shared)
      setMeetings((prev) =>
        prev.map((m) => (m.id === meetingId && m.page?.pageId === pageId ? { ...m, page } : m))
      )
    },
    [activeMeetingId]
  )

  const handleUnpublishPage = useCallback(() => {
    const meetingId = activeMeetingId
    // 중복 클릭 방지: 응답이 올 때까지 같은 미팅의 해제 요청은 한 번만 보낸다
    if (!meetingId || unpublishingRef.current.has(meetingId)) return
    if (!sendUnpublishPage(meetingId)) {
      setUnpublishState({ meetingId, status: 'error', error: '서버와 연결되어 있지 않습니다.' })
      return
    }
    unpublishingRef.current.add(meetingId)
    pageGenMeetingIdRef.current = meetingId
    setUnpublishState({ meetingId, status: 'pending' })
  }, [activeMeetingId, sendUnpublishPage])

  // 생성 중인 미팅의 실제 결과를 API 로 확인한다 — 소켓이 끊기면 done 이벤트를 못 받을 수 있다
  const reconcilePageGen = useCallback(async () => {
    const currentId = activeMeetingIdRef.current
    // 종료 후 요약을 기다리다 연결이 끊기면 시작 이벤트 자체를 놓칠 수 있다.
    if (currentId && pageGenByMeetingRef.current.get(currentId)?.status !== 'generating') {
      sendPageStatus(currentId, true)
    }
    const pending = Array.from(pageGenByMeetingRef.current.entries()).filter(
      ([, g]) => g.status === 'generating'
    )
    for (const [meetingId, g] of pending) {
      try {
        // 페이지만 필요하다 — 대화 전체를 받지 않는다
        const page = (await api.meetings.getInfo(meetingId)).page
        const isNew =
          !!page &&
          page.pageId !== g.prevPageId &&
          Date.parse(page.generatedAt) >= (g.startedAt ?? 0) - PAGE_GEN_CLOCK_SKEW_MS
        if (isNew) {
          setMeetings((prev) => prev.map((m) => (m.id === meetingId ? { ...m, page } : m)))
          setPageGenFor(meetingId, PAGE_GEN_IDLE)
          continue
        }
      } catch {
        // 다음 주기에 다시 확인한다
      }
      // 새 페이지가 없으면 서버에 묻는다 — 실패(error)는 DynamoDB 에 남지 않아 API 로는 알 수 없다
      sendPageStatus(meetingId)
    }
  }, [setPageGenFor, sendPageStatus])

  useEffect(() => {
    if (!HAS_API) return
    const id = setInterval(() => void reconcilePageGen(), PAGE_GEN_POLL_MS)
    return () => clearInterval(id)
  }, [reconcilePageGen])

  const prevPageWsStatusRef = useRef<typeof wsStatus>(wsStatus)
  useEffect(() => {
    const prev = prevPageWsStatusRef.current
    prevPageWsStatusRef.current = wsStatus
    if (wsStatus === 'connected' && prev !== 'connected') {
      void reconcilePageGen()
      if (!scheduleRequest.current) reloadSchedule()
    } else if (wsStatus !== 'connected' && unpublishingRef.current.size > 0) {
      // 연결이 끊기면 해제 응답을 받을 수 없다 — 다시 시도할 수 있게 풀어 준다
      unpublishingRef.current.clear()
      setUnpublishState((s) =>
        s?.status === 'pending'
          ? { ...s, status: 'error', error: '연결이 끊겼습니다. 다시 시도하세요.' }
          : s
      )
    }
  }, [wsStatus, reconcilePageGen, reloadSchedule])

  // Auto-summary: every N new messages (disabled when 0)
  useEffect(() => {
    const n = settings.autoSummarizeMessageCount
    if (n === 0) return
    const count = spokenMessages(activeMeeting?.messages ?? []).length
    const lastCount = lastSummarizedCountRef.current[activeMeetingId ?? ''] ?? 0
    if (count >= n && count - lastCount >= n) {
      handleSummarizeRef.current()
    }
  }, [
    activeMeeting?.messages.length,
    activeMeetingId,
    settings.autoSummarizeMessageCount,
    summaryStyleSaving,
  ])

  // ─── Task #9: TTS ────────────────────────────────────────────────────────────

  // ─── Unified audio stop ──────────────────────────────────────────────────────

  const handleStopAllAudio = useCallback(() => {
    if (ttsAudioRef.current) {
      ttsAudioRef.current.pause()
      ttsAudioRef.current = null
    }
    if (msgAudioRef.current) {
      msgAudioRef.current.pause()
      msgAudioRef.current = null
    }
    setIsTtsPending(false)
    setPlayingMessageId(null)
    setIsMessageLoading(false)
  }, [])

  // ─── Issue #44: Per-message manual translation ───────────────────────────────

  const handleTranslateMessage = useCallback(
    (id: string, text: string, speaker: string, detectedLanguage?: 'ko' | 'en') => {
      if (!text || wsStatus !== 'connected') return
      // 'me' speaker: 항상 KO → EN (내가 입력한 한국어를 영어 음성으로 내보내는 경로)
      // 그 외: AUTO 면 저장된 감지 언어의 반대편으로, 수동이면 설정된 방향으로.
      const isMe = speaker === 'me'
      const dir = resolveDirection(
        speechSourceLang,
        settings.translationTarget,
        detectedLanguage ?? detectedLangRef.current
      )
      const sourceLang = isMe ? 'ko' : (detectedLanguage ?? dir.source)
      const targetLang = isMe ? 'en' : dir.target
      // __manual__ 프리픽스: translating phase에서 complete 모드여도 항상 스트리밍
      sendTranslate(
        `__manual__${id}`,
        text,
        speaker,
        sourceLang,
        targetLang,
        settings.translationModel
      )
      // Optimistically mark the result field as loading
      setMeetings((prev) =>
        prev.map((m) =>
          m.id === activeMeetingId
            ? {
                ...m,
                messages: m.messages.map((msg) =>
                  msg.id === id
                    ? isMe
                      ? { ...msg, original: '', streamPhase: 'stt' as const }
                      : {
                          ...msg,
                          translation: '',
                          targetLanguage: targetLang,
                          streamPhase: 'stt' as const,
                        }
                    : msg
                ),
              }
            : m
        )
      )
    },
    [
      wsStatus,
      sendTranslate,
      activeMeetingId,
      speechSourceLang,
      settings.translationTarget,
      settings.translationModel,
    ]
  )

  // ─── Per-message TTS ─────────────────────────────────────────────────────────

  const handlePlayMessage = useCallback(
    async (id: string, text: string) => {
      if (!HAS_API || !text) return

      // Stop everything before starting new playback
      if (ttsAudioRef.current) {
        ttsAudioRef.current.pause()
        ttsAudioRef.current = null
        setIsTtsPending(false)
      }
      if (msgAudioRef.current) {
        msgAudioRef.current.pause()
        msgAudioRef.current = null
      }

      setPlayingMessageId(id)
      setIsMessageLoading(true)

      try {
        const { audioData } = await api.tts.synthesize(
          text,
          settings.pollyEngine,
          settings.pollyVoiceId,
          false,
          settings.translationModel
        )
        setIsMessageLoading(false)
        await playBase64Audio(audioData, (audio) => {
          msgAudioRef.current = audio
        })
      } catch {
        // Silent on failure
      } finally {
        msgAudioRef.current = null
        setPlayingMessageId(null)
        setIsMessageLoading(false)
      }
    },
    [settings.pollyEngine, settings.pollyVoiceId, settings.translationModel]
  )

  const savePlainNote = useCallback(async (meetingId: string, message: Message) => {
    if (savingNotesRef.current.has(message.id)) return
    savingNotesRef.current.add(message.id)
    const updateState = (noteSaveState: Message['noteSaveState']) =>
      setMeetings((prev) =>
        prev.map((meeting) =>
          meeting.id === meetingId
            ? {
                ...meeting,
                messages: meeting.messages.map((item) =>
                  item.id === message.id ? { ...item, noteSaveState } : item
                ),
              }
            : meeting
        )
      )
    updateState('saving')
    try {
      if (HAS_API)
        await api.meetings.saveNote(meetingId, {
          id: message.id,
          text: message.original,
          timestamp: message.timestamp,
        })
      updateState(undefined)
    } catch {
      updateState('error')
    } finally {
      savingNotesRef.current.delete(message.id)
    }
  }, [])

  /** 성공하면 true. 실패하면 화면의 글은 그대로 두고 카드에서 다시 시도하게 한다. */
  const handleEditNote = useCallback(
    async (note: Message, text: string) => {
      const meetingId = activeMeetingId
      try {
        const editedAt = HAS_API
          ? (await api.meetings.updateNote(meetingId, note.id, text)).editedAt
          : new Date().toISOString()
        setMeetings((prev) =>
          prev.map((meeting) =>
            meeting.id === meetingId
              ? {
                  ...meeting,
                  messages: meeting.messages.map((item) =>
                    item.id === note.id ? applyNoteEdit(item, text, editedAt) : item
                  ),
                }
              : meeting
          )
        )
        return true
      } catch {
        return false
      }
    },
    [activeMeetingId]
  )

  const handleDeleteNote = useCallback(
    async (note: Message) => {
      const meetingId = activeMeetingId
      try {
        // 저장에 실패한 메모도 응답만 잃고 저장됐을 수 있어 서버에 지워 달라고 한다(없으면 성공 처리).
        if (HAS_API) await api.meetings.deleteNote(meetingId, note.id)
        setMeetings((prev) =>
          prev.map((meeting) =>
            meeting.id === meetingId
              ? {
                  ...meeting,
                  messages: meeting.messages.filter((item) => item.id !== note.id),
                  messageCount:
                    meeting.messageCount === undefined
                      ? undefined
                      : Math.max(0, meeting.messageCount - 1),
                }
              : meeting
          )
        )
        return true
      } catch {
        return false
      }
    },
    [activeMeetingId]
  )

  const handleNoteInput = useCallback(
    (value: string) => {
      if (!value.trim()) noteDraftRef.current = null
      else if (noteDraftRef.current?.meetingId !== activeMeetingId)
        noteDraftRef.current = {
          meetingId: activeMeetingId,
          at: new Date().toISOString(),
          awaitingSpeech: !!pendingTranscriptRef.current?.text,
        }
      setTtsInput(value)
    },
    [activeMeetingId]
  )

  const clearMessageJump = useCallback(() => setMessageJump(null), [])

  const handleSend = useCallback(() => {
    if (!ttsInput.trim() || isTtsPending || !activeMeetingId) return
    setNoteError(null)
    const { translateNotes, receiveReplies } = settings
    // 번역이나 답변을 켰는데 조용히 메모만 저장하지 않는다.
    if ((translateNotes || receiveReplies) && HAS_API && wsStatus !== 'connected') {
      const options = [translateNotes && '번역', receiveReplies && '답변받기'].filter(Boolean)
      setNoteError(
        `서버에 연결 중입니다. 잠시 후 다시 보내거나 ${options.join('·')}${translateNotes && !receiveReplies ? '을' : '를'} 꺼 주세요.`
      )
      return
    }
    const text = ttsInput.trim()
    const draft = noteDraftRef.current
    noteDraftRef.current = null
    // 번역한 글은 서버가 받은 시각으로 저장하므로 화면도 보낸 시각을 쓴다.
    const startedWriting =
      !translateNotes && draft?.meetingId === activeMeetingId && !draft.awaitingSpeech
    const message: Message = {
      id: crypto.randomUUID(),
      speaker: 'me',
      timestamp: startedWriting ? draft.at : new Date().toISOString(),
      original: translateNotes ? '' : text,
      translation: translateNotes ? text : '',
      streamPhase: translateNotes && HAS_API ? 'stt' : 'done',
      noteOnly: !translateNotes,
    }
    setTtsInput('')
    setRightPanel('notes')
    setSummaryOpen(true)
    setActiveTab('notes')
    setHasNewNotes(false)
    setMeetings((prev) =>
      prev.map((meeting) =>
        meeting.id === activeMeetingId
          ? { ...meeting, messages: insertNote(meeting.messages, message) }
          : meeting
      )
    )

    if (!translateNotes) {
      void savePlainNote(activeMeetingId, message)
      if (receiveReplies && HAS_API) requestNoteReply(activeMeetingId, message.id, text)
      return
    }
    if (!HAS_API) return
    msgAudioRef.current?.pause()
    msgAudioRef.current = null
    setPlayingMessageId(null)
    setIsMessageLoading(false)
    setIsTtsPending(true)
    pendingRepliesRef.current.set(message.id, {
      meetingId: activeMeetingId,
      text,
      reply: receiveReplies,
    })
    sendTtsRequest(
      message.id,
      text,
      settings.translationModel,
      settings.pollyEngine,
      settings.pollyVoiceId
    )
  }, [
    ttsInput,
    isTtsPending,
    activeMeetingId,
    settings,
    wsStatus,
    savePlainNote,
    requestNoteReply,
    sendTtsRequest,
  ])

  // ─── Meeting selection ────────────────────────────────────────────────────────

  const handleSelectMeeting = useCallback(
    (id: string) => {
      if (
        nativeControlBusy.current ||
        (nativeCaptureMeetingRef.current && nativeCaptureMeetingRef.current !== id)
      ) {
        setRecordingNotice('현재 녹음을 마친 뒤 다른 회의로 이동해 주세요.')
        return
      }
      // 모바일은 보던 탭을 유지하고, 데스크톱은 옆 패널에 선택한 회의의 요약을 연다.
      if (desktopLayout && (!isRecording || id !== activeMeetingIdRef.current)) {
        setRightPanel('summary')
        setSummaryOpen(true)
        setActiveTab('summary')
      }
      setActiveMeetingId(id)
      setSidebarOpen(false)
      if (HAS_API) loadMeetingMessages(id)
    },
    [desktopLayout, isRecording, loadMeetingMessages]
  )

  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 1024px)')
    const closeDrawer = () => {
      setDesktopLayout(desktop.matches)
      if (desktop.matches) {
        setSidebarOpen(false)
        setMobileBriefOpen(false)
      }
    }
    closeDrawer()
    desktop.addEventListener('change', closeDrawer)
    return () => desktop.removeEventListener('change', closeDrawer)
  }, [])

  useEffect(() => {
    if (!conversationVisible) {
      if (activeTab === 'voice') {
        setActiveTab('notes')
        setRightPanel('notes')
      }
      setSummaryOpen(true)
    }
  }, [conversationVisible, activeTab])

  const activeMeetingEnd = meetingEnd?.meetingId === activeMeetingId ? meetingEnd : null
  const scheduleRevision = meetingSchedule?.revision
  const scheduleLoaded = !!meetingSchedule
  useEffect(() => {
    if (wsStatus === 'connected' && activeMeetingId && scheduleLoaded)
      refreshRecordingSchedule(activeMeetingId, scheduleRevision)
  }, [wsStatus, activeMeetingId, scheduleLoaded, scheduleRevision, refreshRecordingSchedule])
  const lookupStatus =
    scheduleReadError && scheduleReadError === activeMeetingId
      ? 'error'
      : isRecording && lookup?.id === activeMeetingId
        ? lookup.status
        : meetingSchedule?.revision
          ? 'ready'
          : 'waiting'
  useEffect(() => {
    if (!isRecording || !HAS_API || (lookupStatus !== 'waiting' && lookupStatus !== 'searching'))
      return
    const timer = window.setTimeout(
      () => setLookup({ id: activeMeetingId, status: 'error' }),
      24_000
    )
    return () => window.clearTimeout(timer)
  }, [isRecording, activeMeetingId, lookupStatus])
  const summaryInProgress = isSummarizing || isEnding(activeMeetingEnd)
  useEffect(() => {
    if (!HAS_API || (HAS_COGNITO && !user) || !activeMeetingId) return
    const controller = new AbortController()
    scheduleRequest.current = controller
    setScheduleReadError('')
    const timer = window.setTimeout(() => {
      if (controller.signal.aborted) return
      setScheduleReadError(activeMeetingId)
      controller.abort()
    }, SCHEDULE_READ_TIMEOUT_MS)
    const release = () => {
      window.clearTimeout(timer)
      if (scheduleRequest.current === controller) scheduleRequest.current = undefined
    }
    controller.signal.addEventListener('abort', release, { once: true })
    api.notion
      .schedule(activeMeetingId, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) applySchedule(activeMeetingId, value)
      })
      .catch(() => {
        if (!controller.signal.aborted) setScheduleReadError(activeMeetingId)
      })
      .finally(release)
    return () => controller.abort()
  }, [activeMeetingId, scheduleVersion, user, applySchedule])

  // ─── Render ──────────────────────────────────────────────────────────────────

  // Auth gate — show loading spinner while session is being restored
  if (HAS_COGNITO && authLoading) {
    return (
      <div className="flex items-center justify-center h-screen bg-panel">
        <div className="flex items-center gap-2 text-muted text-sm">
          <svg
            className="w-4 h-4 animate-spin"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="M21 12a9 9 0 1 1-6.219-8.56" />
          </svg>
        </div>
      </div>
    )
  }

  // Show login screen if Cognito is configured and user is not authenticated
  if (HAS_COGNITO && !user) {
    return <AuthScreen onAuth={setUser} />
  }

  const finishLogout = async () => {
    if (iosRecordingChannel() && !(await nativeCommand('logout'))) return
    logout()
  }

  const changeSourceLanguage = (sourceLang: SourceLanguage) => updateSettings({ sourceLang })
  const changeTranslationTarget = (translationTarget: TranslationTarget) =>
    updateSettings({ translationTarget })

  const changeTab = (tab: WorkspaceTab) => {
    setInfoJump(null)
    setActiveTab(tab)
    if (tab === 'voice') setHasNewVoice(false)
    else {
      setRightPanel(tab)
      setSummaryOpen(true)
      if (tab === 'notes') setHasNewNotes(false)
      if (tab === 'page') setHasNewPage(false)
    }
  }

  const onNotionConnectionChange = () => {
    reloadSchedule()
    if (isRecording) retryRecordingSchedule(activeMeetingId)
  }

  const openMeetingInfo = (section: InfoJump['section']) => {
    changeTab('info')
    setInfoJump({ meetingId: activeMeetingId, section })
  }

  const toggleConversation = () => {
    setArchiveVoiceMeeting('')
    const showConversation = !conversationVisible
    updateSettings({ showConversation })
    if (showConversation) changeTab('voice')
    // 대화를 숨겨도 옆에서 보던 요약·페이지가 메모로 바뀌지 않게 한다
    else if (activeTab === 'voice') setActiveTab(rightPanel)
  }

  const openNote = (id: string) => {
    changeTab('notes')
    setMessageJump({ id, target: 'notes' })
  }
  const openUtterance = (id: string) => {
    changeTab('voice')
    setMessageJump({ id, target: 'voice' })
  }

  const closeUtility = () => {
    setSummaryOpen(false)
    setActiveTab('voice')
  }

  const sidebarProps = {
    meetings,
    activeMeetingId,
    onSelect: handleSelectMeeting,
    onClose: () => setSidebarOpen(false),
    onNewMeeting: handleNewMeeting,
    onDelete: handleDeleteMeeting,
    onUpdateTitle: handleUpdateTitle,
    onGenerateTitle: handleGenerateTitle,
    generatingTitleId,
    isCreating: isCreatingMeeting,
    isLoading: isLoadingMeetings,
    loadError: meetingListError,
  }

  const meetingDate =
    activeMeeting?.startedAt && !Number.isNaN(Date.parse(activeMeeting.startedAt))
      ? new Date(activeMeeting.startedAt).toLocaleDateString('ko-KR', {
          month: 'long',
          day: 'numeric',
          weekday: 'short',
        })
      : null
  const voiceCount = spokenMessages(activeMeeting?.messages ?? []).length
  const noteCount = (activeMeeting?.messages.length ?? 0) - voiceCount
  const visibleUtilityTab = getVisibleUtilityTab(desktopLayout, activeTab, rightPanel)
  const panelLabel = utilityTabs.find((tab) => tab.value === visibleUtilityTab)?.label
  // 메모 탭은 대화 목록을 그리므로 대화를, 요약·페이지 탭은 회의 정보만 기다린다.
  const utilityLoadState =
    visibleUtilityTab === 'notes' ? activeMeetingLoadState : activeMeetingInfoLoadState
  const saveMeetingSchedule = (id: string, value: MeetingSchedule) => {
    if (activeMeetingIdRef.current !== id) return
    scheduleRequest.current?.abort()
    setScheduleReadError('')
    applySchedule(id, value)
    setLookup({ id, status: 'ready' })
    if (
      activeMeeting?.summary &&
      voiceCount &&
      value.selected?.id !== meetingSchedule?.selected?.id
    )
      void handleSummarize()
    // 요약은 바로 다시 만들지만 회의록은 다시 만들면 공유 링크가 만료되므로 사용자가 고른다
    if (
      !isRecording &&
      value.selected &&
      value.selected.id !== meetingSchedule?.selected?.id &&
      (activeMeeting?.page || pageGen.status === 'generating')
    )
      setPageMissingSchedule(id)
  }
  const activeAudioPrep = audioPrep?.meetingId === activeMeetingId ? audioPrep : null
  const floatingAnchorRef =
    conversationVisible && (desktopLayout || activeTab === 'voice')
      ? voicePanelRef
      : utilityPanelRef
  const floatingAvoidRef =
    floatingAnchorRef === voicePanelRef
      ? activeMeetingId && settings.showReplyComposer
        ? replyComposerRef
        : undefined
      : activeMeetingLoadState
        ? undefined
        : activeTab === 'notes'
          ? notesComposerRef
          : visibleUtilityTab === 'summary' && activeMeeting?.summary && !summaryInProgress
            ? summaryFooterRef
            : activeTab === 'page' && activeMeeting?.page && pageGen.status === 'idle'
              ? pageFooterRef
              : undefined

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-canvas font-sans">
      <Header
        isRecording={isRecording}
        wsStatus={HAS_API ? wsStatus : undefined}
        recordingOffline={recordingOffline}
        onToggleSidebar={() => setSidebarOpen((value) => !value)}
        sidebarOpen={sidebarOpen}
        onToggleQuickTranslate={() => setQuickTranslateOpen((value) => !value)}
        quickTranslateOpen={quickTranslateOpen}
        onToggleSettings={() => setSettingsSection((section) => (section ? null : 'general'))}
        settingsOpen={settingsSection !== null}
        onLogout={
          HAS_COGNITO
            ? () => {
                if (nativeRecording) setLogoutConfirmOpen(true)
                else void finishLogout()
              }
            : undefined
        }
        sttProvider={settings.sttProvider}
        sttStreaming={selectedSttStreaming}
        sourceLang={settings.sourceLang}
        translationTarget={settings.translationTarget}
        detectedLang={detectedLang}
        onChangeSourceLang={changeSourceLanguage}
        onChangeTranslationTarget={changeTranslationTarget}
      />

      <div className="flex min-h-0 flex-1">
        <aside className="hidden shrink-0 lg:block" aria-label="회의 목록">
          <MeetingSidebar {...sidebarProps} headingId="desktop-meeting-list-title" />
        </aside>

        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="meeting-heading shrink-0">
            <div className="flex h-11 items-center gap-2 px-3 lg:h-12 lg:px-5">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <div className="flex min-w-0 flex-1 items-center gap-1">
                  {activeMeeting ? (
                    <>
                      {activeMeeting.group && (
                        <span
                          className="hidden max-w-[40%] shrink-0 truncate rounded-md bg-accent-500/10 px-1.5 py-0.5 text-xs font-medium text-accent-700 dark:text-accent-300 sm:block"
                          title={'그룹 · ' + activeMeeting.group}
                        >
                          {activeMeeting.group}
                        </span>
                      )}
                      <EditableTitle
                        key={activeMeeting.id}
                        title={activeMeeting.title}
                        label={meetingGroup(activeMeeting).rest}
                        onSave={(newTitle) => handleUpdateTitle(activeMeeting.id, newTitle)}
                        className="meeting-title min-w-0 text-sm font-semibold tracking-tight text-ink"
                      />
                    </>
                  ) : (
                    <h1 className="meeting-title truncate text-sm font-semibold text-ink">
                      새 회의
                    </h1>
                  )}
                </div>
                <div className="meeting-metadata flex shrink-0 items-center gap-2 whitespace-nowrap text-[0.6875rem] text-muted">
                  {activeMeeting ? (
                    <>
                      {meetingDate && (
                        <time dateTime={activeMeeting.startedAt} title={meetingDate}>
                          <span className="sm:hidden">
                            {new Date(activeMeeting.startedAt)
                              .toLocaleDateString('ko-KR', { month: 'numeric', day: 'numeric' })
                              .replace(/\s/g, '')
                              .replace(/\.$/, '')}
                          </span>
                          <span className="hidden sm:inline">{meetingDate}</span>
                        </time>
                      )}
                      <span
                        className="flex items-center gap-1"
                        aria-label={`대화 ${voiceCount}개`}
                        title={`대화 ${voiceCount}개`}
                      >
                        <Icon name="message" className="h-3 w-3" />
                        {voiceCount}
                      </span>
                    </>
                  ) : (
                    <span role="status">
                      {isLoadingMeetings || isCreatingMeeting
                        ? '회의 준비 중…'
                        : '새 회의를 만들어 시작하세요'}
                    </span>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={toggleConversation}
                aria-label={conversationVisible ? '대화 숨기기' : '대화 보이기'}
                title={conversationVisible ? '대화 숨기기' : '대화 보이기'}
                className="ui-icon-button"
              >
                <Icon name={conversationVisible ? 'eye' : 'eyeOff'} className="h-3.5 w-3.5" />
              </button>
              {(activeMeeting?.brief || isBriefRefreshing) && (
                <button
                  type="button"
                  onClick={() => setMobileBriefOpen(true)}
                  aria-label="회의 한 줄 요약 보기"
                  aria-haspopup="dialog"
                  aria-expanded={mobileBriefOpen}
                  title="회의 한 줄 요약"
                  className="ui-icon-button text-accent-700 dark:text-accent-300 lg:hidden"
                >
                  <Icon name="sparkles" />
                </button>
              )}
              <div className="hidden items-center gap-2 lg:flex">
                {!summaryOpen && (
                  <button
                    type="button"
                    className="ui-button ui-button-secondary"
                    onClick={() => setSummaryOpen(true)}
                    aria-label="회의 도구 펼치기"
                  >
                    <Icon name="panelRight" />
                    회의 도구
                  </button>
                )}
              </div>
            </div>
            {activeMeetingId && isRecording && (
              <RecordingScheduleStatus
                schedule={meetingSchedule}
                status={lookupStatus}
                offline={recordingOffline}
                demo={!HAS_API}
                onOpen={() => openMeetingInfo('schedule')}
              />
            )}
            {desktopLayout && (activeMeeting?.brief || isBriefRefreshing) && (
              <div
                role="status"
                aria-label="회의 한 줄 요약"
                aria-busy={isBriefRefreshing}
                className="flex items-start gap-2 px-4 pb-3 text-xs leading-5 text-muted sm:px-5"
              >
                <Icon
                  name="sparkles"
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent-600 dark:text-accent-400"
                />
                <p className="min-w-0 break-words">
                  {activeMeeting?.brief ?? '회의 내용을 한 줄로 정리하고 있어요…'}
                </p>
              </div>
            )}
          </div>

          <MobileTabBar
            activeTab={activeTab}
            showConversation={conversationVisible}
            onTabChange={changeTab}
            hasNewVoice={hasNewVoice}
            hasNewNotes={hasNewNotes}
            hasNewPage={hasNewPage}
          />

          <div className="flex min-h-0 flex-1 pb-[env(safe-area-inset-bottom)] lg:gap-3 lg:px-5 lg:pb-5">
            {conversationVisible && (
              <section
                ref={voicePanelRef}
                id="meeting-voice-panel"
                role="tabpanel"
                aria-label="대화"
                aria-busy={activeMeetingLoadState === 'loading'}
                className={`ui-surface min-h-0 min-w-0 flex-1 flex-col overflow-hidden max-lg:rounded-none max-lg:border-x-0 max-lg:border-b-0 ${activeTab === 'voice' ? 'flex' : 'hidden lg:flex'}`}
              >
                <div className="ui-panel-header">
                  <div className="flex items-center gap-2">
                    <Icon
                      name="waveform"
                      className="h-4 w-4 text-accent-600 dark:text-accent-400"
                    />
                    <h2 className="text-xs font-semibold text-ink">대화</h2>
                    {voiceCount > 0 && (
                      <span className="text-[0.6875rem] tabular-nums text-muted">{voiceCount}</span>
                    )}
                  </div>
                  <div className="flex items-center gap-1">
                    <ConversationCopyButton
                      key={activeMeetingId}
                      messages={activeMeeting?.messages ?? []}
                      meetingTitle={activeMeeting?.title}
                      disabled={!!activeMeetingLoadState}
                    />
                    <VoiceFontSizeControl
                      fontSize={settings.voiceFontSize}
                      onChange={(voiceFontSize) => updateSettings({ voiceFontSize })}
                    />
                  </div>
                </div>
                {activeMeetingLoadState ? (
                  <MeetingContentStatus
                    status={activeMeetingLoadState}
                    onRetry={() => loadMeetingMessages(activeMeetingId)}
                  />
                ) : (
                  <VoiceArea
                    key={activeMeetingId}
                    isVisible={desktopLayout || activeTab === 'voice'}
                    messages={activeMeeting?.messages ?? []}
                    isRecording={isRecording && !recordingOffline}
                    isProcessing={isTtsPending}
                    playingMessageId={playingMessageId}
                    isMessageLoading={isMessageLoading}
                    onPlayMessage={handlePlayMessage}
                    onStopMessage={handleStopAllAudio}
                    onTranslateMessage={handleTranslateMessage}
                    pendingTranscript={pendingTranscript}
                    onOpenNote={openNote}
                    jumpToId={messageJump?.target === 'voice' ? messageJump.id : null}
                    onJumpDone={clearMessageJump}
                    fontSize={settings.voiceFontSize}
                  />
                )}
                {activeMeetingId && settings.showReplyComposer && (
                  <div ref={replyComposerRef} className="max-h-[50%] shrink-0 overflow-auto">
                    <MeetingReplyComposer
                      key={activeMeetingId}
                      visible={desktopLayout || activeTab === 'voice'}
                      utterance={replyUtterance}
                      deviceTranslation={settings.deviceTranslation}
                      deviceModel={settings.replyModel}
                      onTranslate={translateReply}
                      connected={wsStatus === 'connected'}
                      onRequest={prepareReply}
                      streamHandlerRef={replyStreamRef}
                    />
                  </div>
                )}
              </section>
            )}

            {(summaryOpen || !conversationVisible) && (
              <aside
                ref={utilityPanelRef}
                aria-label="회의 도구"
                className={`relative min-h-0 min-w-0 w-full shrink-0 flex-col ${conversationVisible ? 'lg:w-[var(--utility-width)] lg:max-w-[70%]' : 'flex-1'} ${conversationVisible && activeTab === 'voice' ? 'hidden lg:flex' : 'flex'}`}
                data-summary-width={summaryWidth}
                style={{ '--utility-width': `${summaryWidth}px` } as CSSProperties}
              >
                {conversationVisible && (
                  <div
                    role="separator"
                    aria-label="회의 도구 너비 조절"
                    aria-orientation="vertical"
                    aria-valuemin={summaryMinWidth}
                    aria-valuemax={summaryMaxWidth}
                    aria-valuenow={summaryWidth}
                    tabIndex={0}
                    onPointerDown={handleSummaryResize}
                    onKeyDown={handleResizeKeyDown}
                    className="absolute -left-2 top-3 bottom-3 z-10 hidden w-1.5 cursor-col-resize touch-none rounded-full transition-colors hover:bg-accent-300 focus-visible:bg-accent-300 lg:block"
                  />
                )}
                <div className="ui-surface flex min-h-0 flex-1 flex-col overflow-hidden max-lg:rounded-none max-lg:border-x-0 max-lg:border-b-0">
                  <div className="hidden min-h-12 shrink-0 items-center gap-1 border-b border-subtle px-2 py-1.5 lg:flex">
                    <Tabs
                      label="회의 도구"
                      panelId="meeting-utility-panel"
                      value={rightPanel}
                      onChange={changeTab}
                      className="flex-1 bg-transparent [&_.ui-tab]:flex-auto [&_.ui-tab]:px-1.5"
                      items={utilityTabs.map(({ value, label }) => ({
                        value,
                        label,
                        badge:
                          (value === 'notes' && hasNewNotes) ||
                          (value === 'page' && (hasNewPage || pageGen.status === 'generating')),
                      }))}
                    />
                    {conversationVisible && (
                      <button
                        type="button"
                        onClick={closeUtility}
                        className="ui-icon-button h-8 w-8 min-h-8"
                        aria-label="회의 도구 접기"
                        title="회의 도구 접기"
                      >
                        <Icon name="panelRight" className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                  <div
                    id="meeting-utility-panel"
                    role="tabpanel"
                    aria-label={panelLabel}
                    aria-busy={utilityLoadState === 'loading'}
                    className="flex min-h-0 flex-1 flex-col"
                  >
                    {utilityLoadState ? (
                      <MeetingContentStatus
                        status={utilityLoadState}
                        loadingMessage={`${panelLabel} 불러오는 중…`}
                        onRetry={() => loadMeetingMessages(activeMeetingId)}
                      />
                    ) : visibleUtilityTab === 'notes' ? (
                      <>
                        <NotesArea
                          onRetryNote={(message) => void savePlainNote(activeMeetingId, message)}
                          onEditNote={handleEditNote}
                          onDeleteNote={handleDeleteNote}
                          onOpenUtterance={conversationVisible ? openUtterance : undefined}
                          jumpToId={messageJump?.target === 'notes' ? messageJump.id : null}
                          onJumpDone={clearMessageJump}
                          key={activeMeetingId}
                          isVisible={desktopLayout || activeTab === 'notes'}
                          messages={activeMeeting?.messages ?? []}
                          playingMessageId={playingMessageId}
                          isMessageLoading={isMessageLoading}
                          onPlayMessage={handlePlayMessage}
                          onStopMessage={handleStopAllAudio}
                          onTranslateMessage={handleTranslateMessage}
                        />
                        <NotesComposer
                          formRef={notesComposerRef}
                          translate={settings.translateNotes}
                          onTranslateChange={(translateNotes) => updateSettings({ translateNotes })}
                          receiveReplies={settings.receiveReplies}
                          onReceiveRepliesChange={(receiveReplies) =>
                            updateSettings({ receiveReplies })
                          }
                          error={noteError}
                          value={ttsInput}
                          onChange={handleNoteInput}
                          onSend={handleSend}
                          onStop={handleStopAllAudio}
                          isPending={isTtsPending}
                          disabled={HAS_API && !activeMeetingId}
                        />
                      </>
                    ) : visibleUtilityTab === 'summary' ? (
                      <SummaryPanel
                        key={activeMeetingId}
                        footerRef={summaryFooterRef}
                        onShowRelated={
                          activeMeetingId ? () => openMeetingInfo('related') : undefined
                        }
                        summary={activeMeeting?.summary}
                        hasMessages={voiceCount > 0}
                        summaryStyle={activeMeeting?.summaryStyle}
                        summaryGeneratedStyle={activeMeeting?.summaryGeneratedStyle}
                        summaryGeneratedLabel={activeMeeting?.summaryGeneratedLabel}
                        summaryCustom={activeMeeting?.summaryCustom}
                        templates={summaryTemplates.templates}
                        templatesLoaded={summaryTemplates.loaded}
                        onManageTemplates={
                          HAS_API ? () => setSettingsSection('templates') : undefined
                        }
                        onStyleChange={activeMeetingId ? handleSummaryStyleChange : undefined}
                        isSavingStyle={summaryStyleSaving[activeMeetingId]}
                        styleError={summaryStyleErrors[activeMeetingId]}
                        onSummarize={() => handleSummarize(true)}
                        isSummarizing={summaryInProgress}
                      />
                    ) : visibleUtilityTab === 'info' ? (
                      activeMeeting ? (
                        (desktopLayout || activeTab === 'info') && (
                          <MeetingInfoPanel
                            key={activeMeeting.id}
                            mobile={!desktopLayout}
                            owner={user?.getUsername() ?? 'local'}
                            meeting={activeMeeting}
                            meetings={meetings}
                            jump={infoJump}
                            onExport={setExportMode}
                            notionSave={
                              notionSave?.meetingId === activeMeeting.id ? notionSave : undefined
                            }
                            summarizing={summaryInProgress}
                            onGroup={(group) => handleUpdateGroup(activeMeeting.id, group)}
                            onTags={(tags) => handleUpdateTags(activeMeeting.id, tags)}
                          >
                            <MeetingSchedulePanel
                              key={isRecording ? 'live' : 'past'}
                              meetingId={activeMeeting.id}
                              messages={activeMeeting.messages}
                              messagesLoading={activeMeetingLoadState === 'loading'}
                              recording={isRecording}
                              generating={summaryInProgress}
                              schedule={meetingSchedule}
                              status={lookupStatus}
                              offline={recordingOffline}
                              demo={!HAS_API}
                              onSaved={saveMeetingSchedule}
                              pageUpdate={
                                pageMissingSchedule === activeMeeting.id
                                  ? {
                                      waiting: pageGen.status === 'generating',
                                      disabled: wsStatus !== 'connected',
                                      onGenerate: handleGeneratePage,
                                    }
                                  : undefined
                              }
                              onReload={reloadSchedule}
                              onSettings={() => setSettingsSection('notion')}
                              onRetry={() => {
                                if (scheduleReadError === activeMeeting.id) reloadSchedule()
                                setLookup({
                                  id: activeMeeting.id,
                                  status: retryRecordingSchedule(activeMeeting.id)
                                    ? 'searching'
                                    : 'error',
                                })
                              }}
                            />
                          </MeetingInfoPanel>
                        )
                      ) : (
                        <p className="p-4 text-sm text-muted">
                          회의를 선택하면 회의 정보를 볼 수 있어요.
                        </p>
                      )
                    ) : (
                      <MeetingPagePanel
                        key={activeMeetingId}
                        meetingId={activeMeetingId}
                        footerRef={pageFooterRef}
                        page={activeMeeting?.page}
                        gen={pageGen}
                        pageStyle={activeMeeting?.pageStyle}
                        defaultStyle={settings.defaultPageStyle}
                        onStyleChange={handlePageStyleChange}
                        isSavingStyle={pageStyleSaving[activeMeetingId]}
                        styleError={pageStyleErrors[activeMeetingId]}
                        hasMessages={voiceCount > 0}
                        wsConnected={wsStatus === 'connected'}
                        unpublishing={
                          unpublishState?.meetingId === activeMeetingId &&
                          unpublishState.status === 'pending'
                        }
                        unpublishError={
                          unpublishState?.meetingId === activeMeetingId &&
                          unpublishState.status === 'error'
                            ? unpublishState.error
                            : undefined
                        }
                        onGenerate={handleGeneratePage}
                        onShare={handleSharePage}
                        onUnpublish={handleUnpublishPage}
                      />
                    )}
                  </div>
                </div>
              </aside>
            )}
          </div>

          <input
            ref={importInputRef}
            type="file"
            accept={IMPORT_ACCEPT}
            multiple
            hidden
            aria-hidden="true"
            onChange={handleImportFileChosen}
          />
          <ControlPanel
            key={activeMeetingId}
            anchorElementRef={floatingAnchorRef}
            avoidElementRef={floatingAvoidRef}
            isRecording={isRecording}
            isRecordingPaused={!!activeMeetingId && !!pausedMeetings[activeMeetingId]}
            onToggleRecording={handleToggleRecording}
            recordingDisabled={
              (HAS_API && !activeMeetingId) ||
              nativeBusy ||
              (!nativeApp && recordingAction === 'wait')
            }
            recordingLabel={
              nativeApp
                ? nativeBusy
                  ? '처리 중…'
                  : nativePending
                    ? '녹음 전송 재시도'
                    : undefined
                : recordingAction === 'prepare'
                  ? '엔진 준비'
                  : recordingAction === 'wait'
                    ? !selectedSttStatus || selectedSttStatus.status === 'checking'
                      ? '엔진 상태 확인 중'
                      : '엔진 준비 중'
                    : undefined
            }
            audioLevel={audioLevel}
            audioSource={nativeApp ? 'mic' : settings.audioSource}
            onEndMeeting={HAS_API && activeMeetingId ? handleEndMeeting : undefined}
            isEndingMeeting={isEnding(activeMeetingEnd)}
            emailOnEnd={settings.emailOnEnd}
            endMeetingDisabled={
              nativeBusy ||
              wsStatus !== 'connected' ||
              !!activeMeetingLoadState ||
              summaryStyleSaving[activeMeetingId]
            }
            meetingActions={
              HAS_API && activeMeetingId ? (
                <MeetingActions
                  wsConnected={wsStatus === 'connected'}
                  audioPrep={activeAudioPrep}
                  onDownloadAudio={handleDownloadAudio}
                  onExport={() => setExportMode('all')}
                  onImportFile={() => importInputRef.current?.click()}
                  onClearMessages={
                    (activeMeeting?.messages.length ?? 0) > 0 ||
                    activeImports.some((i) => i.phase !== 'done' && i.phase !== 'error')
                      ? () => setClearConfirmOpen(true)
                      : undefined
                  }
                />
              ) : undefined
            }
            status={
              <>
                <FileImportStatus items={activeImports} onDismiss={fileImport.dismissImport} />
                {nativeApp && (nativeError || nativeState.message) && (
                  <div
                    role="status"
                    className="ui-surface pointer-events-auto max-w-[min(24rem,calc(100vw-4rem))] px-3 py-2 text-xs shadow-lg"
                  >
                    {nativeError || nativeState.message}
                  </div>
                )}
                {(recordingOffline || heldAudio.ms > 0 || heldAudio.error) && (
                  <HeldAudioStatus
                    held={heldAudio}
                    connected={wsStatus === 'connected'}
                    onRetry={wsStatus === 'error' ? connect : undefined}
                  />
                )}
                {captureInterruption && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="ui-surface pointer-events-auto max-w-[min(24rem,calc(100vw-4rem))] px-3 py-2 text-xs shadow-lg"
                  >
                    {captureInterruption === 'ended'
                      ? '마이크 연결이 종료되어 녹음이 중단됐습니다. 일시정지 후 녹음을 다시 시작해 주세요.'
                      : '녹음이 중단됐습니다. 화면으로 돌아와도 계속 표시되면 일시정지 후 다시 시작해 주세요.'}
                  </div>
                )}
                {recordingNotice && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="ui-surface pointer-events-auto max-w-[min(24rem,calc(100vw-4rem))] px-3 py-2 text-xs shadow-lg"
                  >
                    {recordingNotice}
                  </div>
                )}
                {sttFallback && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="ui-surface pointer-events-auto max-w-[min(24rem,calc(100vw-4rem))] px-3 py-2 text-xs shadow-lg"
                  >
                    {sttFallback.message}
                  </div>
                )}
                {isManagedStt(settings.sttProvider, selectedSttStatus) &&
                  (wsStatus !== 'connected' || selectedSttStatus?.status !== 'ready') && (
                    <div className="ui-surface pointer-events-auto max-w-[min(24rem,calc(100vw-4rem))] px-3 pb-3 pt-1 shadow-lg">
                      <SttStatusPanel
                        state={selectedSttStatus}
                        connected={wsStatus === 'connected'}
                        compact
                      />
                    </div>
                  )}
                {HAS_API && activeMeetingId && (
                  <MeetingStatus endState={activeMeetingEnd} audioPrep={activeAudioPrep} />
                )}
              </>
            }
          />
        </main>
      </div>

      {logoutConfirmOpen && (
        <ConfirmDialog
          title="녹음을 멈추고 로그아웃할까요?"
          description="지금까지의 녹음은 이 기기에 저장됩니다."
          confirmLabel="로그아웃"
          onClose={() => setLogoutConfirmOpen(false)}
          onConfirm={() => void finishLogout()}
        />
      )}

      {!desktopLayout && mobileBriefOpen && (
        <Dialog labelledBy="mobile-brief-title" onClose={() => setMobileBriefOpen(false)}>
          <div className="ui-panel-header">
            <h2 id="mobile-brief-title" className="text-sm font-semibold text-ink">
              회의 한 줄 요약
            </h2>
            <button
              type="button"
              onClick={() => setMobileBriefOpen(false)}
              aria-label="한 줄 요약 닫기"
              className="ui-icon-button"
            >
              <Icon name="close" />
            </button>
          </div>
          <p
            role="status"
            aria-label="회의 한 줄 요약"
            aria-busy={isBriefRefreshing}
            className="min-h-0 overflow-y-auto break-words p-4 text-sm leading-reading text-ink"
          >
            {activeMeeting?.brief ??
              (isBriefRefreshing
                ? '회의 내용을 한 줄로 정리하고 있어요…'
                : '아직 한 줄 요약이 없습니다')}
          </p>
        </Dialog>
      )}
      {sidebarOpen && (
        <Dialog
          labelledBy="meeting-list-title"
          onClose={() => setSidebarOpen(false)}
          className="ui-drawer"
        >
          <MeetingSidebar {...sidebarProps} />
        </Dialog>
      )}
      {exportMode && activeMeeting && (
        <ExportDialog
          key={activeMeeting.id}
          meeting={activeMeeting}
          mode={exportMode}
          onNotionConnectionChange={onNotionConnectionChange}
          onClose={() => {
            setExportMode(null)
            setNotionSave((current) => (current?.status === 'started' ? current : null))
            if (exportMode !== 'markdown') reloadSchedule()
          }}
        />
      )}
      {clearConfirmOpen && (
        <Dialog labelledBy="clear-messages-title" onClose={() => setClearConfirmOpen(false)}>
          <div className="p-4">
            <h2 id="clear-messages-title" className="text-sm font-semibold text-ink">
              대화를 모두 지울까요?
            </h2>
            <p className="mt-2 text-xs leading-relaxed text-muted">
              이 회의의 대화 {voiceCount}개{noteCount > 0 && `, 메모 ${noteCount}개`}와 요약이
              영구히 지워지고, 진행 중인 파일 가져오기도 멈춥니다. 회의 제목·녹음 파일·공유 페이지는
              남습니다.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setClearConfirmOpen(false)}
                className="ui-button"
              >
                취소
              </button>
              <button
                type="button"
                onClick={confirmClearMessages}
                className="ui-button bg-red-600 text-white hover:!bg-red-700 hover:!text-white"
              >
                지우기
              </button>
            </div>
          </div>
        </Dialog>
      )}
      {settingsSection && (
        <SettingsPanel
          settings={settings}
          onUpdate={updateSettings}
          sttStatus={selectedSttStatus}
          sttConnected={wsStatus === 'connected'}
          onSttSelect={handleSttSelect}
          onPrepareStt={() => prepareSelectedStt()}
          onClose={() => setSettingsSection(null)}
          onNotionChange={onNotionConnectionChange}
          initialSection={settingsSection}
          summaryTemplates={HAS_API ? summaryTemplates : undefined}
        />
      )}
      {quickTranslateOpen && (
        <QuickTranslatePopup
          key={user?.getUsername()}
          owner={user?.getUsername() ?? null}
          settings={settings}
          onClose={() => setQuickTranslateOpen(false)}
          sendTranslate={sendTranslate}
          wsConnected={wsStatus === 'connected'}
          stream={quickTranslateStream}
          onResetStream={() => setQuickTranslateStream(null)}
        />
      )}
    </div>
  )
}
