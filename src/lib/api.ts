import type {
  NotionExportContent,
  NotionExportPreference,
  NotionKind,
  NotionPlace,
  NotionSavedKind,
} from '@/types/notion'
export type { NotionKind, NotionPlace } from '@/types/notion'
import type { Meeting, MeetingBrief, MeetingPage, Message, NoteSource } from '@/types/meeting'
import { getIdToken } from '@/lib/cognito'
import { spokenMessages } from '@/lib/notes'
import { normalizeSpeaker } from '@/lib/speakers'
import {
  normalizeSummaryStyle,
  parseSummaryCustom,
  type SummaryCustom,
  type SummaryStyle,
  type SummaryTemplate,
  type SummaryTemplateKind,
} from '@/lib/summaryStyles'
import { parseMeetingTags, type MeetingTags } from '@/lib/meetingTags'
import type { MeetingSchedule, PastScheduleResults } from '@/types/schedule'
import { isPageStyle, type PageStyle } from '@/lib/pageStyles'

// ─── Server-side types ──────────────────────────────────────────────────────

interface ApiMessage {
  id: string
  speaker: string
  originalText: string
  translatedText: string
  detectedLanguage?: 'ko' | 'en'
  targetLanguage?: 'ko' | 'en'
  translationEngine?: 'device'
  timestamp: string
  importId?: string
  noteOnly?: boolean
  editedAt?: string
  qaResponse?: string
  qaSources?: NoteSource[]
}

export interface ApiMeeting extends Partial<MeetingBrief> {
  meetingId: string
  title: string
  group?: string
  status?: string
  createdAt: string
  updatedAt?: string
  messages?: ApiMessage[]
  messageCount?: number
  /** 녹음이 저장된 미팅 — 발언이 0개여도 빈 미팅으로 정리하지 않는다 */
  hasAudio?: boolean
  summary?: string
  summaryGeneration?: string
  summaryStyle?: SummaryStyle
  summaryGeneratedStyle?: SummaryStyle
  summaryGeneratedLabel?: string
  summaryCustom?: unknown
  summarizedAt?: string
  pageStyle?: PageStyle
  page?: MeetingPage
  tags?: MeetingTags
}

export interface SummaryTemplateInput {
  name: string
  kind: SummaryTemplateKind
  body: string
}

/** 미팅 종료 메일 수신 주소(로그인 계정)의 SES 인증 상태 */
export interface EmailStatus {
  email: string
  status: 'verified' | 'pending' | 'none'
  /** 메일 서비스가 시험 환경(SES 샌드박스)이라 인증한 주소로만 보낼 수 있다 */
  sandbox?: boolean
  dailyLimit?: number
}

export interface TtsResponse {
  audioData: string // base64 MP3
  translatedText: string
  format: string
}

// ─── Mapping helpers ────────────────────────────────────────────────────────

export function parseSummary(raw: string): string {
  return raw.trim()
}

// 녹음 시와 동일한 10초 기준으로 연속 동일 화자 메시지 병합
const MERGE_TIMEOUT_MS = 10000

function mergeLoadedMessages(messages: Message[]): Message[] {
  return messages.reduce<Message[]>((acc, msg) => {
    const last = acc[acc.length - 1]
    if (!last) return [msg]
    const silenceMs = new Date(msg.timestamp).getTime() - new Date(last.timestamp).getTime()
    if (
      !msg.imported &&
      !last.imported &&
      !(msg.translationEngine === 'device' && !msg.translation) &&
      !(last.translationEngine === 'device' && !last.translation) &&
      msg.speaker !== 'me' &&
      last.speaker === msg.speaker &&
      last.detectedLanguage === msg.detectedLanguage &&
      last.targetLanguage === msg.targetLanguage &&
      silenceMs < MERGE_TIMEOUT_MS
    ) {
      acc[acc.length - 1] = {
        ...last,
        sourceIds: [...(last.sourceIds ?? [last.id]), msg.id],
        original: [last.original, msg.original].filter(Boolean).join(' '),
        translation: [last.translation, msg.translation].filter(Boolean).join(' '),
        startedAt: last.startedAt ?? last.timestamp,
        timestamp: msg.timestamp,
      }
      return acc
    }
    return [...acc, msg]
  }, [])
}

