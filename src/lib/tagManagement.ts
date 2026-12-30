import type { ArchiveDocument } from './archive'
import { cleanTopic, type MeetingTags } from './meetingTags'
import { GROUP_MAX_LENGTH, groupKey, meetingGroup, splitTitle, withGroup } from './meetingTitle'
import { changeRules, currentTag, type TagRename } from './tagRules'

export type TagType = 'group' | 'topic'

export interface TagUse {
  name: string
  count: number
}

export interface MeetingUpdate {
  meetingId: string
  /** 그룹을 바꿀 때는 제목과 그룹을 함께 저장한다 */
  title?: string
  group?: string
  tags?: MeetingTags
}

export function cleanTagName(type: TagType, value: string) {
  if (type === 'topic') return cleanTopic(value)
  return value
    .replace(/[[\]\s]+/g, ' ')
    .trim()
    .slice(0, GROUP_MAX_LENGTH)
    .trim()
}

/** 띄어쓰기·대소문자만 다른 이름은 같은 태그로 본다. */
export const sameTag = (a: string, b: string) => groupKey(a) === groupKey(b)

/**
 * AI가 단 태그는 규칙(tagRules.ts) 하나로 바뀐다. 여기서는 규칙이 닿지 않는 것, 곧 회의의 그룹과
 * 사용자가 직접 정한 태그 목록만 고친다. 이미 바뀐 회의는 빠지므로 다시 실행해도 된다.
 */
export function planTagChange(docs: ArchiveDocument[], type: TagType, changes: TagRename[]) {
  const rules = changeRules({}, changes)
  const updates: MeetingUpdate[] = []
  for (const doc of docs) {
    const update: MeetingUpdate = { meetingId: doc.meetingId }
    const { group } = meetingGroup(doc)
    if (type === 'group' && group && currentTag(rules, group) !== group) {
      update.group = currentTag(rules, group)
      // 일정 제목에 적힌 다른 말머리는 건드리지 않는다
      update.title = sameTag(splitTitle(doc.title).group, group)
        ? withGroup(doc.title, update.group, doc.createdAt)
        : doc.title
    }
    if (doc.tags?.topics) {
      const next: string[] = []
      for (const topic of doc.tags.topics) {
        // 그룹을 지워도 같은 이름으로 직접 단 태그는 남긴다
        const name = currentTag(rules, topic) || (type === 'group' ? topic : '')
        if (name && !next.some((t) => sameTag(t, name))) next.push(name)
      }
      if (next.join('\n') !== doc.tags.topics.join('\n')) update.tags = { topics: next }
    }
    if (update.title !== undefined || update.tags) updates.push(update)
  }
  return updates
}
