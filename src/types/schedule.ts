/** 일정표에서 읽은 초대 정보. 실제 참석 여부와 회의 결과는 발언으로 확인한다. */
export interface ScheduleEntry {
  id: string
  title: string
  startsAt: string
  endsAt?: string
  invitees: string[]
  purpose: string
  url: string
}

export interface MeetingSchedule {
  connected: boolean
  meetingTitle?: string
  selected?: ScheduleEntry
  candidates: ScheduleEntry[]
  revision?: string
  incomplete?: boolean
}

export interface PastScheduleResults {
  connected: boolean
  candidates: ScheduleEntry[]
  timeBasis?: 'recording' | 'speech' | 'none'
  incomplete?: boolean
}
