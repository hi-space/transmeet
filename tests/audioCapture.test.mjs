import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

test('capture monitor reports interruptions, resumes on return, and removes listeners', async () => {
  const document = Object.assign(new EventTarget(), { visibilityState: 'hidden' })
  const window = new EventTarget()
  const oldDocument = globalThis.document
  const oldWindow = globalThis.window
  globalThis.document = document
  globalThis.window = window
  try {
    const { monitorCapture } = loadTypeScript('src/lib/audioLifecycle.ts')
    let resumes = 0
    const context = Object.assign(new EventTarget(), {
      state: 'running',
      async resume() {
        resumes++
        this.state = 'running'
        this.dispatchEvent(new Event('statechange'))
      },
    })
    const track = Object.assign(new EventTarget(), { readyState: 'live', muted: false })
    const updates = []
    const stop = monitorCapture(context, [{ getAudioTracks: () => [track] }], (value) =>
      updates.push(value)
    )
    track.muted = true
    context.state = 'suspended'
    context.dispatchEvent(new Event('statechange'))
    assert.equal(updates.at(-1), 'interrupted')
    assert.equal(resumes, 0)
    document.visibilityState = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    assert.equal(resumes, 0, 'A browser-muted microphone is not usable yet')
    track.muted = false
    track.dispatchEvent(new Event('unmute'))
    await Promise.resolve()
    assert.equal(resumes, 1)
    assert.equal(updates.at(-1), null)
    track.muted = true
    track.dispatchEvent(new Event('mute'))
    assert.equal(updates.at(-1), 'interrupted')
    track.readyState = 'ended'
    track.dispatchEvent(new Event('ended'))
    assert.equal(updates.at(-1), 'ended')
    stop()
    const count = updates.length
    document.dispatchEvent(new Event('visibilitychange'))
    context.dispatchEvent(new Event('statechange'))
    assert.equal(updates.length, count)
  } finally {
    globalThis.document = oldDocument
    globalThis.window = oldWindow
  }
})

test('active microphone resumes audio processing while the page is still hidden', async () => {
  const previous = { document: globalThis.document, window: globalThis.window }
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'hidden' })
  globalThis.window = new EventTarget()
  let stop = () => {}
  try {
    const { monitorCapture } = loadTypeScript('src/lib/audioLifecycle.ts')
    let resumes = 0
    const context = Object.assign(new EventTarget(), {
      state: 'running',
      async resume() {
        resumes++
        this.state = 'running'
        this.dispatchEvent(new Event('statechange'))
      },
    })
    const track = Object.assign(new EventTarget(), {
      readyState: 'live',
      enabled: true,
      muted: false,
    })
    const updates = []
    stop = monitorCapture(context, [{ getAudioTracks: () => [track] }], (value) =>
      updates.push(value)
    )
    document.dispatchEvent(new Event('visibilitychange'))
    assert.equal(resumes, 0, 'Hiding a running capture must not restart it')
    context.state = 'suspended'
    context.dispatchEvent(new Event('statechange'))
    await new Promise(setImmediate)
    assert.equal(resumes, 1)
    assert.equal(document.visibilityState, 'hidden')
    assert.equal(context.state, 'running')
    assert.equal(updates.at(-1), null)
  } finally {
    stop()
    globalThis.document = previous.document
    globalThis.window = previous.window
  }
})

test('a denied resume does not loop; returning to the page permits another attempt', async () => {
  const previous = { document: globalThis.document, window: globalThis.window }
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'hidden' })
  globalThis.window = new EventTarget()
  let stop = () => {}
  try {
    const { monitorCapture } = loadTypeScript('src/lib/audioLifecycle.ts')
    let resumes = 0
    const context = Object.assign(new EventTarget(), {
      state: 'suspended',
      async resume() {
        resumes++
        throw new Error('Background resume denied')
      },
    })
    const track = Object.assign(new EventTarget(), {
      readyState: 'live',
      enabled: true,
      muted: false,
    })
    stop = monitorCapture(context, [{ getAudioTracks: () => [track] }], () => {})
    await new Promise(setImmediate)
    assert.equal(resumes, 1)
    for (let i = 0; i < 3; i++) {
      context.dispatchEvent(new Event('statechange'))
      await new Promise(setImmediate)
    }
    assert.equal(resumes, 1)
    document.visibilityState = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await new Promise(setImmediate)
    assert.equal(resumes, 2)
    stop()
    window.dispatchEvent(new Event('focus'))
    await new Promise(setImmediate)
    assert.equal(resumes, 2)
  } finally {
    stop()
    globalThis.document = previous.document
    globalThis.window = previous.window
  }
})

test('capture session type is restored, without overwriting another owner', () => {
  const { configureCaptureSession } = loadTypeScript('src/lib/audioLifecycle.ts')
  const session = { type: 'auto' }
  const restore = configureCaptureSession({ audioSession: session })
  assert.equal(session.type, 'play-and-record')
  restore()
  assert.equal(session.type, 'auto')
  const restoreAgain = configureCaptureSession({ audioSession: session })
  session.type = 'playback'
  restoreAgain()
  assert.equal(session.type, 'playback')
  assert.doesNotThrow(() => configureCaptureSession({})())
})
