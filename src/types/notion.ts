export type NotionExportContent = 'summary' | 'minutes'

export function isNotionExportContent(value: unknown): value is NotionExportContent {
  return value === 'summary' || value === 'minutes'
}

export type NotionKind = 'inline' | 'toggle' | 'page'

/** 테이블에 저장한 것은 행으로 남는다. 고르는 방식은 아니다 */
export type NotionSavedKind = NotionKind | 'row'

export function isNotionKind(value: unknown): value is NotionKind {
  return value === 'inline' || value === 'toggle' || value === 'page'
}

export type NotionExportPreference =
  { exportContent: NotionExportContent } | { exportKind: NotionKind } | { autoExport: boolean }

/** 요약 뒤 자동 저장의 결과. 시작하지 않은 까닭은 message 에 있다 */
export interface NotionAutoExport {
  status: 'started' | 'skipped' | 'failed'
  message?: string
}

export const notionKindOptions: { value: NotionKind; label: string }[] = [
  { value: 'inline', label: '펼쳐서 추가' },
  { value: 'toggle', label: '토글로 접어서 추가' },
  { value: 'page', label: '새 하위 페이지로 만들기' },
]

export interface NotionPlace {
  kind?: 'page' | 'block' | 'container' | 'database' | 'data_source'
  hasChildren?: boolean
  pageId?: string
  id: string
  url: string
  title: string
  icon?: string
  editedAt?: string
}
