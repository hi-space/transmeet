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
