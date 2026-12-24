// 회의 제목은 `[고객] 안건` 모양이다. 고객은 사용자가 정하고 안건은 비어 있으면 서버가 채운다.

// 기본 날짜·시간 형식. backend/app/title_prompt.py 의 판별식과 맞춘다.
const TIMESTAMP = /^\d{4}\. \d{1,2}\. \d{1,2}\. (?:오전|오후) \d{1,2}:\d{2}:\d{2}$/
const LABEL = /^\s*\[([^[\]]+)\]\s*/

export const CUSTOMER_MAX_LENGTH = 40

export const isDefaultTitle = (title: string) =>
  title.startsWith('Meeting ') || TIMESTAMP.test(title)

export function splitTitle(title: string) {
  const match = LABEL.exec(title)
  return match
    ? { customer: match[1].trim(), rest: title.slice(match[0].length).trim() }
    : { customer: '', rest: title.trim() }
}

/** 고객만 바꾼 제목. 고객도 안건도 없으면 자동 제목이 다시 붙을 수 있게 날짜형 기본 제목으로 돌린다. */
export function withCustomer(title: string, customer: string, startedAt: string) {
  const { rest } = splitTitle(title)
  if (!customer)
    return rest || new Date(startedAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })
  return isDefaultTitle(rest) || !rest ? `[${customer}]` : `[${customer}] ${rest}`
}

/** 띄어쓰기·대소문자만 다른 이름은 같은 고객이다. */
export const customerKey = (name: string) =>
  name.normalize('NFKC').toLowerCase().replace(/\s+/g, '')

/** 지금까지 쓴 고객 이름. 최근 회의부터, 띄어쓰기·대소문자만 다른 이름은 최근 표기 하나로 모은다. */
export function knownCustomers(meetings: { title: string; startedAt: string }[]) {
  const names = new Map<string, string>()
  const recent = [...meetings].sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  for (const { title } of recent) {
    const { customer } = splitTitle(title)
    if (customer && !names.has(customerKey(customer))) names.set(customerKey(customer), customer)
  }
  return Array.from(names.values())
}

// 한 글자를 잘못 썼거나 빠뜨렸거나 더 쓴 경우
function oneTypoApart(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 1) return false
  let start = 0
  while (start < a.length && a[start] === b[start]) start++
  let end = 0
  while (end < Math.min(a.length, b.length) - start && a.at(-1 - end) === b.at(-1 - end)) end++
  return Math.max(a.length, b.length) - start - end <= 1
}

export interface CustomerChoice {
  name: string
  isNew?: boolean
}

/** 입력에 맞는 기존 고객. 같은 이름이 없으면 마지막에 새로 추가하는 항목을 붙인다. */
export function customerChoices(known: string[], input: string): CustomerChoice[] {
  const name = input.replace(/[[\]\s]+/g, ' ').trim()
  const query = customerKey(name)
  if (!query) return known.map((name) => ({ name }))
  const rank = (candidate: string) => {
    const key = customerKey(candidate)
    if (key === query) return 0
    if (key.startsWith(query)) return 1
    if (key.includes(query)) return 2
    // 짧은 이름은 한 글자만 달라도 다른 회사다 (S1, SK)
    return query.length >= 4 && oneTypoApart(key, query) ? 3 : 4
  }
  const matches = known
    .map((name) => ({ name, rank: rank(name) }))
    .filter((c) => c.rank < 4)
    .sort((a, b) => a.rank - b.rank)
  const choices: CustomerChoice[] = matches.map(({ name }) => ({ name }))
  if (matches[0]?.rank !== 0) choices.push({ name, isNew: true })
  return choices
}
