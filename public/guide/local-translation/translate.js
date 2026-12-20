const assets = '/noprecache/local-runtime/4.1.0/'
const modelUrl =
  'https://huggingface.co/mradermacher/lfm2-1.2b-koen-mt-v6.4-merged-GGUF/resolve/13761f7ecb1653b4caf20c078c2b86396f889538/lfm2-1.2b-koen-mt-v6.4-merged.Q4_K_M.gguf'
let runtime
const prepare = document.querySelector('#prepare')
const cancel = document.querySelector('#cancel')
const remove = document.querySelector('#remove')
const status = document.querySelector('#status')
const source = document.querySelector('#source')
const output = document.querySelector('#output')
const direction = document.querySelector('#direction')
const submit = document.querySelector('#submit')
let cachedModel
let controller
let busy = false

function updateControls() {
  const ready = runtime?.isModelLoaded() ?? false
  prepare.hidden = ready
  prepare.disabled = busy || !runtime
  prepare.textContent = cachedModel ? '저장된 모델 열기' : '모델 받기 · 731MB'
  remove.hidden = !cachedModel || busy
  cancel.hidden = !controller
  submit.disabled = !ready || busy || !source.value.trim()
}
async function findModel() {
  cachedModel = (await runtime.modelManager.getModels()).find((model) => model.url === modelUrl)
}

prepare.addEventListener('click', async () => {
  if (busy || !runtime) return
  busy = true
  controller = new AbortController()
  status.textContent = cachedModel ? '모델 여는 중…' : '다운로드 연결 중…'
  updateControls()
  try {
    cachedModel ??= await runtime.modelManager.getModelOrDownload(
      { url: modelUrl },
      {
        signal: controller.signal,
        progressCallback: ({ loaded, total }) => {
          if (total > 0)
            status.textContent =
              '모델 다운로드 ' + Math.min(100, Math.floor((loaded / total) * 100)) + '%'
        },
      }
    )
    controller = undefined
    cancel.hidden = true
    status.textContent = '기기에서 모델 여는 중…'
    await runtime.loadModel(cachedModel, {
      n_ctx: 1024,
      n_batch: 128,
      n_threads: 1,
      n_gpu_layers: 0,
    })
    status.textContent = '모델 준비 완료'
  } catch (error) {
    console.warn('Local model setup failed', error)
    status.title = error.message
    if (!controller) await runtime.exit().catch(() => {})
    status.textContent = controller?.signal.aborted
      ? '다운로드를 취소했습니다.'
      : '모델을 준비하지 못했습니다. 연결, 기기의 여유 저장 공간과 메모리를 확인해 주세요.'
  } finally {
    busy = false
    controller = undefined
    updateControls()
  }
})
cancel.addEventListener('click', () => controller?.abort())
remove.addEventListener('click', async () => {
  if (busy || !cachedModel) return
  busy = true
  updateControls()
  try {
    if (runtime.isModelLoaded()) await runtime.exit()
    await cachedModel.remove()
    cachedModel = undefined
    status.textContent = '기기에서 모델을 삭제했습니다.'
  } catch {
    status.textContent = '모델을 삭제하지 못했습니다. 페이지를 다시 열어 시도해 주세요.'
  } finally {
    busy = false
    updateControls()
  }
})
source.addEventListener('input', () => {
  output.value = ''
  updateControls()
})
direction.addEventListener('change', () => {
  output.value = ''
})
document.querySelector('form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const text = source.value.trim(),
    target = direction.value
  if (busy || !runtime?.isModelLoaded() || !text) return
  busy = true
  output.value = ''
  status.textContent = '기기에서 번역 중…'
  updateControls()
  const start = performance.now()
  try {
    const result = await runtime.createChatCompletion({
      messages: [
        {
          role: 'system',
          content: target === 'en' ? 'Translate to English.' : 'Translate to Korean.',
        },
        { role: 'user', content: text },
      ],
      temperature: 0,
      seed: 42,
      max_tokens: 256,
    })
    if (source.value.trim() !== text || direction.value !== target) {
      status.textContent = '모델 준비 완료'
      return
    }
    const choice = result.choices[0]
    output.value = choice.message.content.trim()
    status.textContent =
      choice.finish_reason === 'length'
        ? '출력 길이 한도에 도달했습니다. 문장을 나눠 입력해 주세요.'
        : '기기 번역 완료 · ' + ((performance.now() - start) / 1000).toFixed(1) + '초'
  } catch {
    status.textContent = '번역을 완료하지 못했습니다. 문장을 짧게 나눠 다시 시도해 주세요.'
  } finally {
    busy = false
    updateControls()
  }
})
try {
  const { Wllama, CacheManager } = await import(assets + 'index.min.js')
  const config = { allowOffline: true, suppressNativeLog: true }
  try {
    runtime = new Wllama({ default: assets + 'wllama.wasm' }, config)
    await findModel()
  } catch {
    const { browserCache } = await import('./model-cache.js')
    runtime = new Wllama(
      { default: assets + 'wllama.wasm' },
      {
        ...config,
        cacheManager: new CacheManager([await browserCache()]),
      }
    )
    await findModel()
  }
  runtime.setCompat({ wasm: assets + 'compat.wasm' })
  status.textContent = cachedModel
    ? '이 기기에 모델이 저장되어 있습니다.'
    : '다운로드 후 브라우저에 저장합니다.'
  updateControls()
} catch (error) {
  console.warn('Model storage setup failed', error)
  runtime = undefined
  updateControls()
  status.textContent =
    '이 브라우저에서 모델 저장소를 열 수 없습니다. Safari 또는 Chrome의 일반 창에서 열어 주세요.'
}
