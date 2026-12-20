import { generativeModels } from '../../public/guide/local-translation/models'

export { generativeModels }
export type GenerativeModel = keyof typeof generativeModels
// Existing installations can finish using their downloaded Mozilla pack until they switch.
export type DeviceModel = GenerativeModel | 'bergamot'

export function savedDeviceModel(value: unknown, enabled: boolean): DeviceModel {
  if (value === 'lfm2' || value === 'translategemma' || value === 'bergamot') return value
  return enabled ? 'bergamot' : 'lfm2'
}
