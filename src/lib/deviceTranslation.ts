// Bergamot's worker and Mozilla's pinned, memory-optimised EN/KO models run on this device.
import models from './deviceTranslationModels.json'

import type { DeviceModel } from './localTranslationModels'

type Language = 'ko' | 'en'
type ModelFile = { file: string; integrity: string }
const modelHost =
  'https://storage.googleapis.com/download/storage/v1/b/moz-fx-translations-data--303e-prod-translations-data/o/'

// Store the verified compressed bytes in origin-owned IndexedDB. Some WebKit
// profiles discard CacheStorage entries on navigation, even within one session.
let modelDatabase: Promise<IDBDatabase | undefined> | undefined

function openModelDatabase() {
  if (!modelDatabase) {
    modelDatabase = new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('transmeet-device-models', 1)
      open.onupgradeneeded = () => open.result.createObjectStore('files')
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => reject(open.error)
    }).catch(() => undefined)
  }
  return modelDatabase
}

function readCachedFile(db: IDBDatabase, key: string) {
  return new Promise<ArrayBuffer | undefined>((resolve, reject) => {
    const read = db.transaction('files').objectStore('files').get(key)
    read.onsuccess = () => resolve(read.result)
    read.onerror = () => reject(read.error)
  })
}

function cacheFile(db: IDBDatabase, key: string, bytes: ArrayBuffer) {
  return new Promise<void>((resolve, reject) => {
    const write = db.transaction('files', 'readwrite')
    write.oncomplete = () => resolve()
    write.onabort = () => reject(write.error)
    write.objectStore('files').put(bytes, key)
  })
}

const packKeys = Object.values(models).flatMap(({ files }) =>
  Object.values(files).map((file) => file.integrity)
)

// 답변란은 한→영만 쓴다. 예전에 받은 영→한은 삭제할 때 함께 지운다
const replyPackKeys = Object.values(models['ko-en'].files).map((file) => file.integrity)

async function isPackStored() {
  const db = await openModelDatabase()
  if (!db) return false
  const count = await new Promise<number>((resolve, reject) => {
    const read = db.transaction('files').objectStore('files').getAllKeys()
    read.onsuccess = () => resolve(replyPackKeys.filter((key) => read.result.includes(key)).length)
    read.onerror = () => reject(read.error)
  })
  return count === replyPackKeys.length
}

async function removePack() {
  engine?.close()
  const db = await openModelDatabase()
  if (!db) return
  await new Promise<void>((resolve, reject) => {
    const write = db.transaction('files', 'readwrite')
    write.oncomplete = () => resolve()
    write.onabort = () => reject(write.error)
    packKeys.forEach((key) => write.objectStore('files').delete(key))
  })
}

async function readModelFile(folder: string, file: ModelFile) {
  const db = await openModelDatabase()
  let bytes = db && (await readCachedFile(db, file.integrity).catch(() => undefined))
  if (!bytes) {
    const url = modelHost + encodeURIComponent(folder + '/' + file.file) + '?alt=media'
    const response = await fetch(url, {
      credentials: 'omit',
      integrity: file.integrity,
      signal: AbortSignal.timeout(120000),
    })
    if (!response.ok) throw new Error('언어팩을 다운로드하지 못했습니다.')
    bytes = await response.arrayBuffer()
    // With a full disk the verified in-memory pack still works for this meeting.
    if (db) await cacheFile(db, file.integrity, bytes).catch(() => {})
  }
  const inflated = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Response(inflated).arrayBuffer()
}

class DeviceTranslator {
  private worker = new Worker('/device-mt/0.4.9/translator-worker.js')
  private serial = 0
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  private languages = new Map<Language, Promise<void>>()
  private ready: Promise<unknown>

  constructor() {
    this.worker.onmessage = ({ data }) => {
      const request = this.pending.get(data.id)
      if (!request) return
      this.pending.delete(data.id)
      if (data.error) request.reject(new Error(data.error.message))
      else request.resolve(data.result)
    }
    this.worker.onerror = () => this.close()
    this.ready = this.call('initialize', [{ cacheSize: 0 }])
  }

  close() {
    this.worker.terminate()
    this.pending.forEach((request) => request.reject(new Error('기기 번역 엔진이 종료되었습니다.')))
    this.pending.clear()
    if (engine === this) engine = undefined
  }

