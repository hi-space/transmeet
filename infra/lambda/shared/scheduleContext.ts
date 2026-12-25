import { scheduleExcerpt } from '../../../src/lib/scheduleExcerpt'
import type { MeetingSchedule, ScheduleEntry } from '../../../src/types/schedule'

type ResolvedEntry = ScheduleEntry & { meetingTitle?: string }
export function resolveSchedule(
  userId: string,
  meetingId: string,
  transcript: string,
  timeZone: string | undefined,
  mode: 'snapshot'
): Promise<MeetingSchedule | undefined>
export function resolveSchedule(
  userId: string,
  meetingId: string,
  transcript: string,
  timeZone?: string,
  mode?: 'saved'
): Promise<ResolvedEntry | undefined>
export async function resolveSchedule(
  userId: string,
  meetingId: string,
  transcript: string,
  timeZone?: string,
  mode?: 'saved' | 'snapshot'
): Promise<ResolvedEntry | MeetingSchedule | undefined> {
  if (!process.env.NOTION_FUNCTION) return
  try {
    const { LambdaClient, InvokeCommand } = await import('@aws-sdk/client-lambda')
    const lambda = new LambdaClient({ region: process.env.REGION, maxAttempts: 1 })
    try {
      const data = await lambda.send(
        new InvokeCommand({
          FunctionName: process.env.NOTION_FUNCTION,
          Payload: Buffer.from(
            JSON.stringify({
              scheduleResolve: {
                userId,
                meetingId,
                transcript: scheduleExcerpt(transcript),
                timeZone,
                mode,
              },
            })
          ),
        }),
        { abortSignal: AbortSignal.timeout(17_000) }
      )
      if (data.FunctionError || !data.Payload) return
      return JSON.parse(Buffer.from(data.Payload).toString('utf8')) ?? undefined
    } finally {
      lambda.destroy()
    }
  } catch {
    console.warn('Notion schedule unavailable during summary')
    return undefined
  }
}
