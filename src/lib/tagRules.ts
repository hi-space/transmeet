import { splitTitle, groupKey } from './meetingTitle'
import type { ArchiveDocument, ArchiveTopic } from './archive'

/** 옛 이름(groupKey) → 지금 이름. to 가 비면 더 쓰지 않는 태그, 자기 자신이면 따로 두기로 한 태그다. */
export type TagRules = Record<string, TagRename>
export interface TagRename {
  from: string
  to: string
}

export const TAG_CHANGE_LIMIT = 400

/** 여러 번 바꿔도 한 번에 지금 이름을 찾도록, 앞선 규칙의 결과까지 함께 고친다. */
export function changeRules(rules: TagRules, changes: TagRename[]): TagRules {
  const next = { ...rules }
  for (const { from, to } of changes) {
    const old = groupKey(from)
    for (const [key, rule] of Object.entries(next))
      if (rule.to && groupKey(rule.to) === old) next[key] = { ...rule, to }
    next[old] = { from: next[old]?.from ?? from, to }
  }
  // 지금 쓰는 이름을 다른 이름으로 돌려보내지 않는다. 표기만 바꾼 규칙은 남긴다.
  for (const { to } of changes) {
    const rule = next[groupKey(to)]
    if (to && rule && groupKey(rule.to) !== groupKey(to)) delete next[groupKey(to)]
  }
  return next
}

export const currentTag = (rules: TagRules, label: string) => rules[groupKey(label)]?.to ?? label

/** 이 태그로 합쳐진 옛 이름. 이름이 비면 태그에서 뺀 것들. */
export const mergedInto = (rules: TagRules, name: string) =>
  Object.values(rules)
    .filter((rule) => rule.to === name && groupKey(rule.from) !== groupKey(name))
    .map((rule) => rule.from)

/** AI가 단 태그에만 적용한다. 사용자가 직접 정한 목록은 그대로 둔다. */
export function applyTagRules<T extends ArchiveDocument>(doc: T, rules: TagRules): T {
  if (doc.tags?.topics || !Object.keys(rules).length) return doc
  const { group } = splitTitle(doc.title)
  const topics = new Map<string, ArchiveTopic>()
  for (const topic of doc.topics) {
    const label =
      groupKey(topic.label) === groupKey(group) ? topic.label : currentTag(rules, topic.label)
    if (!label) continue
    const key = label === topic.label ? topic.key : label.normalize('NFKC').toLowerCase()
    const same = topics.get(key)
    topics.set(key, {
      ...topic,
      ...same,
      key,
      label,
      ...((same?.messageId ?? topic.messageId) && {
        messageId: same?.messageId ?? topic.messageId,
      }),
    })
  }
  return { ...doc, topics: Array.from(topics.values()) }
}

/** 보내온 변경을 정리한다. 모양이 틀리면 null. */
export function parseTagChanges(value: unknown): TagRename[] | null {
  if (!Array.isArray(value) || !value.length || value.length > TAG_CHANGE_LIMIT) return null
  const changes: TagRename[] = []
  for (const item of value) {
    const { from, to } = (item ?? {}) as Record<string, unknown>
    if (typeof from !== 'string' || typeof to !== 'string') return null
    if (!from.trim() || from.length > 64 || to.length > 40) return null
    changes.push({ from: from.trim(), to: to.trim() })
  }
  return changes
}
