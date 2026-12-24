'use client'

import { useState } from 'react'
import { api, apiErrorMessage } from '@/lib/api'
import type { ArchiveDocument } from '@/lib/archive'
import {
  cleanTagName,
  planTagChange,
  sameTag,
  type TagChange,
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

  async function run(change: TagChange) {
    const updates = planTagChange(docs, change)
    setError('')
    setDone('')
    let saved = 0
    try {
      for (const { meetingId, title, tags } of updates) {
        setProgress(`회의 ${updates.length}건 중 ${saved + 1}건째 바꾸는 중…`)
        if (title !== undefined) await api.meetings.updateTitle(meetingId, title)
        if (tags) await api.meetings.updateTags(meetingId, tags)
        saved++
      }
      setOpen(undefined)
      setDone(
        change.to
          ? `‘${change.from}’을(를) ‘${change.to}’(으)로 바꿨습니다.`
          : `‘${change.from}’ 태그를 지웠습니다.`
      )
    } catch (e) {
      setError(
        `${updates.length}건 중 ${saved}건만 바꿨습니다. 다시 누르면 나머지를 이어서 바꿉니다. ` +
          apiErrorMessage(e, '')
      )
    } finally {
      await resync()
      setProgress('')
    }
  }

  return (
    <div className="pt-4">
      <input
        type="search"
        aria-label="태그 찾기"
        placeholder="태그 찾기"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        className="ui-input w-full py-1.5 text-sm"
      />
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
          <section key={type} aria-label={label} className="pt-4">
            <h3 className="text-xs font-semibold text-muted">
              {label} {shown.length}
            </h3>
            {!shown.length && <p className="py-3 text-sm text-muted">태그가 없습니다.</p>}
            <ul>
              {shown.map(({ name, count }) => {
                const active = open?.type === type && open.name === name ? open.action : undefined
                const cleaned = cleanTagName(type, value)
                const other = uses[type].find(
                  (t) => t.name !== name && !sameTag(t.name, name) && sameTag(t.name, cleaned)
                )
                const target = other?.name ?? cleaned
                return (
                  <li key={name} className="border-b border-subtle py-2">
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
                          if (target && target !== name) void run({ type, from: name, to: target })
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
                        {other && (
                          <p className="text-xs text-muted">
                            이미 있는 ‘{other.name}’(회의 {other.count}건)와 하나로 합칩니다. 합친
                            뒤에는 자동으로 다시 나눌 수 없습니다.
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
                          onClick={() => void run({ type, from: name, to: '' })}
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
    </div>
  )
}
