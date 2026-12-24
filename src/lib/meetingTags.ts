// 회의 태그: 그룹(고객·팀·프로젝트 등)은 제목 앞 `[그룹]`(meetingTitle.ts), 구분과 주제는 여기서 다룬다.
// 구분과 주제는 AI가 먼저 달고, 사용자가 고친 값이 항상 우선한다.

export const MEETING_KINDS = { customer: '고객', internal: '내부', event: '행사' } as const
export type MeetingKind = keyof typeof MEETING_KINDS

export const TAG_TOPIC_LIMIT = 8
export const TAG_TOPIC_MAX_LENGTH = 40

/** 사용자가 고친 태그. 없는 항목은 AI가 정한 값을 쓴다. */
export interface MeetingTags {
  kind?: MeetingKind
  topics?: string[]
}

export interface MeetingDigest {
  topics: { name: string; point: string }[]
  decisions: string[]
}

export const isMeetingKind = (value: unknown): value is MeetingKind =>
  typeof value === 'string' && Object.hasOwn(MEETING_KINDS, value)

export const cleanTopic = (value: string) =>
  value
    .replace(/[[\]#\s]+/g, ' ')
    .trim()
    .slice(0, TAG_TOPIC_MAX_LENGTH)
    .trim()

/** 저장할 수 있는 태그로 정리한다. 모양이 틀리면 null. */
export function parseMeetingTags(value: unknown): MeetingTags | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { kind, topics } = value as Record<string, unknown>
  if (kind !== undefined && !isMeetingKind(kind)) return null
  if (topics === undefined) return kind ? { kind } : {}
  if (!Array.isArray(topics) || topics.length > TAG_TOPIC_LIMIT) return null
  if (topics.some((t) => typeof t !== 'string')) return null
  const seen = new Map<string, string>()
  for (const topic of (topics as string[]).map(cleanTopic))
    if (topic && !seen.has(topic.toLowerCase())) seen.set(topic.toLowerCase(), topic)
  return { ...(kind && { kind }), topics: Array.from(seen.values()) }
}

/** 제목에 적힌 구분은 AI 판단보다 확실하다. */
export const kindFromTitle = (title: string): MeetingKind | undefined =>
  /\binternal\b|\b1\s*(?::|on)\s*1\b|내부\s*(?:회의|미팅|싱크|공유)/i.test(title)
    ? 'internal'
    : undefined
