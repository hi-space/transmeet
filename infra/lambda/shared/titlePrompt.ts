import type { ConverseCommandInput, ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime'
import definitions from '../../../backend/app/title_prompt.json'

// 회의 제목 자동 생성. backend/app/title_prompt.py 와 같은 JSON 정의·규칙을 쓴다.

// 기본 날짜·시간 형식
const TIMESTAMP = /^\d{4}\. \d{1,2}\. \d{1,2}\. (?:오전|오후) \d{1,2}:\d{2}:\d{2}$/
const LABEL = /^\s*(\[[^\[\]]+\])\s*/

/** 날짜형 기본 제목이거나 `[고객]` 만 적힌 제목. 그 밖에는 사용자가 정한 제목이라 두고 본다. */
export const needsTitle = (title: string) =>
  title.startsWith('Meeting ') ||
  TIMESTAMP.test(title) ||
  (LABEL.test(title) && !title.replace(LABEL, ''))

const labelOf = (title: string) => LABEL.exec(title)?.[1] ?? ''

// 첫머리는 인사와 마이크 점검이 대부분이라, 긴 회의는 처음부터 끝까지 고르게 뽑는다.
function sample(text: string) {
  const { sampleWindows: windows, sampleChars: size } = definitions
  if (text.length <= windows * size) return text
  return Array.from({ length: windows }, (_, i) => {
    const at = Math.floor((i * (text.length - size)) / (windows - 1))
    return text.slice(at, at + size)
  }).join('\n…\n')
}

export function titleRequest(
  currentTitle: string,
  lines: string[]
): Omit<ConverseCommandInput, 'modelId'> {
  const label = labelOf(currentTitle)
  const head = label ? `<label>${label}</label>\n\n` : ''
  return {
    system: [{ text: definitions.systemPrompt.join('\n') }],
    messages: [
      {
        role: 'user',
        content: [{ text: `${head}<transcript>\n${sample(lines.join('\n'))}\n</transcript>` }],
      },
    ],
    toolConfig: {
      tools: [{ toolSpec: definitions.tool }],
      toolChoice: { tool: { name: definitions.tool.name } },
    },
    inferenceConfig: { maxTokens: definitions.maxTokens },
    // 생각이 켜져 있으면 토큰을 생각에 다 써서 제목이 비는 경우가 있다.
    additionalModelRequestFields: { thinking: { type: 'disabled' } },
  }
}

/** 새 제목. 모델이 안건을 알 수 없다고 했거나 제목답지 않으면 빈 문자열 — 기존 제목을 둔다. */
export function titleFromResponse(
  currentTitle: string,
  response: Pick<ConverseCommandOutput, 'output'>
): string {
  const input = response.output?.message?.content?.find((block) => block.toolUse)?.toolUse?.input
  const raw = (input as { topic?: unknown } | undefined)?.topic
  if (typeof raw !== 'string') return ''
  const topic = raw
    .split(/\s+/)
    .join(' ')
    .replace(/^[\s"'“”*]+|[\s"'“”*]+$/g, '')
  if (!topic || topic.length > definitions.maxTopicChars) return ''
  return [labelOf(currentTitle), topic].filter(Boolean).join(' ')
}
