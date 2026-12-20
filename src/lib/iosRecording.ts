import { getIdToken } from '@/lib/cognito'

export interface IOSRecordingState {
  meetingId: string | null
  phase: 'idle' | 'starting' | 'recording' | 'interrupted' | 'uploading' | 'pending'
  message?: string
  protectedMeetingIds?: string[]
}

interface RecordingChannel {
  postMessage(body: Record<string, unknown>): Promise<IOSRecordingState>
}

export function iosRecordingChannel(): RecordingChannel | undefined {
  if (typeof window === 'undefined') return
  const host = window as Window & {
    webkit?: { messageHandlers?: { transmeetRecordingV1?: RecordingChannel } }
  }
  return host.webkit?.messageHandlers?.transmeetRecordingV1
}

export async function iosRecordingCommand(action: string, fields: Record<string, unknown> = {}) {
  const channel = iosRecordingChannel()
  if (!channel) throw new Error('iOS 녹음 기능을 열 수 없습니다.')
  // A local stop must work even if the ID token cannot be refreshed offline.
  const needsSession = !['stop', 'logout'].includes(action)
  const token = needsSession ? await getIdToken() : undefined
  if (needsSession && !token) throw new Error('녹음 계정을 확인하려면 다시 로그인해 주세요.')
  return channel.postMessage({ ...fields, action, ...(token ? { token } : {}) })
}
