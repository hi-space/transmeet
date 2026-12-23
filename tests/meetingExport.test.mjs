import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

const {
  buildMeetingMarkdown,
  exportFileName,
  meetingLabel,
  nestHeadings,
  saveMarkdown,
  transcriptMarkdown,
} = loadTypeScript('src/lib/meetingExport.ts')
const message = (over) => ({
  id: 'x',
  speaker: 'speaker1',
  original: '',
  translation: '',
  timestamp: '2026-12-23T10:05:00',
  ...over,
})
const meeting = {
  title: '주간 회의',
  startedAt: '2026-12-23T10:00:00',
  summary: '# 결론\n\n- 출시 연기\n\n## 배경\n\n```\n# 코드 주석\n```',
  page: { pageId: 'p', url: 'https://example.com/p/1', generatedAt: '' },
  messages: [
    message({ original: 'We ship Friday.', translation: '금요일에 출시합니다.' }),
    message({ speaker: 'me', original: '메모', translation: '메모' }),
    message({ original: ' ', translation: '' }),
  ],
}

test('summary, page and transcript share one heading structure', () => {
  const text = buildMeetingMarkdown({
    meeting,
    pageMarkdown: '# 주간 회의\n\n## 결정',
    includeTranscript: true,
  })
  assert.equal(
    text,
    `# 주간 회의

- 일시: 2026-12-23 10:00
- 회의 페이지: https://example.com/p/1

## 요약

### 결론

- 출시 연기

#### 배경

\`\`\`
# 코드 주석
\`\`\`

## 회의 페이지

### 주간 회의

#### 결정

## 대화

- **10:05** We ship Friday.
  금요일에 출시합니다.
- **10:05 · 내 메모** 메모
`
  )
})

test('the transcript is left out unless requested', () => {
  const text = buildMeetingMarkdown({ meeting, includeTranscript: false })
  assert.doesNotMatch(text, /## 대화|We ship Friday/)
  assert.doesNotMatch(text, /## 회의 페이지/)
})

test('headings already deep enough are kept', () => {
  assert.equal(nestHeadings('### a\n#### b'), '### a\n#### b')
  assert.equal(nestHeadings('본문 #태그'), '본문 #태그')
})

test('file names are safe on every OS', () => {
  assert.equal(
    exportFileName({ title: 'A/B: "검토"?.', startedAt: '2026-12-23T10:00:00' }),
    '2026-12-23 A B 검토.md'
  )
  assert.equal(exportFileName({ title: '???', startedAt: 'bad' }), '회의.md')
})

test('choosing a location writes there, and cancelling saves nothing', async () => {
  const written = []
  globalThis.window = {
    showSaveFilePicker: async ({ suggestedName }) => ({
      createWritable: async () => ({
        write: async (data) => written.push([suggestedName, data]),
        close: async () => {},
      }),
    }),
  }
  assert.equal(await saveMarkdown('a.md', '# a'), true)
  assert.deepEqual(written, [['a.md', '# a']])
  window.showSaveFilePicker = async () => {
    throw Object.assign(new Error(), { name: 'AbortError' })
  }
  assert.equal(await saveMarkdown('a.md', '# a'), false)
  delete globalThis.window
})

test('Notion gets the body without the title, and the transcript separately', () => {
  const body = buildMeetingMarkdown({ meeting, includeTranscript: false, omitTitle: true })
  assert.ok(body.startsWith('- 일시: 2026-12-23 10:00'))
  assert.equal(meetingLabel({ ...meeting, title: ' 주간\n회의 ' }), '2026-12-23 주간 회의')
  assert.equal(
    transcriptMarkdown(meeting.messages),
    '- **10:05** We ship Friday.\n  금요일에 출시합니다.\n- **10:05 · 내 메모** 메모'
  )
})
