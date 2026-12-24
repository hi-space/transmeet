'use client'

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import Icon from '@/components/ui/Icon'
import {
  cleanTopic,
  MEETING_KINDS,
  TAG_TOPIC_LIMIT,
  TAG_TOPIC_MAX_LENGTH,
  type MeetingKind,
  type MeetingTags,
} from '@/lib/meetingTags'
import { CUSTOMER_MAX_LENGTH, customerChoices } from '@/lib/meetingTitle'

interface Props {
  /** 버튼에 보일 내용 */
  children: React.ReactNode
  align?: 'left' | 'right'
  customer: string
  /** 지금까지 쓴 고객 이름, 최근 순 */
  knownCustomers: string[]
  /** 화면에 보이는 값. AI가 정했거나 사용자가 고친 것 */
  kind?: MeetingKind
  topics: string[]
  /** 사용자가 고친 값만 */
  tags?: MeetingTags
  knownTopics: string[]
  onOpen?: () => void
  onCustomer: (customer: string) => void
  onTags: (tags: MeetingTags) => void
}

const heading = 'mb-1 text-xs font-semibold text-muted'

/** 회의의 고객·구분·주제를 고친다. 전에 쓴 이름을 먼저 보여 줘 같은 대상이 갈라지지 않게 한다. */
export default function TagEditor({
  children,
  align = 'left',
  customer,
  knownCustomers,
  kind,
  topics,
  tags = {},
  knownTopics,
  onOpen,
  onCustomer,
  onTags,
}: Props) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [topicInput, setTopicInput] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const choices = useMemo(() => customerChoices(knownCustomers, query), [knownCustomers, query])

  useEffect(() => {
    if (!open) return
    inputRef.current?.focus()
    const closeOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [open])

  useEffect(() => {
    listRef.current?.children[active]?.scrollIntoView({ block: 'nearest' })
  }, [active])

  function close() {
    setOpen(false)
    buttonRef.current?.focus()
  }

  function select(name: string) {
    if (name !== customer) onCustomer(name)
    close()
  }

  function addTopic() {
    const topic = cleanTopic(topicInput)
    setTopicInput('')
    if (!topic || topics.some((t) => t.toLowerCase() === topic.toLowerCase())) return
    onTags({ ...tags, topics: [...topics, topic] })
  }

  function reset() {
    onTags({})
  }

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="태그 편집"
        title="고객·구분·주제 태그 편집"
        onClick={() => {
          setQuery('')
          setTopicInput('')
          setActive(0)
          if (!open) onOpen?.()
          setOpen(!open)
        }}
        className="ui-button min-h-8 gap-1 px-2 py-1 text-xs text-muted"
      >
        {children}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="태그 편집"
          className={`ui-surface fixed inset-x-3 top-auto z-50 mt-1 max-h-[70dvh] space-y-3 overflow-y-auto p-3 shadow-lg sm:absolute sm:inset-x-auto sm:w-80 ${align === 'right' ? 'sm:right-0' : 'sm:left-0'}`}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
            event.preventDefault()
            event.stopPropagation()
            close()
          }}
        >
          <section>
            <div className="flex items-center justify-between">
              <h2 className={heading}>고객</h2>
              {customer && (
                <button
                  type="button"
                  onClick={() => select('')}
                  className="mb-1 text-xs text-muted hover:underline"
                >
                  고객 지우기
                </button>
              )}
            </div>
            <input
              ref={inputRef}
              role="combobox"
              aria-label="고객 이름"
              aria-expanded
              aria-controls={`${id}-list`}
              aria-activedescendant={choices[active] ? `${id}-${active}` : undefined}
              aria-autocomplete="list"
              autoComplete="off"
              placeholder={customer || '고객 이름 검색 또는 입력'}
              maxLength={CUSTOMER_MAX_LENGTH}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setActive(0)
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  const next = active + (event.key === 'ArrowDown' ? 1 : -1)
                  setActive(Math.max(0, Math.min(choices.length - 1, next)))
                } else if (event.key === 'Enter') {
                  event.preventDefault()
                  if (choices[active]) select(choices[active].name)
                }
              }}
              className="ui-input w-full py-1.5 text-sm"
            />
            <ul
              ref={listRef}
              id={`${id}-list`}
              role="listbox"
              aria-label="고객"
              className="mt-1 max-h-40 overflow-y-auto"
            >
              {choices.map(({ name, isNew }, index) => (
                <li
                  key={isNew ? 'new' : name}
                  id={`${id}-${index}`}
                  role="option"
                  aria-selected={index === active}
                  onPointerMove={() => setActive(index)}
                  onClick={() => select(name)}
                  className={`flex min-h-10 cursor-pointer items-center gap-2 rounded-md px-2 text-sm text-ink ${
                    index === active ? 'bg-accent-500/10' : ''
                  }`}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {isNew ? `‘${name}’ 새로 추가` : name}
                  </span>
                  {!isNew && name === customer && (
                    <Icon
                      name="check"
                      className="h-3.5 w-3.5 text-accent-700 dark:text-accent-300"
                    />
                  )}
                </li>
              ))}
            </ul>
          </section>
          <section>
            <h2 className={heading}>구분</h2>
            <div role="group" aria-label="구분" className="grid grid-cols-3 gap-1">
              {Object.entries(MEETING_KINDS).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={kind === value}
                  onClick={() => onTags({ ...tags, kind: value as MeetingKind })}
                  className={`min-h-9 rounded-md text-sm ${
                    kind === value
                      ? 'bg-accent-100 font-medium text-accent-900 dark:bg-accent-900 dark:text-accent-100'
                      : 'bg-subtle text-muted hover:text-ink'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </section>
          <section>
            <h2 className={heading}>주제</h2>
            {topics.length > 0 && (
              <ul className="mb-2 flex flex-wrap gap-1.5">
                {topics.map((topic) => (
                  <li
                    key={topic}
                    className="flex max-w-full items-center rounded-md bg-subtle pl-2 text-xs text-ink"
                  >
                    <span className="truncate">{topic}</span>
                    <button
                      type="button"
                      aria-label={`${topic} 주제 빼기`}
                      onClick={() => onTags({ ...tags, topics: topics.filter((t) => t !== topic) })}
                      className="flex h-8 w-7 items-center justify-center text-muted hover:text-ink"
                    >
                      <Icon name="close" className="h-3 w-3" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {topics.length < TAG_TOPIC_LIMIT && (
              <form
                className="flex gap-1.5"
                onSubmit={(event) => {
                  event.preventDefault()
                  addTopic()
                }}
              >
                <input
                  aria-label="주제 추가"
                  list={`${id}-topics`}
                  autoComplete="off"
                  placeholder="주제 추가"
                  maxLength={TAG_TOPIC_MAX_LENGTH}
                  value={topicInput}
                  onChange={(event) => setTopicInput(event.target.value)}
                  className="ui-input min-w-0 flex-1 py-1.5 text-sm"
                />
                <datalist id={`${id}-topics`}>
                  {knownTopics
                    .filter((topic) => !topics.includes(topic))
                    .map((topic) => (
                      <option key={topic} value={topic} />
                    ))}
                </datalist>
                <button
                  type="submit"
                  disabled={!topicInput.trim()}
                  className="ui-button ui-button-secondary text-xs"
                >
                  추가
                </button>
              </form>
            )}
          </section>
          <p className="flex items-center justify-between gap-2 text-xs text-muted">
            <span>구분과 주제는 요약을 보고 자동으로 답니다.</span>
            {(tags.kind || tags.topics) && (
              <button type="button" onClick={reset} className="shrink-0 underline">
                자동으로 되돌리기
              </button>
            )}
          </p>
        </div>
      )}
    </div>
  )
}
