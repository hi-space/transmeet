import { topicLabels, type ArchiveDocument } from './archive'
import { cleanTopic, type MeetingTags } from './meetingTags'
import { GROUP_MAX_LENGTH, groupKey, splitTitle, withGroup } from './meetingTitle'

export type TagType = 'group' | 'topic'

export interface TagUse {
  name: string
  count: number
}

export interface TagChange {
  type: TagType
  from: string
  /** 비어 있으면 태그를 지운다 */
  to: string
}

export interface MeetingUpdate {
  meetingId: string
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

/** 태그 하나를 바꾸거나 지울 때 고쳐야 하는 회의. 이미 바뀐 회의는 빠지므로 다시 실행해도 된다. */
export function planTagChange(docs: ArchiveDocument[], { type, from, to }: TagChange) {
  const updates: MeetingUpdate[] = []
  for (const doc of docs) {
    const update: MeetingUpdate = { meetingId: doc.meetingId }
    const { group } = splitTitle(doc.title)
    if (type === 'group' && group && sameTag(group, from) && group !== to)
      update.title = withGroup(doc.title, to, doc.createdAt)
    // 그룹 이름이 다른 회의의 주제로 달려 있으면 함께 바꿔야 옛 이름이 주제로 남지 않는다
    if (type === 'topic' || to) {
      const topics = topicLabels([doc])
      const next: string[] = []
      for (const topic of topics) {
        const name = sameTag(topic, from) ? to : topic
        if (name && !next.some((t) => sameTag(t, name))) next.push(name)
      }
      if (next.join('\n') !== topics.join('\n')) update.tags = { ...doc.tags, topics: next }
    }
    if (update.title !== undefined || update.tags) updates.push(update)
  }
  return updates
}
