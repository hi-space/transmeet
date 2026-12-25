import { createHash, randomUUID } from 'crypto'
import {
  GetCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb'
import type {
  MeetingSchedule,
  PastScheduleResults,
  ScheduleEntry,
} from '../../../src/types/schedule'
import type { Notion } from './client'
import {
  confirmSource,
  discoverSchedule,
  readSchedulePage,
  sourceKey,
  type ScheduleCandidate,
  type ScheduleSource,
} from './schedule'
import { loadRecordingWindows, recordingWindows, type RecordingWindow } from './recordingWindows'
import { parseNotionLink, UserError } from './target'

export interface ScheduleSettings {
  scheduleId?: string
  scheduleSources?: ScheduleSource[]
  preferredSource?: ScheduleSource
  scheduleTimeZone?: string
}

interface Saved {
  connectionId: string
  revision: string
  candidates: ScheduleCandidate[]
  selectedId?: string
  manual?: boolean
  checkedAt?: number
  fingerprint?: string
  atRecordingStart?: boolean
  incomplete?: boolean
}

export interface ResolveSchedule {
  userId: string
  meetingId: string
  transcript: string
  live?: RecordingWindow[]
  timeZone?: string
  mode?: 'recordingStart' | 'recordingRetry' | 'snapshot' | 'saved'
}

function entry({
  id,
  title,
  startsAt,
  endsAt,
  invitees,
  purpose,
  url,
}: ScheduleCandidate): ScheduleEntry {
  return { id, title, startsAt, endsAt, invitees, purpose, url }
}

function view(saved?: Saved): MeetingSchedule {
  const candidates = saved?.candidates.map(entry) ?? []
  return {
    connected: true,
    ...(saved?.incomplete && { incomplete: true }),
    revision: saved?.revision,
    candidates,
    selected: candidates.find((c) => c.id === saved?.selectedId),
  }
}

export function validZone(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 80) return undefined
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone
  } catch {
    return undefined
  }
}

