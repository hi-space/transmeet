import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeTranslationModel } from '../src/lib/translationModels.ts'

test('preserves either supported global profile when loading saved settings', () => {
  for (const model of ['global.anthropic.claude-haiku-5-5', 'global.openai.gpt-6-luna']) {
    assert.equal(normalizeTranslationModel(model), model)
  }
})

test('moves retired translation choices to the current default', () => {
  for (const model of [
    'us.amazon.nova-micro-v1:0',
    'global.amazon.nova-2-lite-v1:0',
    'global.anthropic.claude-haiku-4-5-20251001-v1:0',
  ]) {
    assert.equal(normalizeTranslationModel(model), 'global.openai.gpt-6-luna')
  }
})

test('rejects malformed and non-global model identifiers', () => {
  for (const model of [null, undefined, '', 12, {}, [], '__proto__', 'openai.gpt-6-luna']) {
    assert.equal(normalizeTranslationModel(model), 'global.openai.gpt-6-luna')
  }
})

test('the server accepts exactly the translation models offered in settings', async () => {
  const { readFileSync } = await import('node:fs')
  const { TRANSLATION_MODELS } = await import('../src/lib/translationModels.ts')
  const offered = TRANSLATION_MODELS.map((model) => model.id).sort()
  const listed = (path, name) => {
    const body = readFileSync(new URL(path, import.meta.url), 'utf8').match(
      new RegExp(name + '\\s*=[^\\n]*')
    )[0]
    return [...body.matchAll(/['"]([\w.:-]+)['"]/g)].map((m) => m[1]).sort()
  }
  assert.deepEqual(listed('../infra/lambda/tts/index.ts', 'TRANSLATION_MODEL_IDS'), offered)
  assert.deepEqual(listed('../backend/app/ws_handler.py', 'CLIENT_MODEL_IDS'), offered)
})
