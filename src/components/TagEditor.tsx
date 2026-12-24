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
import { GROUP_MAX_LENGTH, groupChoices } from '@/lib/meetingTitle'

interface Props {
  /** 버튼에 보일 내용 */
  children: React.ReactNode
  align?: 'left' | 'right'
  group: string
  /** 지금까지 쓴 그룹 이름, 최근 순 */
  knownGroups: string[]
  /** 화면에 보이는 값. AI가 정했거나 사용자가 고친 것 */
  kind?: MeetingKind
  topics: string[]
  /** 사용자가 고친 값만 */
  tags?: MeetingTags
  knownTopics: string[]
  /** 녹음 중인 화면을 떠나지 않게 한다 */
  manageInNewTab?: boolean
  onOpen?: () => void
  onGroup: (group: string) => void
  onTags: (tags: MeetingTags) => void
}

const heading = 'mb-1 text-xs font-semibold text-muted'

/** 회의의 그룹·구분·주제를 고친다. 전에 쓴 이름을 먼저 보여 줘 같은 대상이 갈라지지 않게 한다. */
export default function TagEditor({
  children,
  align = 'left',
  group,
  knownGroups,
  kind,
  topics,
  tags = {},
  knownTopics,
  manageInNewTab = false,
  onOpen,
  onGroup,
  onTags,
}: Props) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [topicInput, setTopicInput] = useState('')
  const [editing, setEditing] = useState('')
  const topicRef = useRef<HTMLInputElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const choices = useMemo(() => groupChoices(knownGroups, query), [knownGroups, query])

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
    if (name !== group) onGroup(name)
    close()
  }

  function saveTopic() {
    const topic = cleanTopic(topicInput)
    setTopicInput('')
    setEditing('')
    if (!topic || topic === editing) return
    // 고친 이름이 이미 달려 있으면 하나만 남긴다
    const others = topics.filter((t) => t !== editing)
    if (others.some((t) => t.toLowerCase() === topic.toLowerCase())) {
      if (editing) onTags({ ...tags, topics: others })
      return
    }
    onTags({
      ...tags,
      topics: editing ? topics.map((t) => (t === editing ? topic : t)) : [...topics, topic],
    })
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
        title="그룹·구분·주제 태그 편집"
        onClick={() => {
          setQuery('')
          setTopicInput('')
          setEditing('')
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
              <h2 className={heading}>그룹</h2>
              {group && (
                <button
                  type="button"
                  onClick={() => select('')}
                  className="mb-1 text-xs text-muted hover:underline"
                >
                  그룹 지우기
                </button>
              )}
            </div>
            <input
              ref={inputRef}
              role="combobox"
              aria-label="그룹 이름"
              aria-expanded
              aria-controls={`${id}-list`}
              aria-activedescendant={choices[active] ? `${id}-${active}` : undefined}
              aria-autocomplete="list"
              autoComplete="off"
              placeholder={group || '고객, 팀, 프로젝트 이름'}
              maxLength={GROUP_MAX_LENGTH}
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
              aria-label="그룹"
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
                  {!isNew && name === group && (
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
                    <button
                      type="button"
                      aria-label={`${topic} 주제 고치기`}
                      aria-pressed={editing === topic}
                      onClick={() => {
                        setEditing(topic)
                        setTopicInput(topic)
                        topicRef.current?.focus()
                      }}
                      className={`min-h-8 truncate hover:underline ${editing === topic ? 'font-semibold' : ''}`}
                    >
                      {topic}
                    </button>
                    <button
                      type="button"
                      aria-label={`${topic} 주제 빼기`}
                      onClick={() => {
                        if (editing === topic) {
                          setEditing('')
                          setTopicInput('')
                        }
                        onTags({ ...tags, topics: topics.filter((t) => t !== topic) })
                      }}
                      className="flex h-8 w-7 items-center justify-center text-muted hover:text-ink"
                    >
                      <Icon name="close" className="h-3 w-3" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {(topics.length < TAG_TOPIC_LIMIT || editing) && (
              <form
                className="flex gap-1.5"
                onSubmit={(event) => {
                  event.preventDefault()
                  saveTopic()
                }}
              >
                <input
                  ref={topicRef}
                  aria-label={editing ? '주제 이름' : '주제 추가'}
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
                  {editing ? '저장' : '추가'}
                </button>
              </form>
            )}
          </section>
          <p className="flex items-center justify-between gap-2 text-xs text-muted">
            <a
              href="/archive/?view=tags"
              {...(manageInNewTab && { target: '_blank', rel: 'noopener' })}
              className="shrink-0 underline"
            >
              태그 관리
            </a>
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