export function toMeeting(m: ApiMeeting): Meeting {
  const rawMessages = (m.messages ?? []).map((msg): Message => ({
    id: msg.id,
    speaker: normalizeSpeaker(msg.speaker),
    original: msg.originalText,
    translation: msg.translatedText,
    detectedLanguage: msg.detectedLanguage,
    targetLanguage: msg.targetLanguage,
    ...(msg.translationEngine && { translationEngine: msg.translationEngine }),
    timestamp: msg.timestamp,
    ...(msg.importId && { imported: true }),
    noteOnly: msg.noteOnly === true,
    ...(msg.editedAt && { editedAt: msg.editedAt }),
    ...(msg.qaResponse && {
      qaResponse: msg.qaResponse,
      qaSources: msg.qaSources ?? [],
      qaStreamPhase: 'done' as const,
    }),
  }))
  // Concurrent translations can finish (and be saved) out of conversation order.
  rawMessages.sort((a, b) => {
    const aTime = Date.parse(a.timestamp)
    const bTime = Date.parse(b.timestamp)
    if (!Number.isFinite(aTime)) return Number.isFinite(bTime) ? 1 : 0
    if (!Number.isFinite(bTime)) return -1
    return aTime - bTime
  })
  const messages = mergeLoadedMessages(rawMessages)
  const briefIndex = rawMessages.findIndex((message) => message.id === m.briefLastMessageId)
  // Saved utterances may merge into fewer display bubbles when a meeting is reopened.
  // Tied timestamps or late saves must not advance the checkpoint beyond its original count.
  // Notes are not part of the brief, so only spoken bubbles count.
  const spokenCount = spokenMessages(messages).length
  const briefMessageCount =
    briefIndex >= 0
      ? Math.min(
          m.briefMessageCount ?? spokenCount,
          spokenMessages(mergeLoadedMessages(rawMessages.slice(0, briefIndex + 1))).length
        )
      : Math.min(m.briefMessageCount ?? 0, spokenCount)
  return {
    id: m.meetingId,
    title: m.title,
    group: m.group,
    startedAt: m.createdAt,
    messages,
    messageCount: m.messageCount,
    hasAudio: m.hasAudio,
    summaryGeneration: m.summaryGeneration,
    summary: m.summary ? parseSummary(m.summary) : undefined,
    summaryStyle: normalizeSummaryStyle(m.summaryStyle),
    summaryGeneratedStyle: m.summary ? normalizeSummaryStyle(m.summaryGeneratedStyle) : undefined,
    summaryGeneratedLabel:
      m.summary && m.summaryGeneratedStyle === 'custom' ? m.summaryGeneratedLabel : undefined,
    summaryCustom: parseSummaryCustom(m.summaryCustom) ?? undefined,
    brief: m.brief,
    briefUpdatedAt: m.briefUpdatedAt,
    briefMessageCount,
    briefLastMessageId: m.briefLastMessageId,
    pageStyle: [m.pageStyle, m.page?.style].find(isPageStyle), // 없으면 설정의 기본 스타일을 따른다
    page: m.page,
    tags: parseMeetingTags(m.tags) ?? undefined,
  }
}

// ─── Notion ─────────────────────────────────────────────────────────────────

export interface NotionConnection {
  connected: boolean
  exportContent?: NotionExportContent
  exportKind?: NotionKind
  /** 요약이 만들어지면 자동으로 저장할지 */
  autoExport?: boolean
  /** Notion 팝업으로 연결할 수 있는지 */
  oauth?: boolean
  last4?: string
  workspace?: string
  /** 있으면 일정 페이지 대신 이 테이블에 회의마다 한 행씩 쌓는다 */
  table?: { id: string; title: string; url: string }
}

export interface NotionDestination {
  url: string
  title: string
  place: 'page' | 'inside' | 'after'
}

