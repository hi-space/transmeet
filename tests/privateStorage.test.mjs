import assert from 'node:assert/strict'
import test from 'node:test'
import { isPrivateRequest, clearPrivateRequests } from '../worker/privateRequests.mjs'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

const origin = 'https://app.example'
const api = 'https://api.example/prod'
const authRequest = new Request(api + '/meetings', { headers: { Authorization: 'test' } })
const pageRequest = new Request(origin + '/p/shared.html')
const recording = new Request('https://audio.example/a.mp3?X-Amz-Signature=test')
const shell = new Request(origin + '/_next/static/app.js')

test('private requests bypass runtime caching, while the static shell remains cacheable', () => {
  for (const request of [
    authRequest,
    pageRequest,
    recording,
    new Request(api, { cache: 'no-store' }),
  ]) {
    assert.equal(isPrivateRequest({ request, url: new URL(request.url) }), true)
  }
  assert.equal(isPrivateRequest({ request: shell, url: new URL(shell.url) }), false)
})

test('worker upgrades remove old private entries, including API keys without headers', async () => {
  const entries = {
    pages: [pageRequest, shell],
    'cross-origin': [new Request(api + '/me/email'), new Request('https://cdn.example/font')],
    'static-audio-assets': [recording],
    'unrelated-app': [new Request(api + '/me/email')],
  }
  const storage = {
    keys: async () => Object.keys(entries),
    open: async (name) => ({
      keys: async () => [...entries[name]],
      delete: async (request) => entries[name].splice(entries[name].indexOf(request), 1),
    }),
  }
  globalThis.self = { location: { origin } }
  try {
    await clearPrivateRequests(storage, api)
  } finally {
    delete globalThis.self
  }
  assert.deepEqual(entries.pages, [shell])
  assert.deepEqual(
    entries['cross-origin'].map((r) => r.url),
    ['https://cdn.example/font']
  )
  assert.equal(entries['static-audio-assets'].length, 0)
  assert.equal(entries['unrelated-app'].length, 1)
})

test('translation history survives reopening by its owner and is removed on account change', () => {
  const { readHistory, saveHistory } = loadTypeScript('src/lib/quickTranslateHistory.ts')
  const store = new Map()
  globalThis.localStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  }
  try {
    const records = [
      { id: 'one', sourceText: '회의 원문', targetText: 'Translation', audioData: 'audio' },
    ]
    saveHistory('alice', records)
    assert.deepEqual(readHistory('alice'), records)
    assert.deepEqual(readHistory('bob'), [])
    assert.equal(store.size, 0)
    store.set('transmeet-quick-translate-history', JSON.stringify(records))
    assert.deepEqual(readHistory('alice'), [])
    assert.equal(store.size, 0)
    saveHistory(null, records)
    assert.deepEqual(readHistory(null), records)
    saveHistory(null, [])
    assert.equal(store.size, 0)
  } finally {
    delete globalThis.localStorage
  }
})
