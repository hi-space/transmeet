'use client'

import { useMemo, useState } from 'react'
import Icon from '@/components/ui/Icon'
import { archiveMeetingUrl, type ArchiveResult } from '@/lib/archive'

type Node = {
  id: string
  label: string
  kind: 'meeting' | 'topic'
  neighbors: string[]
  meetingId?: string
  row?: ArchiveResult
}
const meetingNode = (id: string) => 'meeting:' + id
const topicNode = (key: string) => 'topic:' + key
const PAGE_SIZE = 7

function makeGraph(rows: ArchiveResult[], sourceId: string, sourceTitle: string) {
  const nodes = new Map<string, Node>()
  function add(node: Node) {
    const existing = nodes.get(node.id)
    if (existing) return existing
    nodes.set(node.id, node)
    return node
  }
  function connect(a: Node, b: Node) {
    a.neighbors.push(b.id)
    b.neighbors.push(a.id)
  }
  const source =
    sourceId && sourceTitle
      ? add({
          id: meetingNode(sourceId),
          label: sourceTitle,
          kind: 'meeting',
          meetingId: sourceId,
          neighbors: [],
        })
      : undefined
  const sourceTopics = new Set<string>()
  for (const row of rows) {
    const m = add({
      id: meetingNode(row.meetingId),
      label: row.title,
      kind: 'meeting',
      meetingId: row.meetingId,
      row,
      neighbors: [],
    })
    for (const { key, label } of row.topics) {
      const t = add({ id: topicNode(key), label, kind: 'topic', neighbors: [] })
      connect(m, t)
      // In a related search matchedTopics are the verified common topics of the source and result.
      if (source && row.matchedTopics.includes(key) && !sourceTopics.has(key)) {
        sourceTopics.add(key)
        connect(source, t)
      }
    }
  }
  const meetings = Array.from(nodes.values()).filter((n) => n.kind === 'meeting')
  const topics = Array.from(nodes.values())
    .filter((n) => n.kind === 'topic')
    .sort((a, b) => b.neighbors.length - a.neighbors.length || a.label.localeCompare(b.label, 'ko'))
  // Lead with topics that continue to another meeting; the rest are dead ends.
  const degree = (id: string) => nodes.get(id)!.neighbors.length
  for (const m of meetings) m.neighbors.sort((a, b) => degree(b) - degree(a))
  return { nodes, meetings, topics, source }
}

interface Props {
  rows: ArchiveResult[]
  topic: string
  sourceId: string
  sourceTitle: string
}

