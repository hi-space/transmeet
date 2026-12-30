import {
  NotionError,
  type Notion,
  type NotionDataSource,
  type NotionPage,
  type NotionProperty,
  type NotionList,
  type NotionBlock,
} from './client'
import { blockUrl, UserError } from './target'
import { enrich, extractEvidence, type Evidence, type ExtractEvidence } from './scheduleEvidence'
import {
  instant,
  localDays,
  pageDate,
  meetingWindows,
  searchDate,
  timedLine,
  timeFit,
  titleDate,
  type Window,
} from './scheduleTime'

type DatabaseSource = {
  kind: 'data_source'
  id: string
  dateProperty: string
  titleProperty?: string
  metadataProperties?: string[]
  calendar?: boolean
  confirmed?: boolean
}
type DailySource = { kind: 'daily_page'; id: string; pattern: string; confirmed?: boolean }
export type ScheduleSource = DatabaseSource | DailySource | { kind: 'page'; id: string }
export interface ScheduleCandidate {
  id: string
  title: string
  startsAt: string
  endsAt?: string
  invitees: string[]
  purpose: string
  url: string
  source: ScheduleSource
}
export const confirmSource = (s: ScheduleSource): ScheduleSource =>
  s.kind === 'page' ? s : { ...s, confirmed: true }
export const sourceKey = (s: ScheduleSource) =>
  JSON.stringify([
    s.kind,
    s.id,
    s.kind === 'data_source' ? s.dateProperty : s.kind === 'daily_page' ? s.pattern : '',
  ])

const titleOf = (p: NotionPage) =>
  Object.values(p.properties ?? {})
    .find((v) => v.type === 'title')
    ?.title?.map((t) => t.plain_text ?? '')
    .join('')
    .trim()
    .slice(0, 180) ?? ''
const parentId = (p: NotionPage) =>
  p.parent?.page_id ?? p.parent?.data_source_id ?? p.parent?.block_id ?? 'workspace'
const propOf = (p: NotionPage, id: string) =>
  Object.entries(p.properties ?? {}).find(([key, v]) => v.id === id || key === id)?.[1]
const iso = (t: number) => new Date(t).toISOString()
const usable = (p: NotionPage) => !p.in_trash && !p.is_archived && !!p.id
const peopleLabel =
  /(?:초대(?:된?\s*사람|\s*대상|자|객|\s*인원)?|참석(?:\s*예정)?(?:자|인원|대상)?|참여자|참가자|invitees?|invited(?: guests)?|participants?|attendees?|guests?|参加者|出席者)/i
const purposeLabel =
  /(?:회의\s*목적|미팅\s*목적|목적|안건|아젠다|어젠다|초대\s*내용|purpose|agenda|objective|議題|目的)/i
const scheduleLabel =
  /calendar|meeting|event|schedule|appointment|일정|미팅|면담|회의|캘린더|会議|予定/i
const notAnEvent = /due|deadline|birthday|마감|생일|期限/i
const names = (text: string) =>
  text
    .split(/\s*(?:[,，、;·|\n]|\s+and\s+|\s+및\s+)\s*/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.length <= 80)
const propertyText = (v: NotionProperty): string =>
  v.rich_text?.map((t) => t.plain_text ?? '').join('') ??
  v.people
    ?.map((p) => p.name ?? '')
    .filter(Boolean)
    .join(', ') ??
  v.multi_select?.map((p) => p.name).join(', ') ??
  v.select?.name ??
  v.email ??
  ''

function labeledText(line: string, label: RegExp) {
  return new RegExp('^[\\s•*#-]*(?:' + label.source + ')\\s*[:：|=]\\s*(.+)$', 'i')
    .exec(line)?.[1]
    ?.trim()
}
function evidence(
  id: string,
  title: string,
  body: string,
  properties: NotionPage['properties'] = {}
): Evidence {
  const lines = Object.entries(properties)
    .map(([name, value]) => {
      const text = propertyText(value)
      return text && `${name}: ${text}`
    })
    .filter(Boolean)
    .concat(body)
    .join('\n')
    .slice(0, 10000)
  const invitees: string[] = []
  let purpose = ''
  for (const line of lines.split('\n')) {
    const invited = labeledText(line, peopleLabel)
    if (invited) invitees.push(...names(invited))
    purpose ||= labeledText(line, purposeLabel)?.slice(0, 350) ?? ''
  }
  return { id, title, text: lines, invitees: [...new Set(invitees)].slice(0, 16), purpose }
}

