import { generativeModels, isIOS } from './models.js?v=kanana-1'

const assets = '/noprecache/local-runtime/4.1.0/'
let runtimePromise
let loadedId
let queue = Promise.resolve()

async function createRuntime() {
  const { Wllama, CacheManager } = await import(assets + 'index.min.js')
  const config = { allowOffline: true, suppressNativeLog: true }
  const paths = { default: assets + 'wllama.wasm' }
  let runtime
  try {
    runtime = new Wllama(paths, config)
    await runtime.modelManager.getModels()
  } catch {
    const { browserCache } = await import('./model-cache.js')
    runtime = new Wllama(paths, {
      ...config,
      cacheManager: new CacheManager([
        await browserCache(
          () => runtime.getWorkerResources().compat || Boolean(WebAssembly.Suspending)
        ),
      ]),
    })
  }
  runtime.setCompat({ wasm: assets + 'compat.wasm' })
  return runtime
}

function getRuntime() {
  runtimePromise ??= createRuntime().catch((error) => {
    runtimePromise = undefined
    throw error
  })
  return runtimePromise
}

// All mutations of the single inference worker must finish before another caller uses it.
/** @template T @param {() => Promise<T>} work @returns {Promise<T>} */
function inSequence(work) {
  const result = queue.then(work)
  queue = result.then(
    () => {},
    () => {}
  )
  return result
}

async function findStored(id) {
  const runtime = await getRuntime()
  const models = await runtime.modelManager.getModels()
  return models.find((model) => model.url === generativeModels[id].url)
}

export async function isStored(id) {
  return Boolean(await findStored(id))
}

async function openStored(id, model) {
  if (loadedId === id) return
  const runtime = await getRuntime()
  model ??= await findStored(id)
  if (!model) throw new Error('저장된 모델이 없습니다. 설정에서 다시 받아 주세요.')
  if (loadedId) {
    loadedId = undefined
    await runtime.exit()
  }
  try {
    const compact = id === 'translategemma' && isIOS()
    await runtime.loadModel(model, {
      n_ctx: compact ? 768 : 1024,
      n_batch: compact ? 32 : 128,
      n_threads: 1,
      n_gpu_layers: compact ? 16 : 0,
    })
    loadedId = id
  } catch (error) {
    await runtime.exit().catch(() => {})
    throw error
  }
}

export async function prepare(id, options = {}) {
  const { signal, onProgress, download = false } = options
  signal?.throwIfAborted()
  let model
  if (download) {
    const runtime = await getRuntime()
    model = await runtime.modelManager.getModelOrDownload(
      { url: generativeModels[id].url },
      {
        signal,
        progressCallback: ({ loaded, total }) => {
          if (total > 0) onProgress?.(Math.min(100, Math.floor((100 * loaded) / total)))
        },
      }
    )
    onProgress?.(100)
  }
  await inSequence(async () => {
    signal?.throwIfAborted()
    await openStored(id, model)
    if (signal?.aborted) {
      loadedId = undefined
      await (await getRuntime()).exit()
      signal.throwIfAborted()
    }
  })
}

export function release(id) {
  return inSequence(async () => {
    if (loadedId !== id) return
    loadedId = undefined
    await (await getRuntime()).exit()
  })
}

export function remove(id) {
  return inSequence(async () => {
    if (loadedId === id) {
      loadedId = undefined
      await (await getRuntime()).exit()
    }
    const model = await findStored(id)
    await model?.remove()
  })
}

const languages = { ko: 'Korean', en: 'English' }
function gemmaPrompt(text, from, to) {
  const source = languages[from],
    target = languages[to]
  return (
    '<start_of_turn>user\nYou are a professional ' +
    source +
    ' (' +
    from +
    ') to ' +
    target +
    ' (' +
    to +
    ') translator. Your goal is to accurately convey the meaning and nuances of the original ' +
    source +
    ' text while adhering to ' +
    target +
    ' grammar, vocabulary, and cultural sensitivities.\n' +
    'Produce only the ' +
    target +
    ' translation, without any additional explanations or commentary. Please translate the following ' +
    source +
    ' text into ' +
    target +
    ':\n\n\n' +
    text.trim() +
    '<end_of_turn>\n<start_of_turn>model\n'
  )
}

export function translate(id, text, from, to, signal) {
  return inSequence(async () => {
    signal?.throwIfAborted()
    await openStored(id)
    signal?.throwIfAborted()
    const runtime = await getRuntime()
    const options = { temperature: 0, seed: 42, max_tokens: 256, abortSignal: signal }
    const result =
      id === 'translategemma'
        ? await runtime.createCompletion({
            ...options,
            prompt: gemmaPrompt(text, from, to),
            stop: ['<end_of_turn>'],
          })
        : await runtime.createChatCompletion({
            ...options,
            ...(id === 'kanana' && { chat_template_kwargs: { enable_thinking: false } }),
            messages: [
              {
                role: 'system',
                content:
                  id === 'kanana'
                    ? `Translate this sales meeting utterance into ${languages[to]}. Preserve meaning, speaker, numbers, and negation. Return only the translation.`
                    : 'Translate to ' + languages[to] + '.',
              },
              { role: 'user', content: text },
            ],
          })
    const choice = result.choices[0]
    if (choice?.finish_reason === 'length') throw new Error('문장을 나눠 번역해 주세요.')
    const output = (choice?.text ?? choice?.message?.content)?.trim()
    if (!output) throw new Error('기기 번역 결과가 비어 있습니다.')
    return output
  })
}
