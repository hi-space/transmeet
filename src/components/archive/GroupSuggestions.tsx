'use client'

import { useEffect, useRef, useState } from 'react'
import Icon from '@/components/ui/Icon'
import { api, apiErrorMessage } from '@/lib/api'
import { archiveMeetingUrl, type ArchiveDocument } from '@/lib/archive'
import { archiveDay } from '@/lib/archiveDates'
import { meetingGroup, titleForGroup } from '@/lib/meetingTitle'

const CHUNK = 6
const PARALLEL = 2

interface Suggested {
  doc: ArchiveDocument
  name: string
  reason: string
  on: boolean
}

/** 그룹이 없는 회의를 한꺼번에 살펴 기존 그룹을 추천한다. 고른 것만 붙인다. */
export default function GroupSuggestions({
  docs,
  resync,
}: {
  docs: ArchiveDocument[]
  resync: () => Promise<void>
}) {
  // 사용자가 그룹 없음으로 정한 회의에는 다시 권하지 않는다
  const ungrouped = docs.filter((doc) => doc.group !== '' && !meetingGroup(doc).group)
  const [items, setItems] = useState<Suggested[]>()
  const [progress, setProgress] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const controller = useRef<AbortController>(undefined)
  useEffect(() => () => controller.current?.abort(), [])

  async function suggest() {
    const { signal } = (controller.current = new AbortController())
    setError('')
    setMessage('')
    const total = ungrouped.length
    const byId = new Map(ungrouped.map((doc) => [doc.meetingId, doc]))
    const ids = Array.from(byId.keys())
    const found: Suggested[] = []
    let read = 0
    let failed = 0
    let failure = ''
    setProgress(`회의 ${total}건을 살펴보는 중…`)
    async function work() {
      for (let part = ids.splice(0, CHUNK); part.length; part = ids.splice(0, CHUNK)) {
        try {
          const suggestions = await api.archiveGroups(part, signal)
          for (const [id, suggestion] of Object.entries(suggestions)) {
            const doc = byId.get(id)
            if (doc && suggestion) found.push({ doc, ...suggestion, on: true })
          }
        } catch (e) {
          if (signal.aborted) return
          failed += part.length
          failure = apiErrorMessage(e, '그룹을 추천하지 못했습니다.')
        }
        read += part.length
        setProgress(`회의 ${total}건 중 ${read}건을 살펴봤습니다…`)
      }
    }
    await Promise.all(Array.from({ length: PARALLEL }, work))
    if (signal.aborted) return
    setProgress('')
    if (failed) setError(`회의 ${failed}건은 살펴보지 못했습니다. ${failure}`)
    if (found.length) setItems(found.sort((a, b) => a.name.localeCompare(b.name, 'ko')))
    else if (!failed) setMessage('기존 그룹에 속하는 것이 분명한 회의가 없습니다.')
  }

  async function apply() {
    const chosen = items?.filter((item) => item.on) ?? []
    setError('')
    let saved = 0
    try {
      for (const { doc, name } of chosen) {
        setProgress(`회의 ${chosen.length}건 중 ${saved + 1}건째 붙이는 중…`)
        const title = titleForGroup(doc, name, doc.createdAt)
        await api.meetings.updateGroup(doc.meetingId, name, title)
        saved++
      }
      setItems(undefined)
      setMessage(`회의 ${saved}건에 그룹을 붙였습니다.`)
    } catch (e) {
      const rest = new Set(chosen.slice(saved))
      setItems(items?.filter((item) => !item.on || rest.has(item)))
      setError(`${saved}건까지 붙였습니다. ${apiErrorMessage(e, '다시 시도해 주세요.')}`)
    } finally {
      await resync()
      setProgress('')
    }
  }

  if (!items && !message && (!ungrouped.length || ungrouped.length === docs.length)) return null
  const count = items?.filter((item) => item.on).length ?? 0
  return (
    <section aria-label="그룹 추천" className="mt-3 rounded-lg bg-subtle px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="min-w-0 flex-1 text-sm text-ink">
          {items
            ? '이 그룹이 맞나요? 아닌 회의는 체크를 끄세요.'
            : `그룹이 없는 회의가 ${ungrouped.length}건 있습니다. 기존 그룹에 속하는 회의를 찾아 드립니다.`}
        </p>
        {!items && (
          <button
            type="button"
            disabled={!!progress}
            onClick={() => void suggest()}
            className="ui-button ui-button-secondary shrink-0 text-xs"
          >
            <Icon name="sparkles" className="h-3.5 w-3.5" />
            그룹 추천 받기
          </button>
        )}
      </div>
      {items && (
        <ul className="mt-2">
          {items.map((item) => (
            <li
              key={item.doc.meetingId}
              className="flex items-start gap-3 border-b border-subtle py-3 text-sm"
            >
              <input
                type="checkbox"
                aria-label={`${item.doc.title}에 ${item.name} 붙이기`}
                checked={item.on}
                disabled={!!progress}
                onChange={() =>
                  setItems(
                    items.map((other) => (other === item ? { ...item, on: !item.on } : other))
                  )
                }
                className="mt-1 h-4 w-4 shrink-0 accent-accent-600"
              />
              <div className="min-w-0 break-words">
                <strong className="font-semibold text-accent-700 dark:text-accent-300">
                  {item.name}
                </strong>{' '}
                <a
                  href={archiveMeetingUrl(item.doc.meetingId)}
                  target="_blank"
                  rel="noopener"
                  className="text-ink hover:underline"
                >
                  {item.doc.title}
                </a>{' '}
                <span className="whitespace-nowrap text-xs tabular-nums text-muted">
                  {archiveDay(item.doc.createdAt)}
                </span>
                <p className="mt-0.5 text-xs leading-relaxed text-muted">{item.reason}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
      {(progress || message) && (
        <p role="status" className="pt-2 text-xs text-muted">
          {progress || message}
        </p>
      )}
      {error && (
        <p role="alert" className="pt-2 text-sm text-ink">
          {error}
        </p>
      )}
      {items && (
        <div className="flex justify-end gap-2 pt-3">
          <button
            type="button"
            disabled={!!progress}
            onClick={() => setItems(undefined)}
            className="ui-button ui-button-secondary text-xs"
          >
            취소
          </button>
          <button
            type="button"
            disabled={!!progress || !count}
            onClick={() => void apply()}
            className="ui-button ui-button-primary text-xs"
          >
            {count}건에 그룹 붙이기
          </button>
        </div>
      )}
    </section>
  )
}