function schemas(data: NotionDataSource) {
  const props = Object.entries(data.properties ?? {})
  const title = props.find(([, p]) => p.type === 'title')
  const meta = props
    .filter(([, p]) => ['people', 'rich_text', 'multi_select', 'select', 'email'].includes(p.type))
    .sort(
      ([a], [b]) =>
        Number(peopleLabel.test(b) || purposeLabel.test(b)) -
        Number(peopleLabel.test(a) || purposeLabel.test(a))
    )
    .slice(0, 12)
    .map(([n, p]) => p.id || n)
  const label = (data.title ?? []).map((p) => p.plain_text).join('')
  return props
    .filter(([, p]) => p.type === 'date')
    .map(([name, p]) => ({
      source: {
        kind: 'data_source',
        id: data.id,
        dateProperty: p.id || name,
        titleProperty: title?.[1].id || title?.[0] || 'title',
        metadataProperties: meta,
        calendar: scheduleLabel.test(label) || scheduleLabel.test(name),
      } satisfies DatabaseSource,
      score:
        (scheduleLabel.test(label) ? 3 : 0) +
        (scheduleLabel.test(name) || /start|시작|일시/.test(name) ? 2 : 0) -
        (notAnEvent.test(name) ? 8 : 0),
    }))
    .filter((x) => x.score >= 0)
}

type Line = { id: string; text: string; type: string; line: number }
function blockText(block: NotionBlock) {
  const data = block[block.type] as
    | { rich_text?: { plain_text?: string }[]; cells?: { plain_text?: string }[][] }
    | undefined
  return (
    data?.rich_text?.map((p) => p.plain_text ?? '').join('') ??
    data?.cells?.map((c) => c.map((t) => t.plain_text).join('')).join(' | ') ??
    ''
  )
}

function reader(notion: Notion, deadline: number) {
  let calls = 0
  const state = { incomplete: false }
  const canRead = () => calls < 45 && Date.now() < deadline
  async function paginate<T>(
    fn: (cursor?: string) => Promise<NotionList<T>>,
    limit: number,
    onLimit = () => {
      state.incomplete = true
    }
  ) {
    const all: T[] = [],
      cursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < limit; page++) {
      if (!canRead()) {
        state.incomplete = true
        break
      }
      calls++
      let batch: NotionList<T>
      try {
        batch = await fn(cursor)
      } catch (err) {
        if (!(err instanceof NotionError) || ![429, 500, 502, 503, 504, 529].includes(err.status))
          throw err
        state.incomplete = true
        break
      }
      all.push(...batch.results)
      if (batch.request_status?.type === 'incomplete') state.incomplete = true
      if (!batch.next_cursor) return all
      if (cursors.has(batch.next_cursor)) {
        state.incomplete = true
        break
      }
      cursors.add(batch.next_cursor)
      cursor = batch.next_cursor
    }
    onLimit()
    return all
  }
  const bodyCache = new Map<string, Line[]>()
  async function body(id: string): Promise<Line[]> {
    if (bodyCache.has(id)) return bodyCache.get(id)!
    let nested = 0
    const lines: Line[] = []
    const visit = async (parent: string, depth: number) => {
      const blocks = await paginate((cursor) => notion.children(parent, cursor), 2)
      for (const b of blocks) {
        if (b.in_trash || b.type === 'child_page' || b.type === 'child_database') continue
        if (lines.length >= 180) {
          state.incomplete = true
          return
        }
        const rawText = blockText(b)
        if (rawText.length > 2600 || b.type === 'unsupported') state.incomplete = true
        rawText
          .slice(0, 2600)
          .split('\n')
          .forEach((value, line) => {
            if (value.trim()) lines.push({ id: b.id, text: value.trim(), type: b.type, line })
          })
        if (b.has_children) {
          if (depth < 3 && nested < 8) {
            nested++
            await visit(b.id, depth + 1)
          } else state.incomplete = true
        }
      }
    }
    await visit(id, 0)
    bodyCache.set(id, lines)
    return lines
  }
  return { state, body, paginate }
}