export interface NotionRecord {
  destination?: NotionDestination
  saved?: { id: string; url: string; kind: NotionSavedKind; tableId?: string; savedAt: string }
  job?: {
    id: string
    auto?: boolean
    status: 'running' | 'done' | 'failed'
    startedAt: string
    done: number
    total: number
    message?: string
  }
}

export interface NotionSaveInput {
  targetUrl?: string
  scheduleEntryId?: string
  /** 설정에서 정한 테이블. 그사이 바뀌었으면 서버가 거절한다 */
  tableId?: string
  label: string
  markdown: string
  transcript?: string
  /** 고른 내용. 요약만 저장한 것은 다음 자동 저장이 새 요약으로 바꾼다 */
  content?: NotionExportContent
  kind: NotionKind
  replace?: boolean
}

// ─── Fetch helper ───────────────────────────────────────────────────────────

async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const base = process.env.NEXT_PUBLIC_API_ENDPOINT
  if (!base) throw new Error('NEXT_PUBLIC_API_ENDPOINT is not configured')

  const token = await getIdToken()
  const res = await fetch(`${base}${path}`, {
    ...options,
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      ...(token && { Authorization: token }),
      ...options?.headers,
    },
  })

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`API ${res.status}: ${text}`)
  }

  if (res.status === 204) return undefined as T
  return res.json() as Promise<T>
}

/** 서버가 사용자에게 보여 주려고 적은 오류 문장. 없으면 fallback. */
export function apiErrorMessage(cause: unknown, fallback: string): string {
  const body = cause instanceof Error && /^API (?:4\d\d|503): ([\s\S]*)$/.exec(cause.message)?.[1]
  if (!body) return fallback
  try {
    const { error } = JSON.parse(body) as { error?: unknown }
    // 게이트웨이가 만든 영어 오류는 그대로 보여 주지 않는다
    return typeof error === 'string' && /[가-힣]/.test(error) ? error : fallback
  } catch {
    return fallback
  }
}

// ─── API client ─────────────────────────────────────────────────────────────

let tagQueue: Promise<unknown> = Promise.resolve()

// A dialog can close while its preference is being written. The next dialog reads after that write.
let pendingExportPreference: Promise<void> = Promise.resolve()

