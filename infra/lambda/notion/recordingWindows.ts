import { ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'

export interface RecordingWindow {
  start: string
  end: string
}

type Part = { Key?: string; Size?: number }

// audio_store.part_key / upload_native_part: UTC capture timestamp, 16 kHz mono s16le.
// Listing object metadata is sufficient. No audio bytes need to leave storage.
export function recordingWindows(parts: Part[], live: RecordingWindow[]): RecordingWindow[] {
  const times = live.map(({ start, end }) => [Date.parse(start), Date.parse(end)])
  for (const part of parts) {
    const stamp =
      /\/parts\/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})\d{3}Z-[^/]+\.pcm$/.exec(
        part.Key ?? ''
      )
    if (!stamp || !part.Size) continue
    const [, y, m, d, h, min, sec, ms] = stamp
    const start = Date.parse(
      y + '-' + m + '-' + d + 'T' + h + ':' + min + ':' + sec + '.' + ms + 'Z'
    )
    times.push([start, start + Math.ceil(part.Size / 32)])
  }
  const merged: number[][] = []
  for (const [start, end] of times.sort((a, b) => a[0] - b[0])) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    const last = merged.at(-1)
    if (last && start <= last[1] + 2000) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  return merged.map(([start, end]) => ({
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
  }))
}

const s3 = new S3Client({ region: process.env.REGION })
export async function loadRecordingWindows(meetingId: string, live: RecordingWindow[]) {
  const parts: Part[] = []
  let cursor: string | undefined
  if (process.env.AUDIO_BUCKET) {
    do {
      const page = await s3.send(
        new ListObjectsV2Command({
          Bucket: process.env.AUDIO_BUCKET,
          Prefix: 'meetings/' + meetingId + '/parts/',
          ContinuationToken: cursor,
        })
      )
      parts.push(...(page.Contents ?? []))
      cursor = page.NextContinuationToken
    } while (cursor)
  }
  return recordingWindows(parts, live)
}
