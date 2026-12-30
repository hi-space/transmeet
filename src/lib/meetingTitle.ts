// 그룹은 고객·팀·프로젝트처럼 회의를 나누는 이름으로, 사용자가 고른 것만 회의의 group 에 있다.
// 고르면 제목 앞에도 `[그룹]` 을 붙이지만, 제목의 말머리를 보고 그룹을 정하지는 않는다. 안건은 비어 있으면 서버가 채운다.

// 기본 날짜·시간 형식. backend/app/title_prompt.py 의 판별식과 맞춘다.
const TIMESTAMP = /^\d{4}\. \d{1,2}\. \d{1,2}\. (?:오전|오후) \d{1,2}:\d{2}:\d{2}$/
const LABEL = /^\s*\[([^[\]]+)\]\s*/

export const GROUP_MAX_LENGTH = 40

export const isDefaultTitle = (title: string) =>
  title.startsWith('Meeting ') || TIMESTAMP.test(title)

// 일정 제목에 흔한 말머리. 상태나 회의 방식일 뿐 회의를 나누는 이름이 아니다. AWS 는 우리 회사라 어디에나 붙는다.
const NOT_A_NAME = new Set(
  (
    'aws amazon meeting meetings call sync weekly biweekly monthly daily internal internalsync internalmeeting external ' +
    'confirmed confirm hold tentative tbd draft review prep reminder fyi update canceled cancelled online offline zoom ' +
    '회의 미팅 내부 내부회의 내부미팅 내부싱크 외부 주간 월간 정기 확정 컨펌 미정 가안 예정 보류 취소 변경 연기 결정 공유 안내 ' +
    '리뷰 사전리뷰 사전미팅 사전회의 사전준비 리마인드 온라인 오프라인 대면 화상 필독 참고 긴급'
  ).split(' ')
)
/** 고객·팀·프로젝트·행사 이름으로 볼 수 있는지 */
export const isGroupName = (name: string) => !NOT_A_NAME.has(groupKey(name))

// Applied after runs of spaces are collapsed, so long titles stay cheap to read.
const OUR_COMPANY = /^(?:aws|amazon) ?[-–x×&/] ?| ?[-–x×&/] ?(?:aws|amazon)$/gi

const MAX_LABELS = 5

/** 제목 맨 앞의 이름 말머리와 나머지. 상태 말머리는 건너뛴다. 회의의 그룹은 meetingGroup 으로 읽는다. */
export function splitTitle(title: string) {
  let rest = title.trim()
  for (let i = 0; i < MAX_LABELS; i++) {
    const match = LABEL.exec(rest)
    if (!match) break
    rest = rest.slice(match[0].length).trim()
    const group = match[1].replace(/\s+/g, ' ').trim().replace(OUR_COMPANY, '').trim()
    if (group && isGroupName(group)) return { group, rest }
  }
  return { group: '', rest }
}

export interface Grouped {
  title: string
  /** 사용자가 정한 그룹. 없거나 비었으면 그룹 없음이다. 빈 문자열은 직접 지운 것이라 다시 추천하지 않는다. */
  group?: string
}

/** 회의의 그룹과, 그룹을 따로 보여 줄 때 쓸 나머지 제목. 제목의 다른 말머리는 제목의 일부로 둔다. */
export function meetingGroup({ title, group = '' }: Grouped) {
  const label = splitTitle(title)
  const shown = !!group && groupKey(label.group) === groupKey(group)
  return { group, rest: shown ? label.rest : title.trim() }
}

/** 제목에 그룹이 드러나지 않으면 앞에 붙인 제목 */
export function groupedTitle({ title, group }: Grouped) {
  const shown = !group || groupKey(splitTitle(title).group) === groupKey(group)
  return shown ? title : `[${group}] ${title}`
}

/** 그룹만 바꾼 제목. 그룹도 안건도 없으면 자동 제목이 다시 붙을 수 있게 날짜형 기본 제목으로 돌린다. */
export function withGroup(meeting: Grouped, group: string, startedAt: string) {
  const label = splitTitle(meeting.title)
  // 지금 그룹이나 새 그룹의 말머리와 상태 말머리만 걷어 낸다. 다른 이름은 제목의 일부다.
  const ours = ['', meeting.group ?? '', group].some((g) => groupKey(g) === groupKey(label.group))
  const rest = ours ? label.rest : meeting.title.trim()
  if (!group) return rest || new Date(startedAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })
  return isDefaultTitle(rest) || !rest ? `[${group}]` : `[${group}] ${rest}`
}

/** 띄어쓰기·대소문자만 다른 이름은 같은 그룹이다. */
export const groupKey = (name: string) => name.normalize('NFKC').toLowerCase().replace(/\s+/g, '')

/** 지금까지 쓴 그룹 이름. 최근 회의부터, 띄어쓰기·대소문자만 다른 이름은 최근 표기 하나로 모은다. */
export function knownGroups(meetings: (Grouped & { startedAt: string })[]) {
  const names = new Map<string, string>()
  const recent = [...meetings].sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  for (const meeting of recent) {
    const { group } = meetingGroup(meeting)
    if (group && !names.has(groupKey(group))) names.set(groupKey(group), group)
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

export interface GroupChoice {
  name: string
  isNew?: boolean
}

/** 입력에 맞는 기존 그룹. 같은 이름이 없으면 마지막에 새로 추가하는 항목을 붙인다. */
export function groupChoices(known: string[], input: string): GroupChoice[] {
  const name = input.replace(/[[\]\s]+/g, ' ').trim()
  const query = groupKey(name)
  if (!query) return known.map((name) => ({ name }))
  const rank = (candidate: string) => {
    const key = groupKey(candidate)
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
  const choices: GroupChoice[] = matches.map(({ name }) => ({ name }))
  if (matches[0]?.rank !== 0 && isGroupName(name)) choices.push({ name, isNew: true })
  return choices
}
