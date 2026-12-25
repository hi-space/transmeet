const day = new Intl.DateTimeFormat('ko-KR', { year: 'numeric', month: 'numeric', day: 'numeric' })
const time = new Intl.DateTimeFormat('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false })

function format(value: string, formatter: Intl.DateTimeFormat) {
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? formatter.format(ms) : ''
}

export const archiveDay = (value: string) => format(value, day)
export const archiveTime = (value: string) => format(value, time)