export const api = {
  archive: (params: URLSearchParams, signal?: AbortSignal) =>
    apiFetch<import('./archive').ArchivePage>(`/archive?${params}`, { signal, cache: 'no-store' }),
  /** 지난 회의에서 답을 찾는다. meetingIds 를 주면 그 회의 안에서만 찾는다 */
  archiveAsk: (q: string, meetingIds?: string[], signal?: AbortSignal) =>
    apiFetch<import('./archive').ArchiveAnswer>('/archive/ask', {
      method: 'POST',
      body: JSON.stringify({ q, meetingIds }),
      signal,
    }),
  /** 그룹 없는 회의(한 번에 6건)가 이미 있는 그룹에 속하는지 묻는다. 모르면 null */
  archiveGroups: (meetingIds: string[], signal?: AbortSignal) =>
    apiFetch<{ suggestions: Record<string, import('./archive').GroupSuggestion | null> }>(
      '/archive/groups',
      { method: 'POST', body: JSON.stringify({ meetingIds }), signal }
    ).then((r) => r.suggestions),
  archiveLibrary: {
    stamps: () =>
      apiFetch<{ stamps: Record<string, string> }>('/archive?stamps=1', { cache: 'no-store' }),
    documents: (ids: string[]) =>
      apiFetch<{ entries: import('./archiveLibrary').ArchiveEntries }>(
        `/archive?${new URLSearchParams({ ids: ids.join(',') })}`,
        { cache: 'no-store' }
      ),
  },
  archiveTags: {
    rules: () =>
      apiFetch<{ rules: import('./tagRules').TagRules }>('/archive/tags', { cache: 'no-store' }),
    /** 태그 이름 규칙: 지금 있는 회의와 앞으로 AI가 달 태그에 모두 적용된다. to 가 비면 뺀다 */
    change: (changes: { from: string; to: string }[]) =>
      apiFetch<{ saved: number }>('/archive/tags', {
        method: 'PUT',
        body: JSON.stringify({ changes }),
        signal: AbortSignal.timeout(15_000),
      }),
    suggest: (request: {
      meetings: number
      tags: { name: string; count: number }[]
      groups: string[]
    }) =>
      apiFetch<{ merge: { to: string; from: string[] }[]; drop: string[] }>('/archive/tags', {
        method: 'POST',
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(29_000),
      }),
  },
  meetings: {
    list: () => apiFetch<ApiMeeting[]>('/meetings'),
    get: (id: string) => apiFetch<ApiMeeting>(`/meetings/${id}`),
    /** 대화 없이 회의 정보·요약·페이지만 — 대화는 messages() 로 동시에 받는다 */
    getInfo: (id: string) => apiFetch<ApiMeeting>(`/meetings/${id}?messages=0`),
    messages: (id: string) =>
      apiFetch<{ messages: ApiMessage[] }>(`/meetings/${id}/messages`).then((r) => r.messages),
    saveNote: (id: string, note: { id: string; text: string; timestamp: string }) =>
      apiFetch<ApiMessage>(`/meetings/${id}/messages`, {
        method: 'POST',
        body: JSON.stringify(note),
        signal: AbortSignal.timeout(15_000),
      }),
    updateNote: (meetingId: string, id: string, text: string) =>
      apiFetch<{ id: string; editedAt: string }>(
        `/meetings/${meetingId}/messages/${encodeURIComponent(id)}`,
        { method: 'PUT', body: JSON.stringify({ text }), signal: AbortSignal.timeout(15_000) }
      ),
    deleteNote: (meetingId: string, id: string) =>
      apiFetch<void>(`/meetings/${meetingId}/messages/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        signal: AbortSignal.timeout(15_000),
      }),
    create: (title?: string) =>
      apiFetch<ApiMeeting>('/meetings', {
        method: 'POST',
        body: JSON.stringify({ title }),
      }),
    delete: (id: string) => apiFetch<void>(`/meetings/${id}`, { method: 'DELETE' }),
    summarize: (id: string, summaryStyle?: SummaryStyle) =>
      apiFetch<{
        summary: string
        summaryGeneration?: string
        meetingId: string
        title?: string
        summaryGeneratedStyle?: SummaryStyle
        summaryGeneratedLabel?: string
      }>(`/meetings/${id}/summarize`, {
        method: 'POST',
        body: JSON.stringify({
          summaryStyle,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
      }),
    // 내 양식(custom)은 templateId 만 보낸다 — 사본은 서버가 양식 테이블에서 읽어 만든다
    updateSummaryStyle: (id: string, summaryStyle: SummaryStyle, templateId?: string) =>
      apiFetch<{ meetingId: string; summaryStyle: SummaryStyle; summaryCustom?: SummaryCustom }>(
        `/meetings/${id}/summary-style`,
        {
          method: 'PUT',
          body: JSON.stringify({ summaryStyle, ...(templateId ? { templateId } : {}) }),
          signal: AbortSignal.timeout(15_000),
        }
      ),
    /** 회의록 본문. 비공개 회의록은 로그인한 소유자만 이 길로 읽는다. */
    pageHtml: async (
      id: string,
      page: MeetingPage,
      version: 'brief' | 'full',
      signal?: AbortSignal
    ) =>
      (
        await apiFetch<{ html: string }>(
          `/meetings/${id}/page?${new URLSearchParams({ pageId: page.pageId, version })}`,
          { signal }
        )
      ).html,
    sharePage: (id: string, pageId: string, shared: boolean) =>
      apiFetch<{ page: MeetingPage }>(`/meetings/${id}/page`, {
        method: 'PUT',
        body: JSON.stringify({ pageId, shared }),
        signal: AbortSignal.timeout(20_000),
      }),
    updatePageStyle: (id: string, pageStyle: PageStyle) =>
      apiFetch<{ meetingId: string; pageStyle: PageStyle }>(`/meetings/${id}/page-style`, {
        method: 'PUT',
        body: JSON.stringify({ pageStyle }),
        signal: AbortSignal.timeout(15_000),
      }),
    brief: (id: string, messages: Pick<Message, 'id' | 'original'>[]) =>
      apiFetch<MeetingBrief & { meetingId: string }>(`/meetings/${id}/summarize`, {
        method: 'POST',
        body: JSON.stringify({ mode: 'brief', messages }),
        signal: AbortSignal.timeout(30_000),
      }),
    generateTitle: (id: string) =>
      apiFetch<{ title: string; meetingId: string }>(`/meetings/${id}/title`, {
        method: 'POST',
      }),
    // 전체 태그를 통째로 저장하므로, 잇달아 고친 순서대로 보낸다
    updateTags: (id: string, tags: MeetingTags) => {
      const request = tagQueue.then(() =>
        apiFetch<{ meetingId: string; tags: MeetingTags }>(`/meetings/${id}/tags`, {
          method: 'PUT',
          body: JSON.stringify({ tags }),
          signal: AbortSignal.timeout(15_000),
        })
      )
      tagQueue = request.catch(() => {})
      return request
    },
    updateTitle: (id: string, title: string) =>
      apiFetch<{ title: string; meetingId: string }>(`/meetings/${id}/title`, {
        method: 'PUT',
        body: JSON.stringify({ title }),
      }),
    /** 빈 문자열은 그룹 없음. 제목은 함께 고칠 때만 보낸다(titleForGroup) */
    updateGroup: (id: string, group: string, title?: string) =>
      apiFetch<{ meetingId: string; group: string; title?: string }>(`/meetings/${id}/title`, {
        method: 'PUT',
        body: JSON.stringify({ group, title }),
      }),
  },
  summaryTemplates: {
    list: () =>
      apiFetch<{ templates: SummaryTemplate[] }>('/me/summary-templates').then((r) => r.templates),
    create: (input: SummaryTemplateInput) =>
      apiFetch<SummaryTemplate>('/me/summary-templates', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    update: (templateId: string, input: SummaryTemplateInput) =>
      apiFetch<SummaryTemplate>(`/me/summary-templates/${templateId}`, {
        method: 'PUT',
        body: JSON.stringify(input),
      }),
    remove: (templateId: string) =>
      apiFetch<void>(`/me/summary-templates/${templateId}`, { method: 'DELETE' }),
  },
  email: {
    status: () => apiFetch<EmailStatus>('/me/email'),
    // 인증 메일 (재)발송 — 받은 메일의 링크를 눌러야 verified 가 된다
    verify: () => apiFetch<EmailStatus>('/me/email/verify', { method: 'POST' }),
  },
  notion: {
    status: async (withExportPreference = false) => {
      if (withExportPreference) await pendingExportPreference
      return apiFetch<NotionConnection>(
        withExportPreference ? '/me/notion?exportPreference=1' : '/me/notion',
        {
          cache: 'no-store',
          signal: AbortSignal.timeout(15_000),
        }
      )
    },
    setExportPreference: (preference: NotionExportPreference) => {
      const write = pendingExportPreference.then(() =>
        apiFetch<void>('/me/notion', {
          method: 'PUT',
          body: JSON.stringify(preference),
          signal: AbortSignal.timeout(15_000),
        })
      )
      pendingExportPreference = write.catch(() => {})
      return write
    },
    // 토큰은 서버에서 Notion에 확인한 뒤 저장한다
    update: (input: { token: string }) =>
      apiFetch<NotionConnection>('/me/notion', {
        method: 'PUT',
        body: JSON.stringify({
          ...input,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
        signal: AbortSignal.timeout(30_000),
      }),
    /** 테이블 ID 나 링크. null 이면 다시 일정 페이지에 저장한다 */
    setTable: (table: string | null) =>
      apiFetch<NotionConnection>('/me/notion', {
        method: 'PUT',
        body: JSON.stringify({ table }),
        signal: AbortSignal.timeout(28_000),
      }),
    tables: (query: string, cursor: string | undefined, signal: AbortSignal) => {
      const params = new URLSearchParams({ tables: '1' })
      if (query.trim()) params.set('q', query.trim())
      if (cursor) params.set('cursor', cursor)
      return apiFetch<{ items: NotionPlace[]; nextCursor?: string }>(`/me/notion/pages?${params}`, {
        signal,
      })
    },
    places: (
      query: string,
      parent: NotionPlace | undefined,
      cursor: string | undefined,
      signal: AbortSignal
    ) => {
      const params = new URLSearchParams({ tree: '1' })
      if (parent) {
        params.set('inside', parent.id)
        params.set('kind', parent.kind ?? 'page')
        if (parent.pageId) params.set('pageId', parent.pageId)
      } else if (query.trim()) params.set('q', query.trim())
      if (cursor) params.set('cursor', cursor)
      return apiFetch<{ items: NotionPlace[]; nextCursor?: string }>(`/me/notion/pages?${params}`, {
        signal,
      })
    },
    startOAuth: () =>
      apiFetch<{ url: string; state: string }>('/me/notion/oauth', {
        method: 'POST',
        body: JSON.stringify({ origin: window.location.origin }),
      }),
    finishOAuth: (input: { code: string; state: string }) =>
      apiFetch<NotionConnection>('/me/notion/oauth', {
        method: 'PUT',
        body: JSON.stringify({
          ...input,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
      }),
    disconnect: () => apiFetch<void>('/me/notion', { method: 'DELETE' }),
    exportSchedule: (meetingId: string, scheduleExcerpt: string, signal: AbortSignal) =>
      apiFetch<MeetingSchedule>(`/meetings/${meetingId}/notion/schedule`, {
        method: 'POST',
        signal,
        body: JSON.stringify({
          scheduleExcerpt,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
      }),
    schedule: (meetingId: string, signal?: AbortSignal) =>
      apiFetch<MeetingSchedule>(`/meetings/${meetingId}/notion/schedule`, {
        signal,
        cache: 'no-store',
      }),
    findPastSchedule: (meetingId: string, firstSpeechAt: string | undefined, signal: AbortSignal) =>
      apiFetch<PastScheduleResults>(`/meetings/${meetingId}/notion/schedule`, {
        method: 'POST',
        signal,
        body: JSON.stringify({
          findPast: true,
          previewOnly: true,
          firstSpeechAt,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
      }),
    chooseSchedule: (
      meetingId: string,
      input: ({ id: string | null } | { url: string; entryId?: string }) & { revision?: string }
    ) =>
      apiFetch<MeetingSchedule>(`/meetings/${meetingId}/notion/schedule`, {
        method: 'PUT',
        body: JSON.stringify({
          ...input,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
        signal: AbortSignal.timeout(28_000),
      }),
    record: (meetingId: string) =>
      apiFetch<NotionRecord>(`/meetings/${meetingId}/notion`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      }),
    setDestination: (meetingId: string, targetUrl: string | null) =>
      apiFetch<Pick<NotionRecord, 'destination'>>(`/meetings/${meetingId}/notion`, {
        method: 'PUT',
        body: JSON.stringify({ targetUrl }),
        signal: AbortSignal.timeout(28_000),
      }),
    save: (meetingId: string, input: NotionSaveInput) =>
      apiFetch<NotionRecord>(`/meetings/${meetingId}/notion`, {
        method: 'POST',
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(30_000),
      }),
  },
  tts: {
    synthesize: (
      text: string,
      engine?: string,
      voiceId?: string,
      translateFirst = true,
      modelId?: string,
      // 번역 방향 (미지정 시 서버 기본값 ko → en)
      langs?: { sourceLang: 'ko' | 'en'; targetLang: 'ko' | 'en' }
    ) =>
      apiFetch<TtsResponse>('/tts', {
        method: 'POST',
        body: JSON.stringify({ text, translateFirst, engine, voiceId, modelId, ...langs }),
      }),
  },
}
