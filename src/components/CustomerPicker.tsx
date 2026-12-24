'use client'

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import Icon from '@/components/ui/Icon'
import { CUSTOMER_MAX_LENGTH, customerChoices } from '@/lib/meetingTitle'

interface Props {
  customer: string
  /** 지금까지 쓴 고객 이름, 최근 순 */
  known: string[]
  onSelect: (customer: string) => void
}

/** 제목 앞에 붙일 고객을 고른다. 전에 쓴 이름을 다시 쓰게 해 같은 고객의 회의가 갈라지지 않게 한다. */
export default function CustomerPicker({ customer, known, onSelect }: Props) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const choices = useMemo(() => customerChoices(known, query), [known, query])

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
    if (name !== customer) onSelect(name)
    close()
  }

  const label = customer ? `고객 바꾸기: ${customer}` : '고객 선택'

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        title={label}
        onClick={() => {
          setQuery('')
          setActive(0)
          setOpen(!open)
        }}
        className="ui-button min-h-8 gap-1 px-2 py-1 text-xs text-muted"
      >
        {!customer && <Icon name="plus" className="h-3.5 w-3.5" />}
        <span>고객</span>
        {customer && <Icon name="chevronDown" className="h-3.5 w-3.5" />}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="고객 선택"
          className="ui-surface fixed inset-x-3 top-auto z-50 mt-1 p-2 shadow-lg sm:absolute sm:inset-x-auto sm:left-0 sm:w-72"
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
            event.preventDefault()
            event.stopPropagation()
            close()
          }}
        >
          <input
            ref={inputRef}
            role="combobox"
            aria-label="고객 이름"
            aria-expanded
            aria-controls={`${id}-list`}
            aria-activedescendant={choices[active] ? `${id}-${active}` : undefined}
            aria-autocomplete="list"
            autoComplete="off"
            placeholder="고객 이름 검색 또는 입력"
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
            className="mt-1 max-h-60 overflow-y-auto"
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
                  <Icon name="check" className="h-3.5 w-3.5 text-accent-700 dark:text-accent-300" />
                )}
              </li>
            ))}
          </ul>
          {!choices.length && (
            <p className="px-2 py-2 text-xs text-muted">
              고객 이름을 적으면 제목 앞에 붙고, 다음부터는 여기서 고를 수 있습니다.
            </p>
          )}
          {customer && (
            <button
              type="button"
              onClick={() => select('')}
              className="ui-button mt-1 w-full justify-start text-xs text-muted"
            >
              고객 지우기
            </button>
          )}
        </div>
      )}
    </div>
  )
}
