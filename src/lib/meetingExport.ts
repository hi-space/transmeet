import { isPageShared } from '@/lib/pageHtml'
import type { Meeting, Message } from '@/types/meeting'
import type { NotionExportContent } from '@/types/notion'

/** 회의 하나를 Markdown 문서로 만든다. 요약·회의록·대화가 같은 형식으로 들어간다. */
export interface MeetingExportOptions {
  meeting: Pick<Meeting, 'title' | 'startedAt' | 'summary' | 'messages' | 'page'>
  pageMarkdown?: string
  includeTranscript: boolean
  /** 제목을 따로 쓰는 곳(Notion 토글·페이지 제목)에 넣을 때 */
  omitTitle?: boolean
  content?: NotionExportContent
}

const pad = (value: number) => String(value).padStart(2, '0')

function dateParts(iso: string): { date: string; time: string } | null {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  return {
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
  }
}

/** 본문의 제목을 문서 구조(H1 회의 제목 > H2 섹션) 아래로 내린다. 코드 블록은 건드리지 않는다. */
export function nestHeadings(markdown: string, minLevel = 3): string {
  const lines = markdown.trim().split('\n')
  const isFence = (line: string) => /^\s*(```|~~~)/.test(line)
  let fenced = false
  let top = 7
  for (const line of lines) {
    if (isFence(line)) fenced = !fenced
    const match = !fenced && /^(#{1,6})\s/.exec(line)
    if (match) top = Math.min(top, match[1].length)
  }
  const shift = Math.max(0, minLevel - top)
  fenced = false
  return lines
    .map((line) => {
      if (isFence(line)) fenced = !fenced
      if (fenced) return line
      return line.replace(/^(#{1,6})(?=\s)/, (marks) =>
        '#'.repeat(Math.min(6, marks.length + shift))
      )
    })
    .join('\n')
}

export function transcriptMarkdown(messages: Message[]): string {
  const speakers = new Set(messages.filter((m) => m.speaker !== 'me').map((m) => m.speaker))
  return messages
    .filter((message) => message.original.trim() || message.translation.trim())
    .map((message) => {
      const time = dateParts(message.timestamp)?.time
      const speaker =
        message.speaker === 'me'
          ? '메모'
          : speakers.size > 1
            ? `화자 ${message.speaker.replace('speaker', '')}`
            : ''
      const label = [time, speaker].filter(Boolean).join(' · ')
      const original = message.original.trim().replace(/\s*\n\s*/g, ' ')
      const translation = message.translation.trim().replace(/\s*\n\s*/g, ' ')
      const text = original || translation
      const second = original && translation && translation !== original ? `\n  ${translation}` : ''
      return `- ${label ? `**${label}** ` : ''}${text}${second}`
    })
    .join('\n')
}

export function buildMeetingMarkdown({
  meeting,
  pageMarkdown,
  includeTranscript,
  omitTitle,
  content,
}: MeetingExportOptions): string {
  const started = dateParts(meeting.startedAt)
  const title = meeting.title.trim() || '제목 없는 회의'
  const info = [
    started && `- 일시: ${started.date} ${started.time}`,
    meeting.page?.url && isPageShared(meeting.page) && `- 회의록: ${meeting.page.url}`,
  ].filter(Boolean)
  const sections: string[] = omitTitle ? [] : [`# ${title}`]
  if (info.length) sections.push(info.join('\n'))
  if (content !== 'minutes' && meeting.summary?.trim())
    sections.push(`## 요약\n\n${nestHeadings(meeting.summary)}`)
  if (content !== 'summary' && pageMarkdown?.trim())
    sections.push(`## 회의록\n\n${nestHeadings(pageMarkdown)}`)
  if (includeTranscript) {
    const transcript = transcriptMarkdown(meeting.messages)
    if (transcript) sections.push(`## 대화\n\n${transcript}`)
  }
  return `${sections.join('\n\n')}\n`
}

/** 저장한 곳에서 회의를 알아볼 이름: `2026-12-23 주간 회의` */
export function meetingLabel(meeting: Pick<Meeting, 'title' | 'startedAt'>): string {
  const title = meeting.title.replace(/\s+/g, ' ').trim().slice(0, 200)
  return [dateParts(meeting.startedAt)?.date, title || '제목 없는 회의'].filter(Boolean).join(' ')
}

/** 운영체제가 받지 않는 글자를 뺀 파일 이름: `2026-12-23 주간 회의.md` */
export function exportFileName(meeting: Pick<Meeting, 'title' | 'startedAt'>): string {
  const title = meeting.title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .replace(/[. ]+$/, '')
  const date = dateParts(meeting.startedAt)?.date
  return `${[date, title || '회의'].filter(Boolean).join(' ')}.md`
}

type SavePicker = (options: {
  suggestedName: string
  types: { description: string; accept: Record<string, string[]> }[]
}) => Promise<{
  createWritable: () => Promise<{
    write: (data: string) => Promise<void>
    close: () => Promise<void>
  }>
}>

/** 저장 위치를 고를 수 있으면 고르게 하고, 아니면 다운로드 폴더에 받는다. 취소하면 false. */
export async function saveMarkdown(fileName: string, markdown: string): Promise<boolean> {
  const picker = (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker
  if (picker) {
    try {
      const handle = await picker.call(window, {
        suggestedName: fileName,
        types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md'] } }],
      })
      const writable = await handle.createWritable()
      await writable.write(markdown)
      await writable.close()
      return true
    } catch (error) {
      const name = (error as { name?: string })?.name
      if (name === 'AbortError') return false
      // 정책으로 막힌 브라우저(iframe·기업 설정)는 일반 다운로드로 대신한다
      if (name !== 'SecurityError' && name !== 'NotAllowedError') throw error
    }
  }
  const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  return true
}
