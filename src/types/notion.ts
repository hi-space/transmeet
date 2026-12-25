export type NotionExportContent = 'summary' | 'minutes'

export function isNotionExportContent(value: unknown): value is NotionExportContent {
  return value === 'summary' || value === 'minutes'
}

export type NotionKind = 'inline' | 'toggle' | 'page'

export function isNotionKind(value: unknown): value is NotionKind {
  return value === 'inline' || value === 'toggle' || value === 'page'
}

export type NotionExportPreference =
  | { exportContent: NotionExportContent }
  | { exportKind: NotionKind }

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
