import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

test('speech synthesis uses the translated text blocks returned by Luna', async () => {
  class Command {
    constructor(input) {
      this.input = input
    }
  }
  let spoken
  const { handler } = loadTypeScript('infra/lambda/tts/index.ts', {
    '@aws-sdk/client-bedrock-runtime': {
      ConverseCommand: Command,
      BedrockRuntimeClient: class {
        async send() {
          return {
            output: {
              message: {
                content: [{ reasoningContent: {} }, { text: 'Friday ' }, { text: 'works.' }],
              },
            },
          }
        }
      },
    },
    '@aws-sdk/client-polly': {
      SynthesizeSpeechCommand: Command,
      OutputFormat: { MP3: 'mp3' },
      PollyClient: class {
        async send(command) {
          spoken = command.input.Text
          return { AudioStream: [Buffer.from('mp3')] }
        }
      },
    },
  })
  const response = await handler({
    body: JSON.stringify({ text: '금요일에 가능합니다.', modelId: 'global.openai.gpt-6-luna' }),
  })
  assert.equal(response.statusCode, 200)
  assert.equal(JSON.parse(response.body).translatedText, 'Friday works.')
  assert.equal(spoken, 'Friday works.')
})