type Pending = { candidate: ScheduleCandidate; evidence: Evidence; confident: boolean }
function meetingEntry(p: Pending) {
  const { source, title } = p.candidate
  if (notAnEvent.test(title) && !p.evidence.invitees.length) return false
  return (
    (source.kind === 'data_source' && source.calendar) ||
    scheduleLabel.test(title) ||
    p.evidence.invitees.length > 0 ||
    /(?:invited?|invitation|attendees?|participants?|agenda[:：]|초대|참석자|참가자|모시고|회의 목적|미팅 목적|브리핑|킥오프|standup|interview)/i.test(
      title + '\n' + p.evidence.text
    )
  )
}
function pending(
  id: string,
  title: string,
  start: number | undefined,
  end: number | undefined,
  url: string,
  source: ScheduleSource,
  ev: Evidence,
  confident: boolean
): Pending {
  return {
    candidate: {
      id,
      title,
      startsAt: start === undefined ? '' : iso(start),
      ...(end === undefined ? {} : { endsAt: iso(end) }),
      url,
      source,
      invitees: ev.invitees,
      purpose: ev.purpose,
    },
    evidence: ev,
    confident,
  }
}

function sections(
  page: NotionPage,
  lines: Line[],
  day: string,
  zone: string,
  windows: Window[] | undefined,
  source: ScheduleSource,
  entriesOnly = false
) {
  const out: Pending[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i],
      time = timedLine(line.text, day, zone)
    if (!time) continue
    if (entriesOnly && !(time.leading && (time.end !== undefined || line.type.startsWith('heading_'))))
      continue
    const fit = windows ? timeFit(time.start, time.end, windows) : { close: true, confident: false }
    if (!fit.close) continue
    const heading = /^heading_(\d)$/.exec(line.type)
    const section = [line.text]
    for (const next of lines.slice(i + 1)) {
      if (timedLine(next.text, day, zone)) break
      const h = /^heading_(\d)$/.exec(next.type)
      if (
        h &&
        (!heading || Number(h[1]) <= Number(heading[1])) &&
        !peopleLabel.test(next.text) &&
        !purposeLabel.test(next.text)
      )
        break
      section.push(next.text)
    }
    const title = (time.title || section[1] || titleOf(page)).slice(0, 180)
    if (!title) continue
    const id = line.line ? line.id + '@' + line.line : line.id
    const ev = evidence(id, title, section.join('\n'))
    out.push(
      pending(
        id,
        title,
        time.start,
        time.end,
        blockUrl(page.id, line.id),
        source,
        ev,
        fit.confident
      )
    )
  }
  return out
}

function dateRange(row: NotionPage, source: DatabaseSource, zone: string) {
  const d = propOf(row, source.dateProperty)?.date
  if (!d) return
  const actualZone = d.time_zone || zone
  const start = instant(d.start, actualZone)
  if (start === undefined) return
  const end = d.end ? instant(d.end, actualZone) : undefined
  if (d.end && (end === undefined || end <= start)) return
  return { start, end }
}

