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
import { meetingGroup, splitTitle } from '../../../src/lib/meetingTitle'
import {
  confirmSource,
  discoverSchedule,
  readSchedulePage,
  sourceKey,
  type ScheduleCandidate,
  type ScheduleSource,
} from './schedule'
import { loadRecordingWindows, recordingWindows, type RecordingWindow } from './recordingWindows'
import { meetingWindows, startWindows, timeFit } from './scheduleTime'
import { parseNotionLink, UserError } from './target'

export interface ScheduleSettings {
  scheduleId?: string
  scheduleSources?: ScheduleSource[]
  preferredSource?: ScheduleSource
  scheduleTimeZone?: string
  /** 회의록을 쌓는 테이블 */
  table?: { id: string; calendar?: boolean }
}

interface Saved {
  connectionId: string
  revision: string
  candidates: ScheduleCandidate[]
  selectedId?: string
  titleApplied?: boolean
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
  /** Set by callers that send the whole transcript and can wait for the large model. */
  thorough?: boolean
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

function view(saved?: Saved, meetingTitle?: string): MeetingSchedule {
  const candidates = saved?.candidates.map(entry) ?? []
  return {
    connected: true,
    ...(meetingTitle && { meetingTitle }),
    ...(saved?.incomplete && { incomplete: true }),
    revision: saved?.revision,
    candidates,
    selected: candidates.find((c) => c.id === saved?.selectedId),
  }
}

/** From first to last sound, so that a short piece before a gap cannot confirm an event. */
function fitsRecording(event: ScheduleCandidate, windows: RecordingWindow[], timeZone: string) {
  return (
    windows.length > 0 &&
    timeFit(
      Date.parse(event.startsAt),
      event.endsAt ? Date.parse(event.endsAt) : undefined,
      meetingWindows([{ start: windows[0].start, end: windows.at(-1)!.end }], timeZone)
    ).confident
  )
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
  // 우리가 만든 행은 녹음 시각과 날짜가 같아 일정으로 잘못 잡힌다
  const exclude = settings.table && !settings.table.calendar ? settings.table.id : undefined
  const sources = [settings.preferredSource, ...(settings.scheduleSources ?? [])]
    .filter((s): s is ScheduleSource => !!s && s.id !== exclude)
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
    const selected = next.candidates.find((c) => c.id === next.selectedId)
    const sourceTitle = selected?.title.trim()
    const applyTitle =
      !!sourceTitle &&
      (!previous?.titleApplied ||
        previous.selectedId !== next.selectedId ||
        previous.candidates.find((c) => c.id === previous.selectedId)?.title !== selected?.title)
    next.titleApplied = !!sourceTitle
    const identity = {
      TableName: table,
      Key: connection,
      ConditionExpression: 'scheduleId = :cid',
      ExpressionAttributeValues: { ':cid': connectionId },
    }
    const meetingKey = { TableName: process.env.MEETINGS_TABLE, Key: { meetingId } }
    const owner = {
      ...meetingKey,
      ConditionExpression: 'userId = :u',
      ExpressionAttributeValues: { ':u': userId },
    }
    for (let attempt = 0; ; attempt++) {
      const meeting = sourceTitle ? await readMeeting(meetingId) : undefined
      const currentTitle = meeting?.title
      const { group } = meetingGroup({ title: currentTitle ?? '', group: meeting?.group })
      const title =
        applyTitle && group && !splitTitle(sourceTitle).group
          ? `[${group}] ${sourceTitle}`
          : sourceTitle
      const sets: string[] = []
      const values: Record<string, string> = { ':u': userId }
      let condition = owner.ConditionExpression
      if (applyTitle && title) {
        sets.push('title = :title', 'updatedAt = :now', 'notionScheduleTitle = :source')
        Object.assign(values, {
          ':title': title,
          ':now': new Date().toISOString(),
          ':source': sourceTitle,
        })
        if (currentTitle !== undefined) values[':before'] = currentTitle
        condition +=
          currentTitle === undefined ? ' AND attribute_not_exists(title)' : ' AND title = :before'
      }
      if (next.manual) {
        sets.push('manualScheduleRevision = :rev')
        values[':rev'] = next.revision
      }
      const update = [
        sets.length ? 'SET ' + sets.join(', ') : '',
        !sourceTitle && (previous?.selectedId || next.manual) ? 'REMOVE notionScheduleTitle' : '',
      ]
        .filter(Boolean)
        .join(' ')
      try {
        await ddb.send(
          new TransactWriteCommand({
            TransactItems: [
              update
                ? {
                    Update: {
                      ...meetingKey,
                      UpdateExpression: update,
                      ConditionExpression: condition,
                      ExpressionAttributeValues: values,
                    },
                  }
                : { ConditionCheck: owner },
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
                    ? '#sched.#rev = :old' +
                      (previous.revision === next.revision
                        ? ' AND attribute_not_exists(#sched.titleApplied)'
                        : '')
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
        return view(next, applyTitle ? title : currentTitle)
      } catch (error) {
        // A title edit can win while we're preserving its group. Re-read before retrying.
        const failure = error as { name?: string; CancellationReasons?: { Code?: string }[] }
        if (
          attempt ||
          !applyTitle ||
          failure.name !== 'TransactionCanceledException' ||
          failure.CancellationReasons?.[0]?.Code !== 'ConditionalCheckFailed'
        )
          throw error
      }
    }
  }

  async function readMeeting(
    meetingId: string
  ): Promise<{ title?: string; group?: string } | undefined> {
    const { Item } = await ddb.send(
      new GetCommand({
        TableName: process.env.MEETINGS_TABLE,
        Key: { meetingId },
        ProjectionExpression: 'title, #group',
        ExpressionAttributeNames: { '#group': 'group' },
        ConsistentRead: true,
      })
    )
    return Item
  }

  async function savedView(meetingId: string, saved?: Saved): Promise<MeetingSchedule> {
    const selectedId = saved?.selectedId
    if (!saved || !selectedId || !saved.candidates.find((c) => c.id === selectedId)?.title.trim())
      return view(saved)
    if (!saved.titleApplied) {
      // Meetings linked before schedule titles were introduced adopt the title once, on access.
      try {
        return await save(meetingId, saved, { ...saved })
      } catch (error) {
        if ((error as Error).name !== 'TransactionCanceledException') throw error
        saved = await load(meetingId)
      }
    }
    return view(saved, saved?.selectedId ? (await readMeeting(meetingId))?.title : undefined)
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
      return savedView(meetingId, await load(meetingId))
    },
    /** Safe to write to without asking: the user picked it, or the finished recording fits it. */
    async trusted(meetingId: string): Promise<boolean> {
      const saved = await load(meetingId)
      const selected = saved?.candidates.find((c) => c.id === saved.selectedId)
      if (!saved || !selected) return false
      return (
        !!saved.manual ||
        fitsRecording(selected, await loadRecordingWindows(meetingId, []), defaultZone)
      )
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
          exclude,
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
        { windows: [window], transcript: '', sources, exclude, timeZone: defaultZone },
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
        (!retry && previous?.selectedId && (starting || reuseSelection)) ||
        (starting && !retry && previous?.atRecordingStart)
      )
        return savedView(input.meetingId, previous)
      const windows = starting
        ? startWindows(recordingWindows([], input.live ?? []))
        : await loadRecordingWindows(input.meetingId, input.live ?? [])
      if (!windows.length) return savedView(input.meetingId, previous)
      const timeZone = validZone(input.timeZone) ?? defaultZone
      // The automatic pick at recording start was a guess. Keep it only if the real recording fits.
      const guess =
        !starting && previous?.atRecordingStart
          ? previous.candidates.find((c) => c.id === previous.selectedId)
          : undefined
      if (guess && fitsRecording(guess, windows, timeZone))
        return savedView(input.meetingId, previous)
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([windows, input.transcript, timeZone]))
        .digest('hex')
      if (
        !retry &&
        previous?.fingerprint === fingerprint &&
        Date.now() - (previous.checkedAt ?? 0) < 10 * 60_000
      )
        return savedView(input.meetingId, previous)
      const deadline = Date.now() + 12_000
      const result = await discoverSchedule(
        await open(deadline),
        {
          windows,
          sources,
          exclude,
          transcript: input.transcript,
          timeZone,
          starting,
          thorough: !starting && input.thorough,
        },
        { deadline }
      )
      const only = result.candidates.length === 1 ? result.candidates[0].id : undefined
      const next: Saved = {
        connectionId: connectionId,
        revision: randomUUID(),
        checkedAt: Date.now(),
        fingerprint,
        atRecordingStart: starting,
        incomplete: result.incomplete,
        candidates:
          guess && result.incomplete && !result.candidates.some((c) => c.id === guess.id)
            ? [guess, ...result.candidates].slice(0, 16)
            : result.candidates.slice(0, 16),
        // With no other event in reach, or an unfinished lookup, the start pick is still the best answer.
        selectedId:
          result.matchId ??
          (guess && (result.incomplete || only === guess.id) ? guess.id : undefined),
      }
      let expected = previous
      let resultView: MeetingSchedule
      for (let attempt = 0; ; attempt++) {
        try {
          resultView = await save(input.meetingId, expected, next)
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
            return savedView(input.meetingId, expected)
        }
      }
      // The selection is durable even if updating the per-user discovery hints fails.
      try {
        await remember(result.sources)
      } catch {
        console.warn('Notion schedule hints were not saved')
      }
      return resultView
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
        return await save(meetingId, previous, next, selected?.source)
      } catch (error) {
        if ((error as Error).name === 'TransactionCanceledException')
          throw new UserError(409, '일정이 바뀌었습니다. 다시 열어 확인해 주세요.')
        throw error
      }
    },
  }
}
