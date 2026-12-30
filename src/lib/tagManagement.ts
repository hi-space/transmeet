import type { ArchiveDocument } from './archive'
import { cleanTopic, type MeetingTags } from './meetingTags'
import { GROUP_MAX_LENGTH, groupKey, meetingGroup, titleForGroup } from './meetingTitle'
import { changeRules, currentTag, type TagRename } from './tagRules'

export type TagType = 'group' | 'topic'

export interface TagUse {
  name: string
  count: number
}

export interface MeetingUpdate {
  meetingId: string
  group?: string
  /** 제목에 그룹이 붙어 있어 함께 고칠 때만 있다 */
  title?: string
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
      const title = titleForGroup(doc, update.group, doc.createdAt)
      if (title !== undefined) update.title = title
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
    if (update.group !== undefined || update.tags) updates.push(update)
  }
  return updates
}
