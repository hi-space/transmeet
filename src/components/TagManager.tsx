'use client'

import { useCallback, useEffect, useState } from 'react'
import GroupSuggestions from '@/components/archive/GroupSuggestions'
import Icon from '@/components/ui/Icon'
import { api, apiErrorMessage } from '@/lib/api'
import type { ArchiveDocument } from '@/lib/archive'
import { isKindTag } from '@/lib/meetingTags'
import { mergedInto, type TagRename, type TagRules } from '@/lib/tagRules'
import {
  cleanTagName,
  planTagChange,
  sameTag,
  type TagType,
  type TagUse,
} from '@/lib/tagManagement'

const SECTIONS: { type: TagType; label: string }[] = [
  { type: 'group', label: '그룹' },
  { type: 'topic', label: '태그' },
]

/** 쓰고 있는 태그의 이름을 바꾸거나 지운다. 그 태그가 달린 모든 회의에 적용한다. */
export default function TagManager({
  docs,
  groups,
  topics,
  resync,
}: {
  docs: ArchiveDocument[]
  groups: TagUse[]
  topics: TagUse[]
  resync: () => Promise<void>
}) {
  const [filter, setFilter] = useState('')
  const [open, setOpen] = useState<{ type: TagType; name: string; action: 'edit' | 'delete' }>()
  const [value, setValue] = useState('')
  const [progress, setProgress] = useState('')
  const [error, setError] = useState('')
  const [done, setDone] = useState('')
  const uses = { group: groups, topic: topics }

  const [rules, setRules] = useState<TagRules>({})
  // 없어도 이름을 바꾸고 지울 수 있다. 합친 기록만 보이지 않는다
  const loadRules = useCallback(
    () =>
      api.archiveTags.rules().then(
        (r) => setRules(r.rules),
        () => {}
      ),
    []
  )
  useEffect(() => void loadRules(), [loadRules])
  const separate = (name: string) =>
    void run('topic', [{ from: name, to: name }], `‘${name}’을(를) 따로 씁니다.`)
  const removed = mergedInto(rules, '')
  const [plan, setPlan] = useState<{ to: string; from: string[]; on: boolean }[]>()

  async function run(type: TagType, changes: TagRename[], message: string) {
    const updates = planTagChange(docs, type, changes)
    setError('')
    setDone('')
    setProgress('태그를 바꾸는 중…')
    let saved = 0
    try {
      // 지운 그룹 이름을 AI가 태그로 다는 것까지 막지는 않는다
      const rules = type === 'group' ? changes.filter((c) => c.to) : changes
      if (rules.length) await api.archiveTags.change(rules)
      for (const { meetingId, title, group, tags } of updates) {
        setProgress(`회의 ${updates.length}건 중 ${saved + 1}건째 바꾸는 중…`)
        if (group !== undefined) await api.meetings.updateGroup(meetingId, group, title)
        if (tags) await api.meetings.updateTags(meetingId, tags)
        saved++
      }
      setOpen(undefined)
      setPlan(undefined)
      setDone(message)
    } catch (e) {
      setError(
        `끝까지 바꾸지 못했습니다. 다시 누르면 나머지를 이어서 바꿉니다. ${apiErrorMessage(e, '')}`
      )
    } finally {
      await Promise.all([resync(), loadRules()])
      setProgress('')
    }
  }

  async function suggest() {
    setError('')
    setDone('')
    setOpen(undefined)
    setProgress('비슷한 태그를 찾는 중… 20초쯤 걸릴 수 있습니다.')
    try {
      const tags = topics.filter((t) => !isKindTag(t.name)).slice(0, 400)
      const { merge, drop } = await api.archiveTags.suggest({
        meetings: docs.length,
        tags,
        groups: groups.map((g) => g.name),
      })
      const next = [...merge, ...(drop.length ? [{ to: '', from: drop }] : [])]
      if (next.length) setPlan(next.map((item) => ({ ...item, on: true })))
      else setDone('더 묶을 태그가 없습니다.')
    } catch (e) {
      setError(apiErrorMessage(e, '정리안을 만들지 못했습니다. 다시 시도해 주세요.'))
    } finally {
      setProgress('')
    }
  }

  const chosen = plan?.filter((item) => item.on) ?? []
  if (plan)
    return (
      <div className="pt-4">
        <p className="text-sm text-ink">
          이렇게 묶을까요? 원하지 않는 줄은 체크를 끄세요. 바꾼 이름은 앞으로 AI가 다는 태그에도
          적용됩니다.
        </p>
        <ul className="mt-3">
          {plan.map((item, index) => (
            <li key={item.to} className="border-b border-subtle py-3">
              <label className="flex items-start gap-3">
                <input
                  type="checkbox"
                  checked={item.on}
                  disabled={!!progress}
                  onChange={() =>
                    setPlan(plan.map((p, i) => (i === index ? { ...p, on: !p.on } : p)))
                  }
                  className="mt-1 h-4 w-4 shrink-0 accent-accent-600"
                />
                <span className="min-w-0">
                  <span className="block break-words text-sm font-semibold text-ink">
                    {item.to || '태그에서 빼기'}
                  </span>
                  <span className="mt-0.5 block break-words text-xs leading-relaxed text-muted">
                    {item.from.join(', ')}
                  </span>
                </span>
              </label>
            </li>
          ))}
        </ul>
        {error && (
          <p role="alert" className="pt-3 text-sm text-ink">
            {error}
          </p>
        )}
        <div className="flex items-center justify-end gap-2 pt-4">
          <p role="status" className="min-w-0 flex-1 text-xs text-muted">
            {progress}
          </p>
          <button
            type="button"
            disabled={!!progress}
            onClick={() => setPlan(undefined)}
            className="ui-button ui-button-secondary text-xs"
          >
            취소
          </button>
          <button
            type="button"
            disabled={!!progress || !chosen.length}
            onClick={() =>
              void run(
                'topic',
                chosen.flatMap(({ from, to }) => from.map((name) => ({ from: name, to }))),
                '태그를 정리했습니다.'
              )
            }
            className="ui-button ui-button-primary text-xs"
          >
            적용
          </button>
        </div>
      </div>
    )

  return (
    <div className="pt-3">
      <div className="pb-4">
        <GroupSuggestions docs={docs} resync={resync} />
      </div>
      <div className="flex gap-2">
        <input
          type="search"
          aria-label="태그 찾기"
          placeholder="태그 찾기"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          className="ui-input min-w-0 flex-1 py-1.5 text-sm"
        />
        <button
          type="button"
          disabled={!!progress || topics.length < 2}
          onClick={() => void suggest()}
          title="비슷한 태그를 찾아 묶는 안을 보여 줍니다"
          className="ui-button ui-button-secondary shrink-0 text-xs"
        >
          <Icon name="sparkles" className="h-3.5 w-3.5" />
          AI로 정리
        </button>
      </div>
      <p role="status" className="min-h-5 pt-2 text-xs text-muted">
        {progress || done}
      </p>
      {error && (
        <p role="alert" className="pt-1 text-sm text-ink">
          {error}
        </p>
      )}
      {SECTIONS.map(({ type, label }) => {
        const shown = uses[type].filter((t) =>
          t.name.toLowerCase().includes(filter.trim().toLowerCase())
        )
        return (
          <section key={type} aria-label={label} className="pt-3">
            <h3 className="text-xs font-semibold text-muted">
              {label} {shown.length}
            </h3>
            {!shown.length && <p className="py-3 text-sm text-muted">태그가 없습니다.</p>}
            <ul className="lg:grid lg:grid-cols-2 lg:gap-x-8">
              {shown.map(({ name, count }) => {
                const active = open?.type === type && open.name === name ? open.action : undefined
                const cleaned = cleanTagName(type, value)
                const other = uses[type].find(
                  (t) => t.name !== name && !sameTag(t.name, name) && sameTag(t.name, cleaned)
                )
                const target = other?.name ?? cleaned
                return (
                  <li key={name} className="border-b border-subtle py-0.5">
                    <div className="flex min-h-9 items-center gap-2">
                      <span className="min-w-0 flex-1 break-words text-sm text-ink">
                        {name}
                        <span className="ml-2 whitespace-nowrap text-xs tabular-nums text-muted">
                          회의 {count}건
                        </span>
                      </span>
                      <button
                        type="button"
                        disabled={!!progress}
                        aria-label={`${name} 이름 바꾸기`}
                        aria-expanded={active === 'edit'}
                        onClick={() => {
                          setValue(name)
                          setError('')
                          setOpen(active === 'edit' ? undefined : { type, name, action: 'edit' })
                        }}
                        className="ui-button shrink-0 text-xs text-muted"
                      >
                        수정
                      </button>
                      <button
                        type="button"
                        disabled={!!progress}
                        aria-label={`${name} 삭제`}
                        aria-expanded={active === 'delete'}
                        onClick={() => {
                          setError('')
                          setOpen(
                            active === 'delete' ? undefined : { type, name, action: 'delete' }
                          )
                        }}
                        className="ui-button shrink-0 text-xs text-muted"
                      >
                        삭제
                      </button>
                    </div>
                    {active === 'edit' && (
                      <form
                        className="space-y-2 pb-2 pt-1"
                        onSubmit={(e) => {
                          e.preventDefault()
                          if (target && target !== name)
                            void run(
                              type,
                              [{ from: name, to: target }],
                              `‘${name}’을(를) ‘${target}’(으)로 바꿨습니다.`
                            )
                        }}
                      >
                        <div className="flex gap-1.5">
                          <input
                            autoFocus
                            aria-label="새 이름"
                            value={value}
                            maxLength={40}
                            disabled={!!progress}
                            onChange={(e) => setValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape' && !e.nativeEvent.isComposing)
                                setOpen(undefined)
                            }}
                            className="ui-input min-w-0 flex-1 py-1.5 text-sm"
                          />
                          <button
                            type="submit"
                            disabled={!!progress || !target || target === name}
                            className="ui-button ui-button-primary shrink-0 text-xs"
                          >
                            {other ? '합치기' : '저장'}
                          </button>
                        </div>
                        {type === 'topic' && mergedInto(rules, name).length > 0 && (
                          <div className="text-xs text-muted">
                            <p>합쳐진 이름</p>
                            <ul className="mt-1 flex flex-wrap gap-1.5">
                              {mergedInto(rules, name).map((old) => (
                                <li
                                  key={old}
                                  className="flex max-w-full items-center gap-1 rounded-md bg-subtle pl-2 text-ink"
                                >
                                  <span className="truncate">{old}</span>
                                  <button
                                    type="button"
                                    disabled={!!progress}
                                    aria-label={`${old} 분리`}
                                    onClick={() => separate(old)}
                                    className="min-h-8 px-2 text-muted underline hover:text-ink"
                                  >
                                    분리
                                  </button>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {other && (
                          <p className="text-xs text-muted">
                            이미 있는 ‘{other.name}’(회의 {other.count}건)와 하나로 합칩니다.
                          </p>
                        )}
                      </form>
                    )}
                    {active === 'delete' && (
                      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 pt-1">
                        <p className="text-xs text-muted">
                          회의 {count}건에서 이 태그를 뗍니다. 회의는 지워지지 않습니다.
                        </p>
                        <button
                          type="button"
                          disabled={!!progress}
                          onClick={() =>
                            void run(type, [{ from: name, to: '' }], `‘${name}’ 태그를 지웠습니다.`)
                          }
                          className="ui-button ui-button-danger shrink-0 text-xs"
                        >
                          태그 삭제
                        </button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          </section>
        )
      })}
      {removed.length > 0 && (
        <details className="pt-4 text-xs text-muted">
          <summary className="cursor-pointer">쓰지 않는 태그 {removed.length}</summary>
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {removed.map((name) => (
              <li
                key={name}
                className="flex max-w-full items-center gap-1 rounded-md bg-subtle pl-2 text-ink"
              >
                <span className="truncate">{name}</span>
                <button
                  type="button"
                  disabled={!!progress}
                  aria-label={`${name} 다시 쓰기`}
                  onClick={() => separate(name)}
                  className="min-h-8 px-2 text-muted underline hover:text-ink"
                >
                  다시 쓰기
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}
