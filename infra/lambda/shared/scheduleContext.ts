import { scheduleExcerpt } from '../../../src/lib/scheduleExcerpt'
import type { ScheduleEntry } from '../../../src/types/schedule'

export async function resolveSchedule(
  userId: string,
  meetingId: string,
  transcript: string,
  timeZone?: string,
  mode?: 'saved'
): Promise<ScheduleEntry | undefined> {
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
