import { DEFAULT_DEVICE_MODEL, generativeModels } from '../../public/guide/local-translation/models'

export { DEFAULT_DEVICE_MODEL, generativeModels }
export type GenerativeModel = keyof typeof generativeModels
export type DeviceModel = GenerativeModel | 'bergamot'

/** 설정에서 고를 수 있는 기기 번역 엔진. 언어팩은 생성형 모델보다 덜 자연스럽지만 바로 번역한다. */
export const deviceModels: Record<DeviceModel, { name: string; size: string; terms: string }> = {
  bergamot: {
    name: 'Mozilla 언어팩 (가장 빠름)',
    size: '75MB',
    terms: '/licenses/device-translation.txt',
  },
  ...generativeModels,
}

export function savedDeviceModel(value: unknown, enabled: boolean): DeviceModel {
  if (value === 'bergamot') return value
  if (typeof value === 'string' && Object.hasOwn(generativeModels, value))
    return value as GenerativeModel
  return value == null && enabled ? 'bergamot' : DEFAULT_DEVICE_MODEL
}