  private call(name: string, args: unknown[], transfer: ArrayBuffer[] = []) {
    const id = ++this.serial
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => this.close(), 30000)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.worker.postMessage({ id, name, args }, transfer)
    })
  }

  private async load(from: Language) {
    await this.ready
    const to = from === 'ko' ? 'en' : 'ko'
    const { folder, files } = models[from === 'ko' ? 'ko-en' : 'en-ko']
    const entries = await Promise.all(
      Object.entries(files).map(
        async ([name, file]) => [name, await readModelFile(folder, file)] as const
      )
    )
    const data = Object.fromEntries(entries)
    const vocabs = data.vocab ? [data.vocab] : [data.srcVocab, data.trgVocab]
    if (engine !== this) throw new Error('기기 번역이 중단되었습니다.')
    await this.call(
      'loadTranslationModel',
      [
        { from, to },
        { model: data.model, shortlist: data.lexicalShortlist, vocabs },
      ],
      Object.values(data)
    )
  }

  async translate(text: string, from: Language, to: Language) {
    if (!this.languages.has(from)) {
      this.languages.set(
        from,
        this.load(from).catch((error) => {
          this.languages.delete(from)
          throw error
        })
      )
    }
    await this.languages.get(from)
    const output = (await this.call('translate', [
      { models: [{ from, to }], texts: [{ text, html: false }] },
    ])) as { target: { text: string } }[]
    const translated = output[0]?.target.text.trim()
    if (!translated) throw new Error('기기 번역 결과가 비어 있습니다.')
    return translated
  }
}

let engine: DeviceTranslator | undefined

export function supportsDeviceTranslation() {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    typeof Worker !== 'undefined' &&
    typeof WebAssembly !== 'undefined' &&
    typeof DecompressionStream !== 'undefined' &&
    typeof AbortSignal.timeout === 'function'
  )
}

const modulePath = '/guide/local-translation/generative.js?v=kanana-1'
type GenerativeRuntime = typeof import('../../public/guide/local-translation/generative')
let generative: Promise<GenerativeRuntime> | undefined
function getGenerative(): Promise<GenerativeRuntime> {
  generative ??= import(/* webpackIgnore: true */ modulePath).catch((error) => {
    generative = undefined
    throw error
  })
  return generative!
}

// 브라우저 내장 번역(데스크톱 Chrome·Edge). 언어팩은 브라우저가 받아 관리하므로 앱에서 지울 수 없다
interface BrowserTranslator {
  translate(text: string): Promise<string>
  destroy(): void
}
interface BrowserTranslatorApi {
  availability(pair: object): Promise<string>
  create(options: object): Promise<BrowserTranslator>
}
const replyPair = { sourceLanguage: 'ko', targetLanguage: 'en' }
let browserTranslator: Promise<BrowserTranslator> | undefined

function browserTranslatorApi() {
  return (globalThis as { Translator?: BrowserTranslatorApi }).Translator
}

export function supportsBrowserTranslation() {
  return browserTranslatorApi() !== undefined
}

/** 언어팩을 처음 받을 때는 클릭 직후여야 하므로, 부르기 전에 다른 작업을 기다리지 않는다 */
function openBrowserTranslator(options?: {
  signal?: AbortSignal
  onProgress?: (percent: number) => void
}) {
  if (!browserTranslator) {
    const api = browserTranslatorApi()
    if (!api) return Promise.reject(new Error('이 브라우저에는 내장 번역이 없습니다.'))
    const opening = api.create({
      ...replyPair,
      signal: options?.signal,
      monitor(target: EventTarget) {
        target.addEventListener('downloadprogress', (event) =>
          options?.onProgress?.(Math.round((event as ProgressEvent).loaded * 100))
        )
      },
    })
    browserTranslator = opening
    opening.catch(() => {
      if (browserTranslator === opening) browserTranslator = undefined
    })
  }
  return browserTranslator
}

export async function isDeviceModelStored(id: DeviceModel) {
  if (id === 'chrome')
    return (await browserTranslatorApi()?.availability(replyPair)) === 'available'
  if (id === 'bergamot') return isPackStored()
  return (await getGenerative()).isStored(id)
}

export async function removeDeviceModel(id: Exclude<DeviceModel, 'chrome'>) {
  if (id === 'bergamot') return removePack()
  await (await getGenerative()).remove(id)
}

export async function translateOnDevice(
  text: string,
  from: Language,
  to: Language,
  id: DeviceModel,
  signal?: AbortSignal
): Promise<string> {
  if (from === to || !text.trim()) return text
  if (!supportsDeviceTranslation())
    throw new Error('이 기기에서는 로컬 번역 엔진을 실행할 수 없습니다.')
  if (id === 'chrome') {
    const translated = (await (await openBrowserTranslator()).translate(text)).trim()
    if (!translated) throw new Error('기기 번역 결과가 비어 있습니다.')
    return translated
  }
  if (id !== 'bergamot') return (await getGenerative()).translate(id, text, from, to, signal)
  engine ??= new DeviceTranslator()
  return engine.translate(text, from, to)
}

export async function prepareDeviceTranslation(
  id: DeviceModel,
  options?: { download?: boolean; signal?: AbortSignal; onProgress?: (percent: number) => void }
) {
  if (id === 'chrome') await openBrowserTranslator(options)
  else if (id !== 'bergamot') return (await getGenerative()).prepare(id, options)
  await translateOnDevice('안녕하세요.', 'ko', 'en', id)
}

export function releaseDeviceTranslation(id: DeviceModel) {
  if (id === 'bergamot') engine?.close()
  else if (id === 'chrome') {
    void browserTranslator?.then((translator) => translator.destroy()).catch(() => {})
    browserTranslator = undefined
  } else if (generative) void generative.then((runtime) => runtime.release(id)).catch(() => {})
}
