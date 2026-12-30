'use client'

import { useEffect, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import Icon from '@/components/ui/Icon'
import { api, apiErrorMessage } from '@/lib/api'
import { archiveMeetingUrl, type ArchiveAnswer } from '@/lib/archive'
import { archiveDay, archiveTime } from '@/lib/archiveDates'
import remarkLineBreaks from '@/lib/remarkLineBreaks'

const OPEN_SOURCES = 5

/** 지난 회의에서 찾은 답과 근거. 조건을 바꾸면 저절로 다시 묻지 않고 버튼을 보여 준다. */
export default function ArchiveAnswerCard({
  q,
  scope,
  scopeKey,
  scopeLabel,
  answers,
}: {
  q: string
  /** 고른 조건에 맞는 회의. 조건이 없으면 undefined */
  scope?: string[]
  scopeKey: string
  scopeLabel: string
  /** 다른 화면에 다녀와도 다시 묻지 않도록 받은 답을 둔다 */
  answers: Map<string, ArchiveAnswer>
}) {
  const key = JSON.stringify([q, scopeKey])
  const [asked, setAsked] = useState({ key, scope, attempt: 0 })
  const [, setReceived] = useState(0)
  const [error, setError] = useState('')
  const answer = answers.get(key)

  useEffect(() => {
    if (answers.has(asked.key)) return
    const controller = new AbortController()
    setError('')
    api
      .archiveAsk(q, asked.scope, controller.signal)
      .then((result) => {
        answers.set(asked.key, result)
        setReceived((n) => n + 1)
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          setError(apiErrorMessage(e, '답변을 만들지 못했습니다. 다시 시도해 주세요.'))
      })
    return () => controller.abort()
  }, [q, asked, answers])

  const ask = () => setAsked((prev) => ({ key, scope, attempt: prev.attempt + 1 }))
  const period = answer && [answer.from, answer.to].filter(Boolean).join(' ~ ')

  return (
    <section aria-label="질문 답변" className="ui-surface break-keep px-4 py-4 sm:px-5">
      <h3 className="flex items-start gap-2 text-[1.0625rem] font-bold leading-snug text-ink">
        <Icon
          name="sparkles"
          className="mt-1 h-4 w-4 shrink-0 text-accent-700 dark:text-accent-300"
        />
        <span className="min-w-0 [overflow-wrap:anywhere]">{q}</span>
      </h3>
      {answer ? (
        <>
          <div className="prose mt-3 max-w-none break-words text-[0.9375rem] leading-reading dark:prose-invert [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
            <ReactMarkdown
              remarkPlugins={[remarkGfm, remarkLineBreaks]}
              components={{
                // 회의 내용을 읽고 쓴 답이라, 숨은 지시로 넣은 이미지·링크는 열지 않는다.
                img: ({ alt }) => <>{alt}</>,
                a: ({ href, children }) => {
                  const number = Number(href?.match(/^#cite-(\d+)$/)?.[1])
                  const source = answer.sources[number - 1]
                  if (!source) return <>{children}</>
                  return (
                    <a
                      href={archiveMeetingUrl(source.meetingId, source.messageId)}
                      title={`${source.title}\n${source.quote}`}
                      aria-label={`근거 ${number}: ${source.title}`}
                      className="note-cite no-underline hover:text-ink"
                    >
                      {number}
                    </a>
                  )
                },
              }}
            >
              {answer.answer || '조건에 맞는 회의가 없습니다.'}
            </ReactMarkdown>
          </div>
          {answer.sources.length > 0 && (
            <details
              open={answer.sources.length <= OPEN_SOURCES}
              className="mt-4 border-t border-subtle pt-3"
            >
              <summary className="cursor-pointer text-xs font-semibold text-muted">
                근거 {answer.sources.length}개
              </summary>
              <ol aria-label="답변 근거" className="mt-2 space-y-2">
                {answer.sources.map((source, index) => (
                  <li key={index} className="flex gap-2 text-[0.8125rem]">
                    <span className="shrink-0 tabular-nums text-muted">{index + 1}</span>
                    <a
                      href={archiveMeetingUrl(source.meetingId, source.messageId)}
                      className="group min-w-0 [overflow-wrap:anywhere]"
                    >
                      <span className="font-medium text-ink group-hover:underline">
                        {source.title}
                      </span>
                      <span className="ml-1.5 tabular-nums text-muted">
                        {archiveDay(source.createdAt)}
                        {source.timestamp ? ` ${archiveTime(source.timestamp)}` : ' · 회의 요약'}
                      </span>
                      <span className="mt-0.5 line-clamp-2 text-muted">{source.quote}</span>
                    </a>
                  </li>
                ))}
              </ol>
            </details>
          )}
          <p className="mt-3 text-xs text-muted">
            {[scopeLabel, period].filter(Boolean).join(' · ') || '전체'} 회의 {answer.meetings}
            건에서 찾았습니다. AI가 쓴 답이니 중요한 내용은 근거를 확인하세요.
          </p>
        </>
      ) : asked.key !== key ? (
        <button type="button" onClick={ask} className="ui-button ui-button-secondary mt-3 text-xs">
          바뀐 조건으로 답변 받기
        </button>
      ) : error ? (
        <div role="alert" className="mt-3 text-sm text-ink">
          {error}
          <button type="button" className="ui-button ui-button-secondary ml-2" onClick={ask}>
            다시 묻기
          </button>
        </div>
      ) : (
        <p role="status" className="mt-3 text-sm text-muted">
          지난 회의에서 답을 찾고 있습니다…
        </p>
      )}
    </section>
  )
}
