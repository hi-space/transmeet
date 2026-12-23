import { generativeModels } from '../../public/guide/local-translation/models'

export type GenerativeModel = keyof typeof generativeModels
export type DeviceModel = GenerativeModel | 'bergamot' | 'chrome'

/** 설정에서 고를 수 있는 기기 번역 엔진. 언어팩은 생성형 모델보다 덜 자연스럽지만 바로 번역한다. */
export const deviceModels: Record<DeviceModel, { name: string; size: string; terms: string }> = {
  chrome: {
    name: 'Chrome 내장 번역 (추천)',
    size: '브라우저가 관리',
    terms: 'https://policies.google.com/terms/generative-ai/use-policy',
  },
  bergamot: {
    name: 'Mozilla 언어팩',
    size: '37MB',
    terms: '/licenses/device-translation.txt',
  },
  ...generativeModels,
}

/** 문장마다 몇 초씩 걸려 입력하는 속도를 따라오지 못하는 모델 */
export function isSlowModel(id: DeviceModel) {
  return Object.hasOwn(generativeModels, id)
}

/** 입력하는 대로 보여 주려면 문장마다 몇 초 걸리는 생성형 모델보다 언어팩이 낫다 */
export const DEFAULT_REPLY_MODEL: DeviceModel = 'bergamot'

export function savedReplyModel(value: unknown): DeviceModel {
  return typeof value === 'string' && Object.hasOwn(deviceModels, value)
    ? (value as DeviceModel)
    : DEFAULT_REPLY_MODEL
}
