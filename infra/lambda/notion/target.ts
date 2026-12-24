import type { Notion, NotionBlock, Position } from './client'

/** 회의록을 넣을 자리. pageId 는 그 자리가 있는 페이지(링크를 만들고 새 페이지의 상위로 쓴다). */
export interface Target {
  parentId: string
  position: Position
  pageId: string
  title: string
  place: 'page' | 'inside' | 'after'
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
    throw new UserError(400, '데이터베이스에는 바로 넣을 수 없습니다. 그 안의 페이지 링크를 넣어 주세요.')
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
