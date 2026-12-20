import { DEFAULT_DEVICE_MODEL, generativeModels } from './models.js?v=kanana-1'
import {
  isStored,
  prepare as openModel,
  release,
  remove as deleteModel,
  translate,
} from './generative.js?v=kanana-1'

const get = (id) => document.getElementById(id)
const model = get('model'),
  start = get('prepare'),
  cancel = get('cancel'),
  remove = get('remove')
const status = get('status'),
  source = get('source'),
  output = get('output'),
  direction = get('direction'),
  submit = get('submit')
for (const [id, item] of Object.entries(generativeModels)) {
  model.add(new Option(item.name + ' · ' + item.size, id))
}
model.value = DEFAULT_DEVICE_MODEL
let stored = false,
  ready = false,
  busy = true,
  controller
function render() {
  model.disabled = busy
  start.hidden = ready
  start.disabled = busy
  start.textContent = stored
    ? '저장된 모델 열기'
    : '모델 받기 · ' + generativeModels[model.value].size
  remove.hidden = !stored || busy
  cancel.hidden = !controller
  submit.disabled = !ready || busy || !source.value.trim()
  get('kanana-credit').hidden = model.value !== 'kanana'
  get('terms').href = generativeModels[model.value].terms
}
async function inspect() {
  busy = true
  render()
  try {
    stored = await isStored(model.value)
    status.textContent = stored
      ? '이 기기에 모델이 저장되어 있습니다.'
      : '다운로드 후 브라우저에 저장합니다.'
  } catch {
    status.textContent = '기기 저장소를 확인하지 못했습니다.'
  }
  busy = false
  render()
}
let last = model.value
model.addEventListener('change', async () => {
  const old = last
  last = model.value
  ready = false
  stored = false
  busy = true
  output.value = ''
  render()
  await release(old)
  await inspect()
})
start.addEventListener('click', async () => {
  busy = true
  controller = new AbortController()
  status.textContent = stored ? '저장된 모델 여는 중…' : '다운로드 연결 중…'
  render()
  try {
    await openModel(model.value, {
      download: true,
      signal: controller.signal,
      onProgress(percent) {
        status.textContent =
          percent === 100 ? '기기에서 모델 여는 중…' : '모델 다운로드 ' + percent + '%'
      },
    })
    ready = true
    status.textContent = '모델 준비 완료'
  } catch (error) {
    status.title = error.message
    status.textContent = controller.signal.aborted
      ? '다운로드를 취소했습니다.'
      : '모델을 준비하지 못했습니다. 연결, 저장 공간과 메모리를 확인해 주세요.'
  } finally {
    stored = await isStored(model.value).catch(() => false)
    controller = undefined
    busy = false
    render()
  }
})
cancel.addEventListener('click', () => controller?.abort())
remove.addEventListener('click', async () => {
  busy = true
  render()
  try {
    await deleteModel(model.value)
    ready = false
    stored = false
    output.value = ''
    status.textContent = '기기에서 모델을 삭제했습니다.'
  } catch {
    status.textContent = '모델을 삭제하지 못했습니다.'
  } finally {
    busy = false
    render()
  }
})
for (const control of [source, direction])
  control.addEventListener('input', () => {
    output.value = ''
    render()
  })
document.querySelector('form').addEventListener('submit', async (event) => {
  event.preventDefault()
  if (!ready || busy) return
  const target = direction.value,
    text = source.value.trim()
  busy = true
  output.value = ''
  status.textContent = '기기에서 번역 중…'
  render()
  const t = performance.now()
  try {
    const result = await translate(model.value, text, target === 'en' ? 'ko' : 'en', target)
    if (direction.value === target && source.value.trim() === text) {
      output.value = result
      status.textContent = '기기 번역 완료 · ' + ((performance.now() - t) / 1000).toFixed(1) + '초'
    } else status.textContent = '모델 준비 완료'
  } catch {
    status.textContent = '번역을 완료하지 못했습니다. 문장을 나눠 다시 시도해 주세요.'
  } finally {
    busy = false
    render()
  }
})
await inspect()
