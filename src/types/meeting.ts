import type { MeetingTags } from '@/lib/meetingTags'
import type { PageStyle } from '@/lib/pageStyles'
import type { SummaryCustom, SummaryStyle } from '@/lib/summaryStyles'

export type SpeakerRole = `speaker${number}` | 'me'

export type NoteSource =
  | { kind: 'meeting'; messageId: string; at: string; text: string }
  | { kind: 'web'; url: string; title: string; publishedDate?: string }

export interface Message {
  id: string
  /** Stored utterances combined into this display bubble. */
  sourceIds?: string[]
  speaker: SpeakerRole
  original: string
  translation: string
  detectedLanguage?: 'ko' | 'en'
  targetLanguage?: 'ko' | 'en'
  translationEngine?: 'device'
  streamPhase?: 'stt' | 'translating' | 'done'
  /** Client-only completion ID; undefined means this bubble has no pending STT translation. */
  pendingSttMessageId?: string
  timestamp: string
  /** 여러 발언을 합친 말풍선의 첫 발언 시각 (timestamp 는 마지막 발언) */
  startedAt?: string
  qaResponse?: string
  qaStreamPhase?: 'streaming' | 'done' | 'error'
  /** 답변의 근거. 답변 글의 `[1](#cite-1)` 이 첫 번째 항목이다 */
  qaSources?: NoteSource[]
  /** 답변을 쓰는 중에 밖에서 찾고 있는 것 */
  qaSearch?: string
  /** 파일 가져오기로 등록된 발화 — 이웃 발화와 한 말풍선으로 합치지 않는다 */
  imported?: boolean
  noteOnly?: boolean
  /** 메모를 고친 시각 */
  editedAt?: string
  noteSaveState?: 'saving' | 'error'
}

export interface MeetingBrief {
  brief: string
  briefUpdatedAt: string
  briefMessageCount: number
  briefLastMessageId: string
}

export interface Meeting extends Partial<MeetingBrief> {
  id: string
  title: string
  group?: string // 사용자가 정한 그룹. 읽을 때는 meetingGroup 을 쓴다
  startedAt: string
  messages: Message[]
  messageCount?: number // 목록 API에서 messages 없이 반환되는 경우 사용
  hasAudio?: boolean // 녹음이 저장돼 있으면 발언이 없어도 정리 대상이 아니다
  summaryGeneration?: string
  summary?: string // raw markdown
  summaryStyle?: SummaryStyle // 다음 요약에 사용할 회의별 선택
  summaryGeneratedStyle?: SummaryStyle // 현재 요약을 실제로 생성한 방식
  summaryGeneratedLabel?: string // 내 양식으로 만들었을 때 그 양식 이름
  summaryCustom?: SummaryCustom // 이 회의가 고른 내 양식의 사본
  pageStyle?: PageStyle // 다음 페이지에 사용할 회의별 선택
  tags?: MeetingTags // 사용자가 고친 태그
  page?: MeetingPage // 발행된 미팅 페이지 (없으면 미생성)
}

export interface MeetingPage {
  pageId: string
  url: string // 먼저 열리는 페이지(간결판) — 미리보기·공유·새 탭
  fullUrl?: string // 전체 내용(시각 회의록) — 복사·내보내기. 간결판이 없는 페이지에는 없다
  generatedAt: string
  title?: string
  shareSummary?: string
  shared?: boolean // false 면 나만 볼 수 있다. 비공개가 생기기 전 회의록에는 없고 공개된 상태다
  style?: string // 이 페이지를 만든 스타일. 스타일 도입 전 페이지에는 없다
}
