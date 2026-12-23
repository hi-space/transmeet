import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import ts from 'typescript'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../', import.meta.url))

// 기존 Node 테스트 러너에서 실제 TS/TSX 모듈과 @/ 경로를 실행한다.
function loadSource(relativePath) {
  const filename = path.join(root, relativePath)
  const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  })
  const localRequire = (specifier) => {
    if (specifier === '@/lib/cognito') {
      return {
        getIdToken: () => {
          throw new Error('These tests must not call authenticated APIs')
        },
      }
    }
    if (specifier.startsWith('@/')) {
      const target = `src/${specifier.slice(2)}`
      return loadSource(`${target}${existsSync(path.join(root, `${target}.ts`)) ? '.ts' : '.tsx'}`)
    }
    return require(specifier)
  }
  const exports = {}
  new Function('exports', 'require', outputText)(exports, localRequire)
  return exports
}

function message(speaker, index = 0) {
  return {
    id: `message-${index}`,
    speaker,
    original: `Utterance ${index}.`,
    translation: '',
    timestamp: `2026-10-28T10:00:0${index}.000Z`,
  }
}

test('loading a meeting preserves distinct speakers beyond two without merging their turns', () => {
  const { toMeeting } = loadSource('src/lib/api.ts')
  const speakers = ['speaker1', 'speaker3', 'speaker11', 'speaker3', 'me']
  const meeting = toMeeting({
    meetingId: 'meeting-1',
    title: 'Speaker test',
    createdAt: '2026-10-28T10:00:00.000Z',
    messages: speakers.map((speaker, index) => {
      const msg = message(speaker, index)
      return { ...msg, originalText: msg.original, translatedText: msg.translation }
    }),
  })

  assert.deepEqual(
    meeting.messages.map((msg) => msg.speaker),
    speakers
  )
  assert.deepEqual(
    meeting.messages.map((msg) => msg.original),
    speakers.map((_, i) => `Utterance ${i}.`)
  )
})

test('invalid saved speaker IDs still use the default speaker', () => {
  const { toMeeting } = loadSource('src/lib/api.ts')
  for (const speaker of [
    'speaker0',
    'speaker-1',
    'speaker1.5',
    'speaker01',
    'unknown',
    'constructor',
  ]) {
    const meeting = toMeeting({
      meetingId: 'meeting-1',
      title: '',
      createdAt: '',
      messages: [{ ...message(speaker), originalText: 'Keep this.', translatedText: '' }],
    })
    assert.equal(meeting.messages[0].speaker, 'speaker1')
  }
})

test('hydrating history discards transient STT completion identities', () => {
  const { toMeeting } = loadSource('src/lib/api.ts')
  const meeting = toMeeting({
    meetingId: 'meeting-1',
    title: '',
    createdAt: '',
    messages: [
      {
        ...message('speaker1'),
        originalText: 'Saved speech.',
        translatedText: '저장된 발언.',
        pendingSttMessageId: 'stale-client-only-id',
      },
    ],
  })
  assert.equal(meeting.messages[0].pendingSttMessageId, undefined)
  assert.equal(meeting.messages[0].original, 'Saved speech.')
})

test('voice cards show all recognized speakers and mark where notes were taken', () => {
  const VoiceArea = loadSource('src/components/VoiceArea.tsx').default
  const html = renderToStaticMarkup(
    React.createElement(VoiceArea, {
      messages: [
        message('speaker1'),
        message('speaker3', 1),
        message('speaker11', 2),
        message('me', 3),
      ],
      isRecording: false,
      isProcessing: false,
    })
  )

  assert.match(html, /화자 1</)
  assert.match(html, /화자 3</)
  assert.match(html, /화자 11</)
  assert.match(html, /Utterance 1\./)
  assert.match(html, /Utterance 2\./)
  // 메모는 발언 카드가 아니라 표식으로, 앞 발언 뒤에 놓인다
  assert.equal(html.match(/<article/g).length, 3)
  assert.match(html, /Utterance 2\.[\s\S]*note-marker[\s\S]*Utterance 3\./)
})

test('enlarged voice cards hide note text because the screen may be shown to others', () => {
  const VoiceArea = loadSource('src/components/VoiceArea.tsx').default
  const html = renderToStaticMarkup(
    React.createElement(VoiceArea, {
      messages: [message('speaker1'), message('me', 1)],
      isRecording: false,
      fontSize: 'lg',
    })
  )
  assert.match(html, /note-marker/)
  assert.doesNotMatch(html, /Utterance 1\./)
})

test('a single-speaker meeting hides the speaker label on voice cards', () => {
  // 실시간 STT 는 화자 분리를 하지 않아 모든 발언이 speaker1 이다 — 같은 라벨 반복은 정보가 없다.
  const VoiceArea = loadSource('src/components/VoiceArea.tsx').default
  const html = renderToStaticMarkup(
    React.createElement(VoiceArea, {
      messages: [message('speaker1'), message('speaker1', 1), message('me', 2)],
      isRecording: true,
      isProcessing: false,
      pendingTranscript: { messageId: 'partial', speaker: 'speaker1', text: 'Still talking' },
    })
  )

  assert.doesNotMatch(html, /화자 1/)
  assert.doesNotMatch(html, /voice-speaker-dot/)
  assert.match(html, /Utterance 1\./)
  assert.match(html, /Still talking/)
})

test('the pending transcript remains visible for a third speaker', () => {
  const VoiceArea = loadSource('src/components/VoiceArea.tsx').default
  const html = renderToStaticMarkup(
    React.createElement(VoiceArea, {
      messages: [message('speaker1')],
      isRecording: true,
      isProcessing: false,
      pendingTranscript: {
        messageId: 'partial',
        speaker: 'speaker3',
        text: 'Third speaker is speaking',
      },
    })
  )

  assert.match(html, /화자 3</)
  assert.match(html, /Third speaker is speaking/)
})

test('the shared chat view renders additional speakers without falling back to Speaker 1', () => {
  const ChatArea = loadSource('src/components/ChatArea.tsx').default
  const html = renderToStaticMarkup(
    React.createElement(ChatArea, {
      messages: [message('speaker3')],
      isRecording: true,
      isProcessing: false,
      pendingTranscript: { messageId: 'partial', speaker: 'speaker11', text: 'Next speaker' },
    })
  )

  assert.match(html, /Speaker 3/)
  assert.match(html, />S11</)
  assert.doesNotMatch(html, /Speaker 1</)
})