export default function ArchiveGraph({ rows, topic, sourceId, sourceTitle }: Props) {
  const graph = useMemo(() => makeGraph(rows, sourceId, sourceTitle), [rows, sourceId, sourceTitle])
  const [trail, setTrail] = useState<string[]>([])
  const [page, setPage] = useState(0)
  const preferred =
    graph.source ??
    graph.nodes.get(topicNode(topic)) ??
    (graph.topics[0]?.neighbors.length > 1 ? graph.topics[0] : graph.meetings[0])
  const center = graph.nodes.get(trail.at(-1) ?? '') ?? preferred
  if (!center) return null

  const visit = (id: string) => {
    if (id === center.id) return
    setTrail((prev) => [...(prev.length ? prev : [center.id]), id])
    setPage(0)
  }
  const previousId = trail.at(-2) ?? ''
  const previous = center.neighbors.includes(previousId) ? graph.nodes.get(previousId) : undefined
  const pageCount = Math.ceil(center.neighbors.length / PAGE_SIZE)
  const currentPage = Math.min(page, Math.max(0, pageCount - 1))
  const neighbors = center.neighbors.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE)
  const meeting =
    center.kind === 'meeting' ? center : previous?.kind === 'meeting' ? previous : undefined
  const adjacentTopic =
    center.kind === 'topic' ? center : previous?.kind === 'topic' ? previous : undefined
  const edge = meeting?.row?.topics.find((t) => topicNode(t.key) === adjacentTopic?.id)
  const date = (value: string) => {
    const stamp = Date.parse(value)
    return Number.isFinite(stamp)
      ? new Date(stamp).toLocaleDateString('ko-KR', {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
        })
      : ''
  }

  return (
    <section
      aria-label="회의 관계 그래프"
      className="mt-4 overflow-hidden rounded-xl border border-subtle bg-panel"
    >
      <div className="flex items-center gap-2 border-b border-subtle px-3 py-2.5 sm:px-4">
        <button
          type="button"
          aria-label="이전 기준점"
          title="이전 기준점"
          disabled={trail.length < 2}
          className="ui-icon-button disabled:opacity-30"
          onClick={() => {
            setTrail((v) => v.slice(0, -1))
            setPage(0)
          }}
        >
          <Icon name="arrowRight" className="h-4 w-4 rotate-180" />
        </button>
        <label className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted">
          기준점
          <select
            value={center.id}
            onChange={(e) => visit(e.target.value)}
            className="ui-input min-w-0 max-w-56 flex-1 py-1 text-sm text-ink"
          >
            {[
              { label: '회의', options: graph.meetings },
              {
                label: '주제',
                options: graph.topics.filter((n) => n.neighbors.length > 1 || n.id === center.id),
              },
            ].map(({ label, options }) => {
              return (
                <optgroup key={label} label={label}>
                  {options.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.label}
                    </option>
                  ))}
                </optgroup>
              )
            })}
          </select>
        </label>
      </div>
      <div
        className="px-3 py-5 sm:px-5"
        style={{
          backgroundImage: 'radial-gradient(rgb(var(--border) / .68) 1px, transparent 1px)',
          backgroundSize: '14px 14px',
        }}
      >
        <div className="grid grid-cols-[minmax(0,0.9fr)_12%_minmax(0,1.1fr)] items-center">
          <div
            className="relative rounded-xl border border-accent-500 bg-accent-50 p-3 shadow-sm dark:bg-accent-950 sm:p-4"
            aria-live="polite"
          >
            <span className="flex items-center gap-1.5 text-xs font-medium text-accent-700 dark:text-accent-200">
              <Icon
                name={center.kind === 'meeting' ? 'calendar' : 'network'}
                className="h-3.5 w-3.5"
              />
              {center.kind === 'meeting' ? '회의' : '주제'}
            </span>
            <h3 className="mt-2 break-words text-sm font-semibold leading-snug text-ink sm:text-base">
              {center.label}
            </h3>
            <p className="mt-1.5 text-xs text-muted">
              {center.kind === 'meeting' ? '연결된 주제' : '연결된 회의'} {center.neighbors.length}
              개
            </p>
          </div>
          <div aria-hidden="true" className="relative h-full">
            {neighbors.length > 0 && (
              <svg
                className="absolute inset-0 h-full w-full"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
              >
                {neighbors.map((id, i) => {
                  const y = ((i + 0.5) * 100) / neighbors.length
                  return (
                    <path
                      key={id}
                      d={`M0 50 C46 50 46 ${y} 100 ${y}`}
                      vectorEffect="non-scaling-stroke"
                      fill="none"
                      stroke="rgb(var(--accent-400))"
                      strokeWidth="1.8"
                    />
                  )
                })}
              </svg>
            )}
          </div>
          {neighbors.length ? (
            <div className="grid auto-rows-fr">
              {neighbors.map((id) => {
                const n = graph.nodes.get(id)!
                return (
                  <div key={id} className="flex items-center py-1">
                    <button
                      type="button"
                      aria-label={`${n.kind === 'topic' ? '주제' : '회의'} 탐색 · ${n.label}`}
                      onClick={() => visit(id)}
                      className="group relative w-full rounded-lg border border-subtle bg-panel px-2.5 py-2 text-left shadow-sm hover:border-accent-500 focus-visible:outline-accent-500 sm:px-3"
                    >
                      <span
                        aria-hidden="true"
                        className="absolute -left-1 top-1/2 h-2 w-2 -translate-y-1/2 rounded-full border border-accent-500 bg-panel"
                      />
                      <span className="block truncate text-sm font-medium text-ink" title={n.label}>
                        {n.label}
                      </span>
                      <span className="block truncate text-xs text-muted">
                        {n.kind === 'topic'
                          ? `회의 ${n.neighbors.length}건`
                          : (n.row && date(n.row.createdAt)) || '기준 회의'}
                      </span>
                    </button>
                  </div>
                )
              })}
            </div>
          ) : (
            <p className="py-4 text-sm text-muted">현재 결과에서 연결된 주제가 없습니다.</p>
          )}
        </div>
      </div>
      {pageCount > 1 && (
        <div className="flex items-center justify-end gap-3 border-t border-subtle px-4 py-2 text-xs text-muted">
          <button
            className="ui-icon-button"
            disabled={!currentPage}
            aria-label="이전 연결"
            onClick={() => setPage(currentPage - 1)}
          >
            <Icon name="chevronRight" className="h-4 w-4 rotate-180" />
          </button>
          {currentPage + 1} / {pageCount}
          <button
            className="ui-icon-button"
            disabled={currentPage + 1 >= pageCount}
            aria-label="다음 연결"
            onClick={() => setPage(currentPage + 1)}
          >
            <Icon name="chevronRight" />
          </button>
        </div>
      )}
      {meeting?.meetingId && (
        <div className="space-y-2 border-t border-subtle px-4 py-3">
          <a
            href={archiveMeetingUrl(meeting.meetingId)}
            className="inline-flex items-center gap-2 text-sm font-semibold text-ink hover:underline"
          >
            {meeting.label}
            <Icon name="arrowRight" className="h-3.5 w-3.5" />
          </a>
          {edge?.messageId && (
            <div>
              <a
                className="text-xs font-medium text-accent-700 hover:underline dark:text-accent-300"
                href={archiveMeetingUrl(meeting.meetingId, edge.messageId)}
              >
                {edge.label} · 근거 발언 열기
              </a>
            </div>
          )}
          {meeting.row?.evidence.map((e) => (
            <a
              key={e.messageId}
              href={archiveMeetingUrl(meeting.meetingId!, e.messageId)}
              className="block border-l-2 border-accent-300 pl-2.5 text-sm text-muted hover:text-ink"
            >
              {e.quote}
            </a>
          ))}
        </div>
      )}
    </section>
  )
}
