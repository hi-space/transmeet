// Calendar dates are interpreted in the recording's IANA zone. Keep comparisons in UTC.
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
export const nearTime = 15 * MINUTE
export type Window = { start: number; end: number }

const formats = new Map<string, Intl.DateTimeFormat>()
function formatter(zone: string) {
  const existing = formats.get(zone)
  if (existing) return existing
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  if (formats.size >= 24) formats.clear()
  formats.set(zone, format)
  return format
}

function localParts(time: number, format: Intl.DateTimeFormat) {
  const p = Object.fromEntries(format.formatToParts(time).map(({ type, value }) => [type, value]))
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`
}

function validDay(day: string) {
  const t = Date.parse(day + 'T00:00:00Z')
  return Number.isFinite(t) && new Date(t).toISOString().startsWith(day + 'T')
}

// The offsets the day before/after bracket a DST transition. Require a unique round trip:
// skipped and repeated local times need an explicit offset from Notion.
function localInstant(local: string, zone: string): number | undefined {
  const nominal = Date.parse(local + 'Z')
  if (!Number.isFinite(nominal)) return
  const format = formatter(zone)
  const offsets = new Set(
    [nominal - DAY, nominal, nominal + DAY].map(
      (t) => Date.parse(localParts(t, format) + 'Z') - Math.floor(t / 1000) * 1000
    )
  )
  const matches = Array.from(offsets, (o) => nominal - o).filter(
    (t) => localParts(t, format) === new Date(nominal).toISOString().slice(0, 19)
  )
  return matches.length === 1 ? matches[0] : undefined
}

export function instant(value: unknown, zone: string): number | undefined {
  if (typeof value !== 'string') return
  const m =
    /^(\d{4}-\d\d-\d\d)T([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d{1,9})?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/i.exec(
      value
    )
  if (!m || !validDay(m[1])) return
  if (m[4]) {
    const time = Date.parse(value)
    return Number.isFinite(time) ? time : undefined
  }
  return localInstant(value, zone)
}

// At recording start only the first instant is known, and people often start a few minutes early.
// Look 20 minutes ahead so that an event about to begin also counts.
const START_LOOKAHEAD = 20 * MINUTE
export const startWindows = (windows: { start: string; end: string }[]) =>
  windows.map(({ start, end }) => ({
    start,
    end: new Date(Math.max(Date.parse(end), Date.parse(start) + START_LOOKAHEAD)).toISOString(),
  }))

export function meetingWindows(input: { start: string; end: string }[], zone: string) {
  formatter(zone) // invalid IANA zone must not silently shift the meeting to UTC
  return input.slice(0, 80).flatMap(({ start, end }) => {
    const a = instant(start, zone),
      b = instant(end, zone)
    return a !== undefined && b !== undefined && b >= a
      ? [{ start: a, end: Math.max(a + 1, b) }]
      : []
  })
}

export function localDays(windows: Window[], zone: string) {
  const format = formatter(zone)
  const result = new Set<string>()
  let truncated = false
  for (const { start, end } of windows) {
    const first = localParts(start - nearTime, format).slice(0, 10)
    const last = localParts(end + nearTime, format).slice(0, 10)
    for (let day = Date.parse(first + 'T00:00Z'); day <= Date.parse(last + 'T00:00Z'); day += DAY) {
      const label = new Date(day).toISOString().slice(0, 10)
      if (result.size === 20 && !result.has(label)) {
        truncated = true
        break
      }
      result.add(label)
    }
  }
  return { days: [...result].sort(), truncated }
}

export function titleDate(title: string, days: string[], createdTime?: string) {
  for (const day of days) {
    const patterns = [
      'YYYY-MM-DD',
      'YYYY-M-D',
      'YYYY/MM/DD',
      'YYYY/M/D',
      'YYYY.MM.DD',
      'YYYY.M.D',
      'YYYY. MM. DD',
      'YYYY. M. D',
      'YYYY년 M월 D일',
      'YYYY년 MM월 DD일',
      'YYYY年M月D日',
      'MMMM D, YYYY',
      'MMM D, YYYY',
      'D MMMM YYYY',
      'D MMM YYYY',
    ]
    // For a yearless daily note, the page creation date must corroborate the year.
    if (
      createdTime &&
      !/\b(?:19|20)\d\d\b/.test(title) &&
      Math.abs(Date.parse(createdTime) - Date.parse(day + 'T12:00:00Z')) < 45 * DAY
    )
      patterns.push(
        'M월 D일',
        'MM월 DD일',
        'M月D日',
        'MM/DD',
        'M/D',
        'MM.DD',
        'M.D',
        'MMMM D',
        'MMM D',
        'D MMMM',
        'D MMM'
      )
    const lower = title.toLowerCase()
    for (const pattern of patterns) {
      const variant = searchDate(day, pattern)
      const i = lower.indexOf(variant.toLowerCase())
      if (i < 0 || /\d/.test(title.charAt(i - 1)) || /\d/.test(title.charAt(i + variant.length)))
        continue
      return { day, pattern }
    }
  }
}

/** A pasted daily note has no recording window to supply its date. Validate the
 * title against the parsed day, including the same creation-date rule for yearless notes. */
export function pageDate(title: string, createdTime: string | undefined, zone: string) {
  const numeric = /(?:^|[^0-9])(\d{4})\s*[-/.년年]\s*(\d{1,2})\s*[-/.월月]\s*(\d{1,2})(?!\d)/.exec(
    title
  )
  if (numeric) {
    const day = numeric[1] + '-' + numeric[2].padStart(2, '0') + '-' + numeric[3].padStart(2, '0')
    if (validDay(day)) return titleDate(title, [day], createdTime)
  }
  const english = /\b(?:[A-Za-z]{3,9} \d{1,2}, \d{4}|\d{1,2} [A-Za-z]{3,9} \d{4})\b/.exec(title)
  if (english) {
    const t = Date.parse(english[0] + ' 12:00 GMT')
    if (Number.isFinite(t)) return titleDate(title, [new Date(t).toISOString().slice(0, 10)])
  }
  if (createdTime) {
    const created = instant(createdTime, zone)
    if (created !== undefined) {
      const days = Array.from({ length: 91 }, (_, i) =>
        localParts(created + (i - 45) * DAY, formatter(zone)).slice(0, 10)
      )
      return titleDate(title, days, createdTime)
    }
  }
}

export function searchDate(day: string, pattern: string) {
  const [y, m, d] = day.split('-')
  const month =
    'January February March April May June July August September October November December'.split(
      ' '
    )[Number(m) - 1]
  return pattern.replace(
    /YYYY|MMMM|MMM|MM|DD|M|D/g,
    (token) =>
      ({
        YYYY: y,
        MMMM: month,
        MMM: month.slice(0, 3),
        MM: m,
        DD: d,
        M: String(Number(m)),
        D: String(Number(d)),
      })[token]!
  )
}

interface Clock {
  minutes: number
  raw: string
  index: number
}

function clocks(text: string): Clock[] {
  const regex =
    /(?<![\d:])(?:(오전|오후|午前|午後)\s*)?(\d{1,2})(?::(\d{2})(?![\d:])|\s*[시時](?:\s*(\d{1,2})\s*[분分]|\s*(반))?|(?=\s*(?:am|pm)\b))\s*(am\b|pm\b)?|\b(noon|midnight)\b/gi
  const out: Clock[] = []
  for (const match of text.matchAll(regex)) {
    const [, prefix, h, m, k, half, suffix, named] = match
    let hour = Number(h)
    const minute = Number(m || k || (half ? 30 : 0))
    const meridiem = (prefix || suffix || '').toLowerCase()
    if (named) hour = named.toLowerCase() === 'noon' ? 12 : 0
    if (hour > 23 || minute > 59 || (meridiem && (hour > 12 || hour === 0))) continue
    if (meridiem) hour = (hour % 12) + (['오후', '午後', 'pm'].includes(meridiem) ? 12 : 0)
    out.push({ minutes: hour * 60 + minute, raw: match[0].trimEnd(), index: match.index! })
  }
  return out
}

export function timedLine(text: string, day: string, zone: string) {
  const [a, b] = clocks(text)
  if (!a) return
  const toTime = (minutes: number) =>
    instant(
      `${day}T${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`,
      zone
    )
  const start = toTime(a.minutes)
  if (start === undefined) return
  const isRange =
    b &&
    /^\s*(?:[-~–—〜～]|부터|to|until|through)\s*$/i.test(
      text.slice(a.index + a.raw.length, b.index)
    )
  let end: number | undefined
  if (isRange) {
    let minutes = b.minutes
    if (
      minutes < a.minutes &&
      /오후|午後|pm/i.test(a.raw) &&
      !/오전|오후|午前|午後|[ap]m/i.test(b.raw)
    )
      minutes += 12 * 60
    end = toTime(minutes)
    if (end === undefined || end <= start) return
  }
  const stop = isRange ? b.index + b.raw.length : a.index + a.raw.length
  const title = (text.slice(0, a.index) + ' ' + text.slice(stop))
    .replace(/^[\s|:·–—~\-\[\]()]+|[\s|:·–—~\-\[\]()]+$/g, '')
    .trim()
  // A schedule entry opens with its clock. In a sentence the clock follows other words.
  const leading = !/[\p{L}\p{N}]/u.test(text.slice(0, a.index))
  return { start, end, title, leading }
}

export function timeFit(start: number, end: number | undefined, windows: Window[]) {
  // A missing end is a point in the calendar. Its grace period only admits a candidate.
  const stop = end ?? start + 45 * MINUTE
  let close = false,
    overlaps = false,
    confident = false
  for (const w of windows) {
    const overlap = Math.min(w.end, stop) - Math.max(w.start, start)
    if (overlap < -nearTime) continue
    close = true
    if (overlap <= 0) continue
    overlaps = true
    if (end === undefined) {
      if (Math.abs(w.start - start) <= 10 * MINUTE) confident = true
    } else if (overlap > 0 && overlap / Math.min(w.end - w.start, end - start) >= 0.5)
      confident = true
  }
  return { close, overlaps, confident }
}
