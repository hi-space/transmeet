import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  DEFAULT_PAGE_STYLE,
  isPageStyle,
  normalizePageStyle,
  PAGE_STYLES,
  pageStyleLabel,
} from '../src/lib/pageStyles.ts'

test('unknown and retired page styles fall back to the technical page', () => {
  assert.equal(DEFAULT_PAGE_STYLE, 'visual')
  for (const value of [undefined, null, 'detailed', 3])
    assert.equal(normalizePageStyle(value), 'visual')
  assert.equal(normalizePageStyle('business'), 'business')
  assert.equal(normalizePageStyle(undefined, 'business'), 'business')
  assert.equal(normalizePageStyle('visual', 'business'), 'visual')
  assert.equal(isPageStyle('visual-brief'), false)
  assert.equal(pageStyleLabel('business'), '비즈니스 미팅')
})

test('the web app and the backend offer the same styles', () => {
  const backend = readFileSync(new URL('../backend/app/page_agent.py', import.meta.url), 'utf8')
  const line = backend.match(/^PAGE_STYLES = \((.*)\)$/m)[1]
  assert.deepEqual(
    [...line.matchAll(/"([^"]+)"/g)].map((m) => m[1]),
    PAGE_STYLES.map((s) => s.value)
  )
})