// The connection owns the format hints. A reconnect to a different workspace starts with a new ID.
export function scheduleStore(
  ddb: DynamoDBDocumentClient,
  userId: string,
  settings: ScheduleSettings,
  open: (deadline: number) => Promise<Notion>
) {
  const connectionId = settings.scheduleId!
  const table = process.env.NOTION_TABLE
  const connection = { userId, sk: 'connection' }
  const key = (id: string) => ({ userId, sk: 'meeting#' + id })
  const sources = [settings.preferredSource, ...(settings.scheduleSources ?? [])]
    .filter((s): s is ScheduleSource => !!s)
    .filter((s, i, list) => list.findIndex((x) => sourceKey(x) === sourceKey(s)) === i)
  const defaultZone = validZone(settings.scheduleTimeZone) ?? 'Asia/Seoul'

  async function load(meetingId: string) {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: table,
        Key: key(meetingId),
        ConsistentRead: true,
        ProjectionExpression: '#sched',
        ExpressionAttributeNames: { '#sched': 'schedule' },
      })
    )
    const saved = Item?.schedule as Saved | undefined
    return saved && saved.connectionId === connectionId ? saved : undefined
  }

  async function save(
    meetingId: string,
    previous: Saved | undefined,
    next: Saved,
    preferred?: ScheduleSource
  ) {
    // A pending auto match may never overwrite a manual correction or migrate it to a new connection.
    const identity = {
      TableName: table,
      Key: connection,
      ConditionExpression: 'scheduleId = :cid',
      ExpressionAttributeValues: { ':cid': connectionId },
    }
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          next.manual
            ? {
                Update: {
                  TableName: process.env.MEETINGS_TABLE,
                  Key: { meetingId },
                  UpdateExpression: 'SET manualScheduleRevision = :rev',
                  ConditionExpression: 'userId = :u',
                  ExpressionAttributeValues: { ':u': userId, ':rev': next.revision },
                },
              }
            : {
                ConditionCheck: {
                  TableName: process.env.MEETINGS_TABLE,
                  Key: { meetingId },
                  ConditionExpression: 'userId = :u',
                  ExpressionAttributeValues: { ':u': userId },
                },
              },
          preferred
            ? {
                Update: {
                  ...identity,
                  UpdateExpression: 'SET preferredSource = :source',
                  ExpressionAttributeValues: {
                    ...identity.ExpressionAttributeValues,
                    ':source': confirmSource(preferred),
                  },
                },
              }
            : { ConditionCheck: identity },
          {
            Update: {
              TableName: table,
              Key: key(meetingId),
              UpdateExpression: 'SET #sched = :next',
              ExpressionAttributeNames: {
                '#sched': 'schedule',
                ...(previous ? { '#rev': 'revision' } : {}),
              },
              ConditionExpression: previous
                ? '#sched.#rev = :old'
                : 'attribute_not_exists(#sched) OR #sched.connectionId <> :cid',
              ExpressionAttributeValues: {
                ':next': next,
                ...(previous ? { ':old': previous.revision } : { ':cid': connectionId }),
              },
            },
          },
        ],
      })
    )
  }

  async function remember(found: ScheduleSource[]) {
    if (!found.length) return
    await ddb.send(
      new UpdateCommand({
        TableName: table,
        Key: connection,
        UpdateExpression: 'SET scheduleSources = :sources',
        ConditionExpression: 'scheduleId = :cid',
        ExpressionAttributeValues: { ':sources': found.slice(0, 16), ':cid': connectionId },
      })
    )
  }

  return {
    async get(meetingId: string) {
      return view(await load(meetingId))
    },
    async findPast(
      meetingId: string,
      transcript: string,
      zone?: string,
      firstSpeechAt?: string,
      previewOnly = false
    ): Promise<PastScheduleResults> {
      const windows = await loadRecordingWindows(meetingId, [])
      let timeBasis: PastScheduleResults['timeBasis'] = 'recording'
      if (!windows.length) {
        const at =
          firstSpeechAt && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/.test(firstSpeechAt)
            ? Date.parse(firstSpeechAt)
            : NaN
        if (!Number.isFinite(at)) return { connected: true, candidates: [], timeBasis: 'none' }
        windows.push({ start: new Date(at).toISOString(), end: new Date(at + 1).toISOString() })
        timeBasis = 'speech'
      }
      const deadline = Date.now() + 12_000
      const result = await discoverSchedule(
        await open(deadline),
        {
          windows,
          sources,
          transcript,
          timeZone: validZone(zone) ?? defaultZone,
        },
        { deadline, previewOnly }
      )
      return {
        connected: true,
        candidates: result.candidates.map(entry),
        incomplete: result.incomplete,
        timeBasis,
      }
    },
    async warm() {
      const now = Date.now()
      const deadline = now + 22_000
      const window = {
        start: new Date(now).toISOString(),
        end: new Date(now + 60_000).toISOString(),
      }
      const result = await discoverSchedule(
        await open(deadline),
        { windows: [window], transcript: '', sources, timeZone: defaultZone },
        { deadline }
      )
      await remember(result.sources)
    },
    async resolve(input: ResolveSchedule, { reuseSelection = false } = {}) {
      const previous = await load(input.meetingId)
      const retry = input.mode === 'recordingRetry'
      const starting = input.mode === 'recordingStart' || retry
      if (
        previous?.manual ||
        (!retry &&
          previous?.selectedId &&
          (starting || previous.atRecordingStart || reuseSelection)) ||
        (starting && !retry && previous?.atRecordingStart)
      )
        return view(previous)
      const windows = starting
        ? recordingWindows([], input.live ?? [])
        : await loadRecordingWindows(input.meetingId, input.live ?? [])
      if (!windows.length) return view()
      const timeZone = validZone(input.timeZone) ?? defaultZone
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([windows, input.transcript, timeZone]))
        .digest('hex')
      if (
        !retry &&
        previous?.fingerprint === fingerprint &&
        Date.now() - (previous.checkedAt ?? 0) < 10 * 60_000
      )
        return view(previous)
      const deadline = Date.now() + 12_000
      const result = await discoverSchedule(
        await open(deadline),
        { windows, sources, transcript: input.transcript, timeZone },
        { deadline }
      )
      const next: Saved = {
        connectionId: connectionId,
        revision: randomUUID(),
        checkedAt: Date.now(),
        fingerprint,
        atRecordingStart: starting,
        incomplete: result.incomplete,
        candidates: result.candidates.slice(0, 16),
        selectedId: result.matchId,
      }
      let expected = previous
      for (let attempt = 0; ; attempt++) {
        try {
          await save(input.meetingId, expected, next)
          break
        } catch (error) {
          if ((error as Error).name !== 'TransactionCanceledException') throw error
          const current = await ddb.send(
            new GetCommand({
              TableName: table,
              Key: connection,
              ConsistentRead: true,
              ProjectionExpression: 'scheduleId',
            })
          )
          if (current.Item?.scheduleId !== connectionId) return view()
          expected = await load(input.meetingId)
          // A very short recording can finish while the initial time-only scan is in flight.
          // Publish the transcript match if that scan only stored unresolved candidates.
          if (
            attempt ||
            starting ||
            !next.selectedId ||
            !expected?.atRecordingStart ||
            expected.manual ||
            expected.selectedId
          )
            return view(expected)
        }
      }
      // The selection is durable even if updating the per-user discovery hints fails.
      try {
        await remember(result.sources)
      } catch {
        console.warn('Notion schedule hints were not saved')
      }
      return view(next)
    },
    async choose(meetingId: string, input: Record<string, unknown>) {
      const previous = await load(meetingId)
      if ((input.revision ?? undefined) !== previous?.revision)
        throw new UserError(409, '일정 후보가 바뀌었습니다. 다시 열어 확인해 주세요.')
      const candidates = previous?.candidates ?? []
      let selected: ScheduleCandidate | undefined
      if (typeof input.url === 'string') {
        const id = parseNotionLink(input.url)
        if (!id) throw new UserError(400, '회의 일정이 있는 Notion 페이지 링크를 넣어 주세요.')
        const enclosing = new URL(input.url.trim())
        enclosing.hash = ''
        selected = await readSchedulePage(
          await open(Date.now() + 16_000),
          id,
          sources,
          validZone(input.timeZone) ?? defaultZone,
          {
            pageId: parseNotionLink(enclosing.href),
            entryId: typeof input.entryId === 'string' ? input.entryId : undefined,
          }
        )
        if (!selected)
          throw new UserError(400, '연결한 Notion에서 이 일정 페이지를 읽을 수 없습니다.')
      } else if (input.id !== null) {
        selected = candidates.find((c) => c.id === input.id)
        if (!selected) throw new UserError(400, '이 회의의 일정 후보를 선택해 주세요.')
      }
      const next: Saved = {
        connectionId: connectionId,
        revision: randomUUID(),
        manual: true,
        selectedId: selected?.id,
        candidates: selected
          ? [selected, ...candidates.filter((c) => c.id !== selected!.id)].slice(0, 16)
          : candidates,
      }
      try {
        await save(meetingId, previous, next, selected?.source)
      } catch (error) {
        if ((error as Error).name === 'TransactionCanceledException')
          throw new UserError(409, '일정이 바뀌었습니다. 다시 열어 확인해 주세요.')
        throw error
      }
      return view(next)
    },
  }
}
