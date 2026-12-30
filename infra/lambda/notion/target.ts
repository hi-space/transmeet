import { NotionError, type Notion, type NotionBlock, type NotionDataSource, type Position } from './client'

/** 회의록을 넣을 자리. pageId 는 그 자리가 있는 페이지(링크를 만들고 새 페이지의 상위로 쓴다). */
export interface Target {
  parentId: string
  position: Position
  pageId: string
  title: string
  place: 'page' | 'inside' | 'after'
  /** 테이블의 행. properties 가 있으면 새 행을 만들고, 없으면 pageId 행의 본문에 쓴다. */
  row?: { tableId: string; properties?: Record<string, unknown>; divider?: boolean }
}

/** 회의를 행으로 쌓을 테이블. id 는 데이터 소스 ID 다. */
export interface Table {
  id: string
  title: string
  url: string
  /** 회의 일정표로도 쓰는 테이블. 일정을 찾을 때 빼지 않는다 */
  calendar?: boolean
}

/** 사용자에게 그대로 보여 줄 수 있는 오류. */
export class UserError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string
  ) {
    super(message)
  }
}

const compact = (id: string) => id.replace(/-/g, '').toLowerCase()
export const blockUrl = (pageId: string, blockId?: string) =>
  `https://www.notion.so/${compact(pageId)}${blockId ? `#${compact(blockId)}` : ''}`

const ID = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i
const idAtEnd = (text: string) => {
  const match = ID.exec(text)?.[0]
  return match && compact(match).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
}

/** Notion 링크에서 블록(#…) 또는 페이지 ID 를 꺼낸다. 주소는 ID 를 읽는 데만 쓰고 요청하지 않는다. */
export function parseNotionLink(link: string): string | undefined {
  let url: URL
  try {
    url = new URL(link.trim())
  } catch {
    return undefined
  }
  if (!/(^|\.)notion\.(so|site|com)$/.test(url.hostname)) return undefined
  return (
    idAtEnd(url.hash) ??
    // 데이터베이스에서 옆으로 연 페이지는 ?p= 에 ID 가 있다
    idAtEnd(url.searchParams.get('p') ?? '') ??
    idAtEnd(url.pathname.replace(/\/+$/, ''))
  )
}

const CONTAINERS = new Set([
  'toggle',
  'bulleted_list_item',
  'numbered_list_item',
  'to_do',
  'callout',
  'column',
])

const isToggleable = (block: NotionBlock) =>
  (block[block.type] as { is_toggleable?: boolean } | undefined)?.is_toggleable === true

/** 선택 목록에 보여 줄 접는 블록. 목록 항목까지 넣으면 너무 길어진다. */
export const isFoldable = (block: NotionBlock) => block.type === 'toggle' || isToggleable(block)

export function plainText(block: NotionBlock): string {
  const body = block[block.type] as
    | { title?: string; rich_text?: { plain_text?: string }[] }
    | undefined
  const text = body?.title ?? body?.rich_text?.map((part) => part.plain_text ?? '').join('') ?? ''
  return text.trim().slice(0, 120)
}

async function pageOf(notion: Notion, block: NotionBlock): Promise<string> {
  let current = block
  const seen = new Set<string>()
  while (!seen.has(current.id)) {
    seen.add(current.id)
    if (current.type === 'child_page') return current.id
    if (current.parent.page_id) return current.parent.page_id
    if (!current.parent.block_id) break
    current = await notion.block(current.parent.block_id)
  }
  throw new UserError(400, '이 블록이 있는 페이지를 찾지 못했습니다. 페이지 링크를 넣어 주세요.')
}


/** 블록 바로 뒤 자리. */
export async function placeAfter(notion: Notion, block: NotionBlock): Promise<Target> {
  const parentId = block.parent.page_id ?? block.parent.block_id
  if (!parentId) throw new UserError(400, '이 위치에는 넣을 수 없습니다. 페이지 링크를 넣어 주세요.')
  return {
    parentId,
    position: { type: 'after_block', after_block: { id: block.id } },
    pageId: await pageOf(notion, block),
    title: plainText(block),
    place: 'after',
  }
}

