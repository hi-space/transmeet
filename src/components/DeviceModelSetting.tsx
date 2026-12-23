'use client'

import { useEffect, useRef, useState } from 'react'
import Switch from '@/components/ui/Switch'
import { isIOS } from '@/lib/platform'
import type { Settings } from '@/hooks/useSettings'
import {
  isDeviceModelStored,
  prepareDeviceTranslation,
  removeDeviceModel,
  supportsDeviceTranslation,
} from '@/lib/deviceTranslation'
import { DEFAULT_DEVICE_MODEL, deviceModels, type DeviceModel } from '@/lib/localTranslationModels'

export default function DeviceModelSetting({
  settings,
  onUpdate,
}: {
  settings: Settings
  onUpdate: (patch: Partial<Settings>) => void
}) {
  const [selection, setChoice] = useState<DeviceModel>()
  // Older versions also saved LFM2 for people who never installed a model.
  const oldDefault = settings.deviceModel === 'lfm2' && !settings.deviceTranslation
  const [hasLfm2, setHasLfm2] = useState(false)
  const choice = selection ?? (oldDefault && !hasLfm2 ? DEFAULT_DEVICE_MODEL : settings.deviceModel)
  const [supported, setSupported] = useState(false)
  const [stored, setStored] = useState(false)
  const [actionInProgress, setActionInProgress] = useState<'use' | 'remove' | null>(null)
  const busy = actionInProgress !== null
  const [notice, setNotice] = useState('')
  const [revision, setRevision] = useState(0)
  // 스위치를 켰지만 아직 모델을 받지 않은 상태. 받기 전까지는 서버로 번역한다
  const [choosing, setChoosing] = useState(false)
  const on = settings.deviceTranslation || choosing
  const operation = useRef<AbortController | null>(null)
  const model = deviceModels[choice]
  const googleOnIOS = choice === 'translategemma' && isIOS()
  const current = settings.deviceTranslation && settings.deviceModel === choice
  const currentName = deviceModels[settings.deviceModel].name

  useEffect(() => {
    setSupported(supportsDeviceTranslation())
    return () => operation.current?.abort()
  }, [])

  useEffect(() => {
    if (!supported || !oldDefault || selection) return
    let active = true
    void isDeviceModelStored('lfm2')
      .then((installed) => {
        if (active) setHasLfm2(installed)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [supported, oldDefault, selection])

  useEffect(() => {
    let active = true
    setStored(false)
    if (supported)
      void isDeviceModelStored(choice).then(
        (value) => {
          if (active) setStored(value)
        },
        () => {
          if (active) setStored(false)
        }
      )
    return () => {
      active = false
    }
  }, [choice, supported, revision])

  async function manage(action: 'use' | 'remove') {
    if (operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setChoice(choice)
    setActionInProgress(action)
    try {
      if (action === 'remove') {
        setNotice('모델 삭제 중…')
        await removeDeviceModel(choice)
        if (current) {
          onUpdate({ deviceTranslation: false })
          setChoosing(false)
        }
        setNotice('기기에서 모델을 삭제했습니다.')
      } else {
        setNotice(
          stored
            ? '저장된 모델 여는 중…'
            : choice === 'bergamot'
              ? '언어팩 받는 중…'
              : '다운로드 연결 중…'
        )
        await prepareDeviceTranslation(choice, {
          signal: controller.signal,
          download: true,
          onProgress(percent) {
            if (!controller.signal.aborted)
              setNotice(percent < 100 ? `다운로드 ${percent}%` : '기기에서 모델 여는 중…')
          },
        })
        if (controller.signal.aborted) return
        onUpdate({ deviceModel: choice, deviceTranslation: true })
        setNotice('')
      }
    } catch (error) {
      setNotice(
        controller.signal.aborted
          ? '취소했습니다.'
          : action === 'remove'
            ? '모델을 삭제하지 못했습니다. 다시 시도해 주세요.'
            : error instanceof DOMException && error.name === 'QuotaExceededError'
              ? '모델을 저장할 공간이 부족합니다. 저장 공간을 확보하거나 일반 브라우저 창에서 다시 시도해 주세요.'
              : '모델을 준비하지 못했습니다. 연결, 저장 공간과 기기 메모리를 확인해 주세요.'
      )
    } finally {
      operation.current = null
      setRevision((value) => value + 1)
      setActionInProgress(null)
    }
  }

  async function toggle(enabled: boolean) {
    setNotice('')
    setChoosing(enabled)
    if (!enabled) {
      operation.current?.abort()
      onUpdate({ deviceTranslation: false })
    } else if (!googleOnIOS && (await isDeviceModelStored(choice).catch(() => false))) {
      await manage('use')
    }
  }

  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <div>
          <span className="ui-setting-label">한↔영 기기 번역</span>
          <p className="mt-1 text-xs text-muted">
            서버 대신 이 기기에서 번역합니다. 음성 인식은 서버를 사용합니다.
          </p>
        </div>
        <Switch
          label="기기 번역 사용"
          checked={on}
          disabled={!supported && !on}
          onChange={(enabled) => void toggle(enabled)}
        />
      </div>
      <select
        id="device-model"
        aria-label="기기 번역 모델"
        className="ui-input w-full min-w-0 text-base"
        value={choice}
        disabled={busy || !on}
        onChange={(event) => {
          setStored(false)
          setNotice('')
          setChoice(event.target.value as DeviceModel)
        }}
      >
        {Object.entries(deviceModels).map(([id, item]) => (
          <option key={id} value={id}>
            {item.name} · {item.size}
          </option>
        ))}
      </select>
      {on && (
        <>
          <p className="ui-setting-hint">
            {choice !== 'bergamot' && '이 모델은 문장마다 몇 초가 걸릴 수 있습니다. '}
            {choice === 'kanana' && 'Powered by Kanana · '}
            <a href={model.terms} target="_blank" rel="noopener noreferrer" className="underline">
              모델 이용 조건
            </a>
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {(!current || !stored) && (
              <button
                type="button"
                className="ui-button ui-button-secondary"
                disabled={busy || !supported || googleOnIOS}
                onClick={() => void manage('use')}
              >
                {stored ? '저장된 모델 사용' : '받아서 사용'}
              </button>
            )}
            {actionInProgress === 'use' && (
              <button
                type="button"
                className="ui-button ui-button-secondary"
                onClick={() => operation.current?.abort()}
              >
                취소
              </button>
            )}
            {stored && (
              <button
                type="button"
                className="ui-button ui-button-secondary"
                disabled={busy}
                onClick={() => void manage('remove')}
              >
                모델 삭제
              </button>
            )}
          </div>
        </>
      )}
      <p className="ui-setting-hint" role="status" aria-live="polite">
        {notice ||
          (googleOnIOS
            ? 'iPhone에서는 Kanana 또는 LFM2를 선택해 주세요. Google 모델은 데스크톱 Chrome과 Android에서 사용할 수 있습니다.'
            : '') ||
          (settings.deviceTranslation
            ? currentName + ' 사용 중'
            : supported
              ? choosing && !stored
                ? '모델을 받으면 기기 번역을 시작합니다. 그때까지는 서버로 번역합니다.'
                : ''
              : '이 환경에서는 기기 번역을 사용할 수 없습니다.')}
      </p>
    </>
  )
}