function fromRow(
  row: NotionPage,
  body: Line[],
  source: ScheduleSource,
  start: number | undefined,
  end: number | undefined,
  confident: boolean
) {
  const title = titleOf(row)
  const ev = evidence(row.id, title, body.map((l) => l.text).join('\n'), row.properties)
  // A heading and its list items are separate Notion blocks (e.g. Attendees / Agenda / Notes).
  let section = ''
  let invitation = false
  const listed: string[] = [],
    agenda: string[] = []
  for (const line of body) {
    const label = line.text.replace(/^[\p{Extended_Pictographic}\uFE0F\s]+/u, '').trim()
    if (line.type.startsWith('heading_')) {
      section = /^(attendees|participants|참석자|참석 예정자)$/i.test(label)
        ? 'people'
        : /^(agenda|안건|초대 내용|회의 목적)$/i.test(label)
          ? 'agenda'
          : ''
      invitation = false
      continue
    }
    if (section === 'people' && ['bulleted_list_item', 'numbered_list_item'].includes(line.type))
      listed.push(line.text.slice(0, 80))
    if (section !== 'agenda') continue
    if (/^(초대\s*내용|invitation)[:：]?$/i.test(label)) {
      invitation = true
      agenda.length = 0
    } else if (invitation || !/^(↩|지난 회차)/.test(line.text)) agenda.push(line.text)
  }
  if (listed.length) ev.invitees = [...new Set(listed)].slice(0, 16)
  if (!ev.purpose) ev.purpose = agenda.join(' ').slice(0, 350)
  return pending(row.id, title, start, end, blockUrl(row.id), source, ev, confident)
}

function dateFilter(property: string, windows: Window[]) {
  // Date filters compare starts. Include the preceding day for meetings across midnight,
  // and local all-day entries whose actual clock is written in the page body.
  const groups: Window[] = []
  for (const w of [...windows].sort((a, b) => a.start - b.start)) {
    const low = w.start - 36 * 3600_000,
      high = w.end + 16 * 3600_000
    const last = groups.at(-1)
    if (last && last.end >= low) last.end = Math.max(last.end, high)
    else groups.push({ start: low, end: high })
  }
  // Notion allows up to 100 filter conditions per compound filter.
  const ranges = groups.map((g) => ({
    and: [
      { property, date: { on_or_after: iso(g.start) } },
      { property, date: { on_or_before: iso(g.end) } },
    ],
  }))
  return ranges.length === 1 ? ranges[0] : { or: ranges }
}

interface Options {
  deadline?: number
  extract?: ExtractEvidence
}
interface Input {
  windows: { start: string; end: string }[]
  transcript: string
  sources: ScheduleSource[]
  /** 회의록을 쌓는 데이터 소스. 일정으로 보지 않는다 */
  exclude?: string
  timeZone: string
  /** 녹음을 막 켰을 때. 구간이 실제 녹음이 아니라 앞으로의 짐작이다 */
  starting?: boolean
  /** 회의가 끝난 뒤. 후보가 여럿이면 대화 전체를 큰 모델로 비교한다 */
  thorough?: boolean
}

