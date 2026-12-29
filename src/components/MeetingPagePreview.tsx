'use client'

import { useMemo, useRef, useState } from 'react'
import { securePageHtml } from '@/lib/pageHtml'
import type { MeetingPage } from '@/types/meeting'

interface Props {
  page: MeetingPage
  brief: string
  full?: string
}

/** 회의록 미리보기. 본문의 스크립트는 sandbox 와 CSP 로 막고, 링크만 여기서 처리한다. */
export default function MeetingPagePreview({ page, brief, full }: Props) {
  const [showFull, setShowFull] = useState(false)
  const hashRef = useRef('')
  const html = useMemo(() => securePageHtml((showFull && full) || brief), [showFull, brief, full])

  const connectLinks = (frame: HTMLIFrameElement) => {
    const doc = frame.contentDocument
    if (!doc) return
    const target = hashRef.current && doc.getElementById(hashRef.current)
    hashRef.current = ''
    if (target) {
      for (
        let el = target.closest('details');
        el;
        el = el.parentElement?.closest('details') ?? null
      )
        el.open = true
      target.scrollIntoView()
    }
    doc.addEventListener('click', (event) => {
      const href = (event.target as Element | null)?.closest?.('a[href]')?.getAttribute('href')
      if (!href || href.startsWith('#')) return
      event.preventDefault()
      const [address, hash = ''] = href.split('#')
      if (address === page.url || (full && address === page.fullUrl)) {
        hashRef.current = decodeURIComponent(hash)
        setShowFull(address !== page.url)
      } else if (/^https?:\/\//i.test(href)) {
        window.open(href, '_blank', 'noopener,noreferrer')
      }
    })
  }

  return (
    <iframe
      key={showFull ? 'full' : 'brief'}
      title="회의록 미리보기"
      srcDoc={html}
      // allow-scripts 가 없어 본문의 스크립트는 돌지 않는다. same-origin 은 위에서 링크를 받기 위한 것이다.
      sandbox="allow-same-origin"
      onLoad={(event) => connectLinks(event.currentTarget)}
      className="min-h-0 w-full flex-1 border-0 bg-white"
    />
  )
}
