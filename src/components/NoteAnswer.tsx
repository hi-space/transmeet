'use client'

import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkLineBreaks from '@/lib/remarkLineBreaks'
import type { Message, NoteSource } from '@/types/meeting'
import { citedMessage, formatTime, hideRawCitations } from '@/lib/notes'

interface Props {
  note: Message
  messages: Message[]
  /** 대화 화면을 끈 설정에서는 없다 — 근거 발언은 글로만 보인다 */
  onOpenUtterance?: (id: string) => void
}

const hostname = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

/** 메모에 받은 답변과 그 근거. 본문의 번호와 아래 목록이 같은 근거를 가리킨다. */
export default function NoteAnswer({ note, messages, onOpenUtterance }: Props) {
  const { qaResponse, qaSources: sources = [], qaStreamPhase: phase } = note
  if (!qaResponse)
    return phase === 'streaming' ? (
      <p role="status" className="mt-2 break-words text-xs text-muted">
        {note.qaSearch ?? '답변 작성 중…'}
      </p>
    ) : null

  const open = (source: NoteSource): (() => void) | undefined => {
    if (source.kind === 'web') return () => window.open(source.url, '_blank', 'noopener,noreferrer')
    const target = citedMessage(messages, source)
    return target && onOpenUtterance && (() => onOpenUtterance(target.id))
  }
  const said = sources.some((source) => source.kind === 'meeting')
  const found = sources.some((source) => source.kind === 'web')

  return (
    <div
      className={`mt-3 rounded-lg border p-3 ${phase === 'error' ? 'border-red-200 bg-red-50 text-red-600 dark:border-red-900 dark:bg-red-500/10 dark:text-red-400' : 'border-subtle bg-subtle'}`}
    >
      <div className="prose max-w-none break-words text-sm leading-reading dark:prose-invert [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkLineBreaks]}
          components={{
            // 바깥 글을 읽고 쓴 답이라, 숨은 지시로 넣은 이미지·링크가 회의 내용을 내보낼 수 있다.
            // 이미지는 불러오지 않고, 링크는 서버가 확인한 근거 번호만 연다.
            img: ({ alt }) => <>{alt}</>,
            a: ({ href, children }) => {
              const number = Number(href?.match(/^#cite-(\d+)$/)?.[1])
              const source = sources[number - 1]
              if (!source) return <>{children}</>
              const label = source.kind === 'web' ? source.title : source.text
              return (
                <button
                  type="button"
                  onClick={open(source)}
                  disabled={!open(source)}
                  title={label}
                  aria-label={`근거 ${number}: ${label}`}
                  className="note-cite"
                >
                  {number}
                </button>
              )
            },
          }}
        >
          {phase === 'streaming' ? hideRawCitations(qaResponse) : qaResponse}
        </ReactMarkdown>
        {phase === 'streaming' && (
          <span className="ml-0.5 inline-block h-3 w-0.5 animate-pulse bg-accent-500 align-middle" />
        )}
      </div>
      {/* 근거 기능 이전에 받은 답변에는 qaSources 가 없다 */}
      {phase === 'done' && note.qaSources && (
        <div className="mt-3 border-t border-subtle pt-2 text-xs text-muted">
          <p className="font-medium">
            {said && found
              ? '회의 발언과 외부 자료를 근거로 답했습니다'
              : said
                ? '회의 발언을 근거로 답했습니다'
                : found
                  ? '외부 자료를 근거로 답했습니다'
                  : '연결된 근거가 없는 답변입니다'}
          </p>
          {sources.length > 0 && (
            <ol aria-label="답변 근거" className="mt-1.5 space-y-1">
              {sources.map((source, index) => (
                <li key={index} className="flex gap-1.5">
                  <span className="shrink-0 tabular-nums">{index + 1}</span>
                  {source.kind === 'web' ? (
                    <a
                      href={source.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="min-w-0 break-words hover:text-ink"
                    >
                      <span className="underline">{source.title}</span> · {hostname(source.url)}
                    </a>
                  ) : (
                    <Quote source={source} onOpen={open(source)} />
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </div>
  )
}

function Quote({
  source,
  onOpen,
}: {
  source: Extract<NoteSource, { kind: 'meeting' }>
  onOpen?: () => void
}) {
  const content = (
    <span className="line-clamp-2 min-w-0 break-words">
      {source.at && <time className="mr-1.5 tabular-nums">{formatTime(source.at)}</time>}
      {source.text}
    </span>
  )
  return onOpen ? (
    <button
      type="button"
      onClick={onOpen}
      title="대화에서 보기"
      className="min-w-0 text-left hover:text-ink"
    >
      {content}
    </button>
  ) : (
    content
  )
}