export async function discoverSchedule(
  notion: Notion,
  input: Input,
  options: Options & { previewOnly?: boolean } = {}
): Promise<{
  candidates: ScheduleCandidate[]
  matchId?: string
  sources: ScheduleSource[]
  incomplete?: boolean
}> {
  const deadline = options.deadline ?? Date.now() + 22_000,
    zone = input.timeZone
  const windows = meetingWindows(input.windows, zone)
  if (!windows.length) return { candidates: [], sources: input.sources }
  const { days, truncated } = localDays(windows, zone),
    read = reader(notion, deadline)
  if (input.windows.length > 80 || windows.length !== input.windows.length || truncated)
    read.state.incomplete = true
  const found = new Map<string, Pending>(),
    hints = new Map<string, ScheduleSource>()
  const attempted = new Set<string>(),
    visitedPages = new Set<string>(),
    searched = new Map<string, NotionPage[]>()
  let stale = false
  const remember = (s: ScheduleSource) => hints.set(sourceKey(s), s)
  function add(p: Pending) {
    const existing = found.get(p.candidate.id)
    if (existing && existing.candidate.startsAt !== p.candidate.startsAt)
      read.state.incomplete = true
    if (!existing || (!existing.confident && p.confident)) found.set(p.candidate.id, p)
  }
  async function daily(page: NotionPage, required?: DailySource) {
    if (!usable(page) || visitedPages.has(page.id)) return
    if (input.exclude && parentId(page) === input.exclude) return
    const date = titleDate(titleOf(page), days, page.created_time)
    if (!date || (required && required.id !== parentId(page))) return
    visitedPages.add(page.id)
    const source: DailySource = {
      kind: 'daily_page',
      id: parentId(page),
      pattern: date.pattern,
      ...(required?.confirmed ? { confirmed: true } : {}),
    }
    const lines = await read.body(page.id)
    const rows = sections(page, lines, date.day, zone, windows, source)
    if (required || rows.length || lines.some((l) => timedLine(l.text, date.day, zone)))
      remember(source)
    rows.forEach(add)
  }
  let recentLimited = false
  async function search(query: string) {
    if (!searched.has(query))
      searched.set(
        query,
        await read.paginate(
          (cursor) => notion.search(query, cursor, 100),
          query ? 3 : 1,
          query
            ? undefined
            : () => {
                recentLimited = true
              }
        )
      )
    return searched.get(query)!
  }
  async function query(source: DatabaseSource) {
    // A changed metadata projection with the same date property must be retried after schema discovery.
    const key = JSON.stringify([
      sourceKey(source),
      source.titleProperty ?? 'title',
      source.metadataProperties,
    ])
    if (attempted.has(key)) return
    attempted.add(key)
    const rows = await read.paginate(
      (cursor) =>
        notion.queryDataSource(
          source.id,
          [
            ...new Set([
              source.titleProperty ?? 'title',
              source.dateProperty,
              ...(source.metadataProperties ?? []),
            ]),
          ],
          dateFilter(source.dateProperty, windows),
          cursor
        ),
      3
    )
    remember(source)
    for (const row of rows) {
      if (!usable(row) || !titleOf(row)) continue
      const range = dateRange(row, source, zone)
      if (range) {
        const fit = timeFit(range.start, range.end, windows)
        if (fit.close) {
          const lines = options.previewOnly ? [] : await read.body(row.id)
          let candidate = fromRow(row, lines, source, range.start, range.end, fit.confident)
          // Some confirmed formats identify meetings only inside the page. Keep that
          // evidence check before deciding whether to search the entire workspace again.
          if (options.previewOnly && source.confirmed && fit.confident && !meetingEntry(candidate))
            candidate = fromRow(
              row,
              await read.body(row.id),
              source,
              range.start,
              range.end,
              fit.confident
            )
          add(candidate)
        }
      } else {
        const day = propOf(row, source.dateProperty)?.date?.start
        // The row is usually the meeting itself, so a clock in its notes is not another event.
        const entriesOnly = !titleDate(titleOf(row), days, row.created_time)
        if (day && days.includes(day))
          sections(row, await read.body(row.id), day, zone, windows, source, entriesOnly).forEach(add)
      }
    }
  }
  async function visit(source: ScheduleSource) {
    try {
      if (source.kind === 'data_source') await query(source)
      if (source.kind === 'daily_page') {
        for (const day of days) {
          const rows = await search(searchDate(day, source.pattern))
          for (const page of rows) await daily(page, source)
        }
      }
    } catch (err) {
      if (!(err instanceof NotionError) || ![400, 403, 404].includes(err.status)) throw err
      stale = true
      hints.delete(sourceKey(source))
    }
  }
  for (const s of input.sources.slice(0, 12)) await visit(s)
  // Warm-up can remember a plausible date column with no example invitation. Only a
  // previously confirmed mapping that yields another meeting may skip rediscovery.
  const cachedHit = [...found.values()].some((p) => {
    const s = p.candidate.source
    return s.kind !== 'page' && s.confirmed && p.confident && meetingEntry(p)
  })
  if (!cachedHit || stale) {
    const data = await read.paginate((cursor) => notion.searchDataSources(cursor), 3)
    const maps = data
      .filter(({ id }) => id !== input.exclude)
      .flatMap(schemas)
     .sort((a, b) => b.score - a.score)
    if (maps.length > 12) read.state.incomplete = true
    for (const { source } of maps.slice(0, 12)) await visit(source)
    // Look for date titles independent of database names and locale. A targeted lookup
    // still finds an older recording when the workspace recently edited unrelated pages.
    const pages = await search('')
    for (const page of pages) await daily(page)
    if (recentLimited || !pages.length) {
      if (days.length > 5) read.state.incomplete = true
      for (const day of days.slice(0, 5)) {
        for (const pattern of [
          'YYYY-MM-DD',
          'M월 D일',
          'YYYY.MM.DD',
          'YYYY/M/D',
          'MMM D',
          'MMMM D',
        ]) {
          for (const page of await search(searchDate(day, pattern))) await daily(page)
        }
      }
    }
  }
  const entries = [...found.values()].sort(
    (a, b) =>
      Number(b.confident) - Number(a.confident) ||
      a.candidate.startsAt.localeCompare(b.candidate.startsAt) ||
      a.candidate.id.localeCompare(b.candidate.id)
  )
  const shown = entries.slice(0, 10)
  let matchId: string | undefined
  // Manual search lists time-qualified entries. The selected page is read again with
  // current permissions before saving, so it alone needs full invitation extraction.
  if (options.previewOnly) {
    return {
      candidates: shown.map((p) => p.candidate),
      sources: [...hints.values()].slice(0, 12),
      ...((read.state.incomplete || entries.length > shown.length) && { incomplete: true }),
    }
  }
  const best = await enrich(
    shown.map((p) => p.evidence),
    input.transcript,
    options.extract ?? extractEvidence,
    deadline,
    input.thorough
  )
  if (!read.state.incomplete && entries.length === shown.length) {
    const overlapping = shown.filter(
      (p) =>
        timeFit(
          Date.parse(p.candidate.startsAt),
          p.candidate.endsAt ? Date.parse(p.candidate.endsAt) : undefined,
          windows
        ).overlaps
    )
    if (best) {
      if (overlapping.some((p) => p.candidate.id === best)) matchId = best
    } else {
      // A neighbour that only brushes the recording does not make the main event ambiguous.
      const sure = overlapping.filter((p) => p.confident)
      // At the start nobody knows whether the recording is the meeting that is ending or the next
      // one, so two events stay undecided until the whole recording is known.
      const clear = input.starting ? overlapping.length === 1 : true
      if (clear && sure.length === 1 && meetingEntry(sure[0])) matchId = sure[0].candidate.id
    }
  }
  const ordered = new Map<string, ScheduleSource>()
  const candidates = shown.map((p) => {
    const s = p.candidate.source
    const source = p.candidate.id === matchId ? confirmSource(s) : s
    if (!ordered.has(sourceKey(source)) || p.candidate.id === matchId)
      ordered.set(sourceKey(source), source)
    return { ...p.candidate, source, invitees: p.evidence.invitees, purpose: p.evidence.purpose }
  })
  for (const s of hints.values()) if (!ordered.has(sourceKey(s))) ordered.set(sourceKey(s), s)
  return {
    candidates,
    ...((read.state.incomplete || entries.length > shown.length) && { incomplete: true }),
    ...(matchId ? { matchId } : {}),
    sources: [...ordered.values()].slice(0, 12),
  }
}