/** 페이지면 맨 아래, 하위 내용을 갖는 블록이면 그 안, 나머지는 블록 바로 뒤. */
export async function resolveTarget(notion: Notion, id: string): Promise<Target> {
  const block = await notion.block(id)
  if (block.in_trash) throw new UserError(400, '휴지통에 있는 페이지나 블록입니다.')
  if (block.type === 'child_database')
    throw new UserError(400, '테이블에는 바로 넣을 수 없습니다. 그 안의 페이지를 고르거나, 설정에서 이 테이블을 기본 저장 위치로 정해 주세요.')
  if (block.type === 'child_page')
    return {
      parentId: block.id,
      position: { type: 'end' },
      pageId: block.id,
      title: plainText(block),
      place: 'page',
    }
  if (CONTAINERS.has(block.type) || isToggleable(block))
    return {
      parentId: block.id,
      position: { type: 'end' },
      pageId: await pageOf(notion, block),
      title: plainText(block),
      place: 'inside',
    }
  // A Notion table can contain only rows. Attach notes after the containing table.
  if (block.type === 'table_row' && block.parent.block_id)
    return placeAfter(notion, await notion.block(block.parent.block_id))
  return placeAfter(notion, block)
}

const NO_TABLE = '저장할 테이블을 Notion에서 찾지 못했습니다. 허용한 페이지인지 확인하거나 설정에서 다시 골라 주세요.'

const missing = (error: unknown) =>
  error instanceof NotionError && [400, 404].includes(error.status)

export const tableUrl = (source: NotionDataSource) =>
  blockUrl(source.parent?.database_id ?? source.id)
export const tableTitle = (source: NotionDataSource) =>
  (source.title ?? []).map((part) => part.plain_text ?? '').join('').trim().slice(0, 200)

/** 목록에서 고른 데이터 소스 ID 나 테이블 링크의 데이터베이스 ID. */
export async function resolveTable(notion: Notion, id: string): Promise<NotionDataSource> {
  let source: NotionDataSource
  try {
    source = await notion.dataSource(id)
  } catch (error) {
    if (!missing(error)) throw error
    try {
      const { data_sources: sources } = await notion.database(id)
      if (sources.length > 1)
        throw new UserError(400, '이 링크에는 테이블이 여러 개 있습니다. 목록에서 골라 주세요.')
      if (!sources.length) throw new UserError(400, NO_TABLE)
      source = await notion.dataSource(sources[0].id)
    } catch (cause) {
      throw missing(cause) ? new UserError(400, NO_TABLE) : cause
    }
  }
  if (source.in_trash) throw new UserError(400, NO_TABLE)
  return source
}

const MEETING_DATE = /회의|미팅|일시|날짜|일자|시작|date|meeting|start|when/i
const OTHER_DATE = /마감|기한|만료|생일|종료|완료|수정|due|deadline|birthday|end|expir|updated/i

/** 회의 날짜를 적을 칸. 마감일처럼 다른 뜻이 분명한 칸은 비워 둔다. */
export function dateColumn(source: NotionDataSource): string | undefined {
  const names = Object.entries(source.properties)
    .filter(([name, { type }]) => type === 'date' && !OTHER_DATE.test(name))
    .map(([name]) => name)
  return names.find((name) => MEETING_DATE.test(name)) ?? names[0]
}

/** 새 행의 자리. 제목과 날짜 칸만 채우고 나머지는 사용자에게 맡긴다. */
export async function newRow(
  notion: Notion,
  table: Table,
  meeting: { title: string; label: string; startedAt?: string }
): Promise<Target> {
  const source = await resolveTable(notion, table.id)
  const title = Object.entries(source.properties).find(([, { type }]) => type === 'title')?.[0]
  if (!title) throw new UserError(400, NO_TABLE)
  const date = meeting.startedAt && dateColumn(source)
  return {
    parentId: source.id,
    pageId: source.id,
    position: { type: 'end' },
    title: table.title,
    place: 'page',
    row: {
      tableId: source.id,
      properties: {
        // 날짜 칸이 있으면 제목에 날짜를 되풀이하지 않는다
        [title]: { title: [{ type: 'text', text: { content: (date && meeting.title) || meeting.label } }] },
        ...(date && { [date]: { date: { start: meeting.startedAt } } }),
      },
    },
  }
}
