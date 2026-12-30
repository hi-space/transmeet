'use client'

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import MeetingInfoDialog from '@/components/MeetingInfoDialog'
import Icon from '@/components/ui/Icon'
import {
  cleanTopic,
  MEETING_KINDS,
  TAG_TOPIC_LIMIT,
  TAG_TOPIC_MAX_LENGTH,
  type MeetingTags,
} from '@/lib/meetingTags'
import { api } from '@/lib/api'
import type { GroupSuggestion } from '@/lib/archive'
import { GROUP_MAX_LENGTH, groupChoices } from '@/lib/meetingTitle'

interface Props {
  /** 버튼에 보일 내용 */
  children: React.ReactNode
  align?: 'left' | 'right'
  modal?: boolean
  group: string
  /** 요약이 저장된 회의. 그룹이 없으면 창을 열 때 기존 그룹을 추천받는다 */
  suggestFor?: string
  /** 지금까지 쓴 그룹 이름, 최근 순 */
  knownGroups: string[]
  /** 화면에 보이는 값. AI가 정했거나 사용자가 고친 것 */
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

/** 회의의 그룹과 태그를 고친다. 전에 쓴 이름을 먼저 보여 줘 같은 대상이 갈라지지 않게 한다. */
export default function TagEditor({
  children,
  align = 'left',
  modal = false,
  group,
  suggestFor,
  knownGroups,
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

  const [suggestion, setSuggestion] = useState<GroupSuggestion | null>()
  const canSuggest = open && !group && knownGroups.length > 0 ? suggestFor : undefined
  useEffect(() => {
    setSuggestion(undefined)
    if (!canSuggest) return
    const controller = new AbortController()
    // 추천이 없어도 직접 고를 수 있으니 실패는 알리지 않는다
    api
      .archiveGroups([canSuggest], controller.signal)
      .then((found) => setSuggestion(found[canSuggest] ?? null))
      .catch(() => {
        if (!controller.signal.aborted) setSuggestion(null)
      })
    return () => controller.abort()
  }, [canSuggest])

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

  const fields = (
    <>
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
        {canSuggest && suggestion !== null && (
          <div className="mb-2 text-xs text-muted">
            {suggestion ? (
              <button
                type="button"
                onClick={() => select(suggestion.name)}
                className="w-full rounded-md bg-accent-50 px-2.5 py-2 text-left hover:bg-accent-100 dark:bg-accent-500/10 dark:hover:bg-accent-500/20"
              >
                <span className="block break-words text-sm font-semibold text-accent-700 dark:text-accent-300">
                  추천 · {suggestion.name}
                </span>
                <span className="mt-0.5 block break-words leading-relaxed">
                  {suggestion.reason}
                </span>
              </button>
            ) : (
              <p role="status">어울리는 그룹을 찾는 중…</p>
            )}
          </div>
        )}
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
                <Icon name="check" className="h-3.5 w-3.5 text-accent-700 dark:text-accent-300" />
              )}
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h2 className={heading}>태그</h2>
        {topics.length > 0 && (
          <ul className="mb-2 flex flex-wrap gap-1.5">
            {topics.map((topic) => (
              <li
                key={topic}
                className="flex max-w-full items-center rounded-md bg-subtle pl-2 text-xs text-ink"
              >
                <button
                  type="button"
                  aria-label={`${topic} 태그 고치기`}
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
                  aria-label={`${topic} 태그 빼기`}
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
              aria-label={editing ? '태그 이름' : '태그 추가'}
              list={`${id}-topics`}
              autoComplete="off"
              placeholder="태그 추가"
              maxLength={TAG_TOPIC_MAX_LENGTH}
              value={topicInput}
              onChange={(event) => setTopicInput(event.target.value)}
              className="ui-input min-w-0 flex-1 py-1.5 text-sm"
            />
            <datalist id={`${id}-topics`}>
              {Array.from(new Set([...Object.values(MEETING_KINDS), ...knownTopics]))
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
        {tags.topics && (
          <button
            type="button"
            onClick={reset}
            title="직접 고친 태그 대신 AI가 정한 태그를 씁니다"
            className="shrink-0 underline"
          >
            AI 설정
          </button>
        )}
      </p>
    </>
  )
  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="태그 편집"
        title="그룹과 태그 편집"
        onClick={() => {
          setQuery('')
          setTopicInput('')
          setEditing('')
          setActive(0)
          if (!open) onOpen?.()
          setOpen(!open)
        }}
        className={
          modal ? 'meeting-info-control' : 'ui-button min-h-8 gap-1 px-2 py-1 text-xs text-muted'
        }
      >
        {children}
      </button>
      {open &&
        (modal ? (
          <MeetingInfoDialog title="태그 편집" onClose={close} initialFocusRef={inputRef}>
            {fields}
          </MeetingInfoDialog>
        ) : (
          <div
            role="dialog"
            aria-label="태그 편집"
            className={`ui-surface fixed inset-x-3 bottom-3 z-50 mt-1 max-h-[70dvh] space-y-3 overflow-y-auto p-3 shadow-lg sm:absolute sm:inset-x-auto sm:bottom-auto sm:w-80 ${align === 'right' ? 'sm:right-0' : 'sm:left-0'}`}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
              event.preventDefault()
              event.stopPropagation()
              close()
            }}
          >
            {fields}
          </div>
        ))}
    </div>
  )
}