export async function readSchedulePage(
  notion: Notion,
  id: string,
  sourceHints: ScheduleSource[],
  timeZone: string,
  options: Options & { pageId?: string; entryId?: string } = {}
): Promise<ScheduleCandidate | undefined> {
  const deadline = options.deadline ?? Date.now() + 15_000
  let enclosingId = options.pageId ?? id
  let page: NotionPage
  try {
    page = await notion.page(enclosingId)
  } catch (err) {
    if (options.pageId || !(err instanceof NotionError) || ![400, 404].includes(err.status))
      throw err
    let block = await notion.block(id)
    for (let depth = 0; depth < 12 && block.parent.block_id; depth++) {
      if (block.in_trash || Date.now() >= deadline) return
      block = await notion.block(block.parent.block_id)
    }
    if (!block.parent.page_id || block.in_trash) return
    enclosingId = block.parent.page_id
    page = await notion.page(enclosingId)
  }
  if (!page || !usable(page) || !titleOf(page)) return
  const anchor =
    enclosingId.replaceAll('-', '').toLowerCase() === id.replaceAll('-', '').toLowerCase()
      ? undefined
      : id
  const titleDay = pageDate(titleOf(page), page.created_time, timeZone)
  let day = titleDay?.day
  let source: ScheduleSource = titleDay
    ? { kind: 'daily_page', id: parentId(page), pattern: titleDay.pattern }
    : { kind: 'page', id: enclosingId }
  let range: { start: number; end?: number } | undefined
  const parent = page.parent?.data_source_id
  if (parent) {
    const maps = schemas(await notion.dataSource(parent))
      .sort((a, b) => b.score - a.score)
      .map((m) => m.source)
    const preferred = sourceHints.find((s) => s.kind === 'data_source' && s.id === parent)
    if (preferred)
      maps.sort(
        (a, b) =>
          Number(sourceKey(b) === sourceKey(preferred)) -
          Number(sourceKey(a) === sourceKey(preferred))
      )
    const properties = [
      ...new Set(maps.flatMap((m) => [m.titleProperty, m.dateProperty, ...m.metadataProperties])),
    ]
    if (maps.length) {
      if (properties.every((id) => propOf(page, id))) {
        // Match the filtered response without fetching the same page twice.
        page = {
          ...page,
          properties: Object.fromEntries(
            Object.entries(page.properties).filter(
              ([name, prop]) => properties.includes(prop.id ?? name) || properties.includes(name)
            )
          ),
        }
      } else {
        page = await notion.page(enclosingId, properties)
      }
      for (const map of maps) {
        const date = propOf(page, map.dateProperty)?.date?.start
        if (
          date &&
          /^\d{4}-\d\d-\d\d$/.test(date) &&
          instant(date + 'T12:00Z', 'UTC') !== undefined
        ) {
          day = date
          source = map
          break
        }
        range = dateRange(page, map, timeZone)
        if (range) {
          source = map
          break
        }
      }
    }
  }
  const read = reader(notion, deadline)
  const lines = await read.body(enclosingId)
  let row = fromRow(page, lines, source, range?.start, range?.end, false)
  // On an explicitly timed database event, body times often belong to its agenda.
  // A calendar page with only a date is the event the user picked; its notes may mention clocks.
  // A daily note or an undated page may instead contain several invitations.
  const pickedEvent = source.kind === 'data_source' && !titleDay
  if (anchor || titleDay || (!range && !pickedEvent)) {
    const sectionDay =
      day ??
      (range
        ? new Intl.DateTimeFormat('en-CA', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(range.start)
        : undefined)
    // This reference day only identifies clock-bearing blocks on an undated, manually
    // selected page. It is removed below before any metadata leaves the extractor.
    let events = sections(page, lines, sectionDay ?? '2000-01-15', timeZone, undefined, source)
    if (anchor) events = events.filter((e) => e.candidate.url === blockUrl(enclosingId, anchor))
    if (anchor && options.entryId) events = events.filter((e) => e.candidate.id === options.entryId)
    if (events.length > 1 || (!anchor && read.state.incomplete && events.length))
      throw new UserError(
        400,
        '이 페이지에는 여러 일정이 있을 수 있습니다. 원하는 일정의 시간 블록에서 링크 복사를 선택해 주세요.'
      )
    if (anchor && !events.length)
      throw new UserError(
        400,
        '해당 블록에서 일정을 찾지 못했습니다. 일정 시간이 적힌 블록 링크를 넣어 주세요.'
      )
    if (events.length) {
      row = events[0]
      if (!sectionDay) {
        row.candidate.startsAt = ''
        delete row.candidate.endsAt
      }
    }
  }
  await enrich([row.evidence], '', options.extract ?? extractEvidence, deadline)
  return { ...row.candidate, invitees: row.evidence.invitees, purpose: row.evidence.purpose }
}
