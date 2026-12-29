'use client'

import { useEffect, useMemo, useState } from 'react'
import type { Meeting } from '@/types/meeting'
import type { NotionExportContent } from '@/types/notion'
import { htmlToMarkdown } from '@/lib/htmlToMarkdown'
import { api } from '@/lib/api'
import {
  buildMeetingMarkdown,
  exportFileName,
  meetingLabel,
  saveMarkdown,
  transcriptMarkdown,
} from '@/lib/meetingExport'
import { spokenMessages } from '@/lib/notes'
import { scheduleExcerpt } from '@/lib/scheduleExcerpt'
import NotionExport from '@/components/NotionExport'
import Dialog from '@/components/ui/Dialog'
import Icon from '@/components/ui/Icon'
import Switch from '@/components/ui/Switch'

export type ExportMode = 'all' | 'notion' | 'markdown'

interface Props {
  mode: ExportMode
  onNotionConnectionChange: () => void
  meeting: Meeting
  onClose: () => void
}

/** 요약·회의록·대화를 Markdown 파일이나 Notion 에 저장한다. */
export default function ExportDialog({ meeting, mode, onNotionConnectionChange, onClose }: Props) {
  const meetingPage = meeting.page
  const pageUrl = meetingPage?.fullUrl ?? meetingPage?.url // 간결판이 아니라 전체 내용을 저장한다
  const [includeTranscript, setIncludeTranscript] = useState(false)
  const hasSummary = !!meeting.summary?.trim()
  const [notionPreference, setNotionPreference] = useState<NotionExportContent>()
  const notionContent = notionPreference ?? (!hasSummary && pageUrl ? 'minutes' : 'summary')
  const exportPageUrl = mode !== 'notion' || notionContent !== 'summary' ? pageUrl : undefined
  // 저장 창은 클릭 직후에만 열 수 있어(사용자 제스처) 페이지는 미리 받아 둔다
  const [loadedPage, setPage] = useState<{ url: string; text?: string; failed?: boolean }>()
  const page = loadedPage?.url === exportPageUrl ? loadedPage : undefined
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!exportPageUrl || !meetingPage) return
    const controller = new AbortController()
    api.meetings
      .pageHtml(meeting.id, meetingPage, 'full', controller.signal)
      .then((html) => {
        if (!controller.signal.aborted) setPage({ url: exportPageUrl, text: htmlToMarkdown(html) })
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        console.error('Failed to load page for export:', cause)
        setPage({ url: exportPageUrl, failed: true })
      })
    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 주소가 같으면 같은 회의록이다
  }, [exportPageUrl, meeting.id])

  const pageLoading = !!exportPageUrl && page?.text === undefined && !page?.failed
  const excerpt = useMemo(
    () =>
      scheduleExcerpt(
        spokenMessages(meeting.messages)
          .map((m) => m.original)
          .join('\n')
      ),
    [meeting.messages]
  )
  const hasTranscript = meeting.messages.length > 0
  const empty = !meeting.summary?.trim() && !page?.text && !(includeTranscript && hasTranscript)
  function notionContentNotice() {
    if (!hasSummary && !pageUrl && includeTranscript && hasTranscript) return
    if (notionContent === 'summary') return hasSummary ? undefined : '아직 생성된 요약이 없어요.'
    if (!pageUrl) return '아직 생성된 회의록이 없어요.'
    if (pageLoading) return '회의록을 불러오는 중…'
    if (!page?.text?.trim()) return '회의록 본문을 불러오지 못했어요. 창을 다시 열어 시도해 주세요.'
  }
  const transcriptOption = (
    <div className="flex items-center justify-between gap-3 text-sm">
      <span className="text-ink">대화 전체</span>
      {hasTranscript ? (
        <Switch
          label="대화 전체 포함"
          checked={includeTranscript}
          onChange={setIncludeTranscript}
        />
      ) : (
        <span className="text-xs text-muted">없음</span>
      )}
    </div>
  )

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      const markdown = buildMeetingMarkdown({
        meeting,
        pageMarkdown: page?.text,
        includeTranscript,
      })
      if (await saveMarkdown(exportFileName(meeting), markdown)) onClose()
    } catch (cause) {
      console.error('Failed to export meeting:', cause)
      setError('파일을 저장하지 못했습니다. 다시 시도해 주세요.')
    } finally {
      setSaving(false)
    }
  }

  const rows = [
    { label: '요약', state: meeting.summary?.trim() ? '포함' : '없음' },
    {
      label: '회의록',
      state: !pageUrl
        ? '없음'
        : pageLoading
          ? '불러오는 중…'
          : page?.failed
            ? '불러오지 못해 링크만 포함'
            : '포함',
    },
  ]

  return (
    <Dialog labelledBy="export-title" onClose={onClose}>
      <div className="ui-panel-header">
        <h2 id="export-title" className="text-sm font-semibold text-ink">
          {mode === 'notion' ? 'Notion에 저장' : '회의록 내보내기'}
        </h2>
        <button type="button" className="ui-icon-button" aria-label="닫기" onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <div className="scrollbar-thin min-h-0 space-y-4 overflow-y-auto p-4">
        {mode !== 'notion' && (
          <dl className="space-y-2 text-sm">
            {rows.map((row) => (
              <div key={row.label} className="flex items-center justify-between gap-3">
                <dt className="text-ink">{row.label}</dt>
                <dd className="text-xs text-muted">{row.state}</dd>
              </div>
            ))}
          </dl>
        )}
        {mode !== 'notion' && transcriptOption}
        {error && (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
        {mode !== 'notion' && (
          <button
            type="button"
            className="ui-button ui-button-primary min-h-11 w-full"
            disabled={saving || pageLoading || empty}
            onClick={save}
          >
            <Icon name="download" className="h-4 w-4" />
            Markdown 파일로 저장
          </button>
        )}
        {mode !== 'markdown' && process.env.NEXT_PUBLIC_API_ENDPOINT && (
          <NotionExport
            key={meeting.id}
            meetingId={meeting.id}
            onConnectionChange={onNotionConnectionChange}
            scheduleExcerpt={excerpt}
            selectedContent={notionContent}
            onContentChange={setNotionPreference}
            contentNotice={notionContentNotice()}
            content={() => ({
              label: meetingLabel(meeting),
              markdown: buildMeetingMarkdown({
                meeting,
                pageMarkdown: page?.text,
                includeTranscript: false,
                omitTitle: true,
                content: notionContent,
              }),
              transcript: includeTranscript ? transcriptMarkdown(meeting.messages) : undefined,
            })}
          >
            {mode === 'notion' && transcriptOption}
          </NotionExport>
        )}
      </div>
    </Dialog>
  )
}
