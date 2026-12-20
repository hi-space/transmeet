import { DEFAULT_DEVICE_MODEL, generativeModels } from '../../public/guide/local-translation/models'

export { DEFAULT_DEVICE_MODEL, generativeModels }
export type GenerativeModel = keyof typeof generativeModels
// Existing installations can finish using their downloaded Mozilla pack until they switch.
export type DeviceModel = GenerativeModel | 'bergamot'

export function savedDeviceModel(value: unknown, enabled: boolean): DeviceModel {
  if (value === 'bergamot') return value
  if (typeof value === 'string' && Object.hasOwn(generativeModels, value))
    return value as GenerativeModel
  return value == null && enabled ? 'bergamot' : DEFAULT_DEVICE_MODEL
}
