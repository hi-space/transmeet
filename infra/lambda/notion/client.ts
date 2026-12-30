import type { BlockNode } from './blocks'

const API = 'https://api.notion.com/v1'
const NOTION_VERSION = '2026-12-01'
// 요금제에 따라 분당 180회(초당 3회)까지라 요청 사이를 띄운다
const REQUEST_GAP_MS = 340
const REQUEST_TIMEOUT_MS = 15_000
const MAX_ATTEMPTS = 6
// 요청 하나의 상한: 하위 블록 100개, 전체 1,000블록, 500KB. 뒤의 둘은 여유를 둔다.
const BATCH_CHILDREN = 100
const BATCH_BLOCKS = 900
const BATCH_BYTES = 350_000

export class NotionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(`Notion ${status} ${code}`)
  }
}

export type Position = { type: 'end' } | { type: 'after_block'; after_block: { id: string } }

export interface NotionPage {
  id: string
  parent?: Parent
  in_trash?: boolean
  is_archived?: boolean
  url?: string
  created_time?: string
  last_edited_time?: string
  icon?: { type: string; emoji?: string } | null
  properties: Record<string, NotionProperty>
}

export interface NotionProperty {
  id?: string
  type: string
  title?: { plain_text?: string }[]
  rich_text?: { plain_text?: string }[]
  people?: { name?: string | null }[]
  date?: { start: string; end?: string | null; time_zone?: string | null } | null
  multi_select?: { name: string }[]
  select?: { name: string } | null
  email?: string | null
}

export type Parent = { type: string; page_id?: string; block_id?: string; data_source_id?: string }

export interface NotionDataSource {
  id: string
  parent?: { type: string; database_id?: string }
  in_trash?: boolean
  title?: { plain_text?: string }[]
  properties: Record<string, Pick<NotionProperty, 'id' | 'type'>>
}

export interface NotionList<T> {
  results: T[]
  next_cursor?: string | null
  request_status?: { type?: string }
}

export interface NotionBlock {
  id: string
  type: string
  parent: Parent
  has_children?: boolean
  in_trash?: boolean
  [key: string]: unknown
}

interface Options {
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  /** 이 시각(ms)을 넘기는 기다림은 하지 않고 실패로 끝낸다 */
  deadline?: number
  /** 토큰이 만료됐을 때 새 토큰을 받아 온다. 못 받으면 undefined */
  renew?: () => Promise<string | undefined>
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const sent = (block: BlockNode, children: BlockNode[] = []): Record<string, unknown> => ({
  object: 'block',
  type: block.type,
  [block.type]: {
    ...block.body,
    ...(children.length ? { children: children.map((child) => sent(child)) } : {}),
  },
})

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

/**
 * 블록과 함께 보낼 하위 블록 수. 손자까지 있는 블록은 하위를 따로 보낸다.
 * 표는 만들 때 줄이 하나 이상 있어야 하므로 들어가는 만큼 함께 보낸다.
 */
function inlineCount({ type, children }: BlockNode): number {
  if (
    type !== 'table' &&
    (children.length > BATCH_CHILDREN || children.some((c) => c.children.length))
  )
    return 0
  let size = 0
  let count = 0
  for (const child of children.slice(0, BATCH_CHILDREN)) {
    size += bytes(sent(child))
    if (count && size > BATCH_BYTES / 2) return type === 'table' ? count : 0
    count += 1
  }
  return count
}

export function createNotion(initialToken: string, options: Options = {}) {
  const send = options.fetch ?? fetch
  const sleep = options.sleep ?? wait
  const deadline = options.deadline ?? Infinity
  let nextAt = 0
  let token = initialToken
  let renewed = false

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    // 추가 요청은 서버 오류 뒤에 이미 반영됐을 수 있어 다시 보내면 내용이 겹친다
    const repeatable =
      method === 'GET' ||
      method === 'DELETE' ||
      path === '/search' ||
      /^\/data_sources\/[^/]+\/query\?/.test(path)
    for (let attempt = 1; ; attempt += 1) {
      const gap = nextAt - Date.now()
      if (gap > 0) {
        if (Date.now() + gap >= deadline) throw new NotionError(504, 'deadline')
        await sleep(gap)
      }
      nextAt = Date.now() + REQUEST_GAP_MS
      if (Date.now() >= deadline) throw new NotionError(504, 'deadline')

      let response: Response | undefined
      try {
        response = await send(`${API}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            'Notion-Version': NOTION_VERSION,
            'Content-Type': 'application/json',
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          redirect: 'error',
          signal: AbortSignal.timeout(
            Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now()))
          ),
        })
        if (response.ok) return (await response.json()) as T
      } catch {
        if (!repeatable || attempt >= MAX_ATTEMPTS) throw new NotionError(504, 'network')
      }

      let delay = Math.min(30_000, 500 * 2 ** attempt)
      if (response) {
        const { status } = response
        // 401 은 반영되지 않은 요청이라 새 토큰으로 그대로 다시 보내도 된다
        if (status === 401 && options.renew && !renewed) {
          renewed = true
          const next = await options.renew()
          if (next) {
            token = next
            continue
          }
        }
        const error = (await response.json().catch(() => ({}))) as {
          code?: string
          additional_data?: { rate_limit_reason?: string }
        }
        // 429·529 와 409(동시 수정 충돌)는 반영되지 않은 요청이라 추가 요청도 다시 보낼 수 있다
        const refused = [409, 429, 529].includes(status)
        const blocked = error.additional_data?.rate_limit_reason === 'public_api_request_blocked'
        const retry = !blocked && (refused || (repeatable && status >= 500))
        if (!retry || attempt >= MAX_ATTEMPTS)
          throw new NotionError(status, error.code ?? 'unknown')
        const after = Number(response.headers.get('retry-after'))
        if (after > 0) delay = after * 1000
      }
      if (Date.now() + delay >= deadline) throw new NotionError(504, 'deadline')
      await sleep(delay)
    }
  }

  const append = (parentId: string, children: unknown[], position: Position) =>
    request<{ results: { id: string }[] }>('PATCH', `/blocks/${parentId}/children`, {
      children,
      position,
      // 여러 번에 나눠 쓰므로 페이지를 보는 사람에게 알림이 쏟아지지 않게 한다
      notifications: { mode: 'silent' },
    })

  /**
   * 블록 트리를 제한에 맞게 나눠 순서대로 쓴다. onCreated 는 첫 단계 블록을 만들 때마다 부른다.
   * 두 번째 요청부터는 방금 쓴 블록 뒤에 이어, 그사이 누가 적은 글이 가운데 끼지 않게 한다.
   */
  async function write(
    parentId: string,
    blocks: BlockNode[],
    onWritten: (count: number) => Promise<void> | void = () => {},
    position: Position = { type: 'end' },
    onCreated: (ids: string[]) => void = () => {}
  ): Promise<void> {
    let start = 0
    while (start < blocks.length) {
      const batch: { block: BlockNode; inlined: number }[] = []
      const payload: unknown[] = []
      let total = 0
      let size = 0
      for (const block of blocks.slice(start, start + BATCH_CHILDREN)) {
        const inlined = inlineCount(block)
        const item = sent(block, block.children.slice(0, inlined))
        const itemSize = bytes(item)
        if (batch.length && (total + 1 + inlined > BATCH_BLOCKS || size + itemSize > BATCH_BYTES))
          break
        batch.push({ block, inlined })
        payload.push(item)
        total += 1 + inlined
        size += itemSize
      }
      const { results } = await append(parentId, payload, position)
      onCreated(results.map(({ id }) => id))
      if (results.length !== batch.length) throw new NotionError(502, 'unexpected_response')
      position = { type: 'after_block', after_block: { id: results[results.length - 1].id } }
      await onWritten(total)
      for (const [index, { block, inlined }] of batch.entries()) {
        const rest = block.children.slice(inlined)
        if (rest.length) await write(results[index].id, rest, onWritten)
      }
      start += batch.length
    }
  }

  return {
    me: () =>
      request<{ name?: string | null; bot?: { workspace_name?: string | null } }>(
        'GET',
        '/users/me'
      ),
    block: (id: string) => request<NotionBlock>('GET', `/blocks/${id}`),
    /** 연결이 볼 수 있는 페이지. 검색해도 관련도가 아니라 최근에 고친 순서로. */
    search: (query: string, cursor?: string, pageSize = 30) =>
      request<NotionList<NotionPage>>('POST', '/search', {
        ...(query ? { query } : {}),
        ...(cursor ? { start_cursor: cursor } : {}),
        sort: { timestamp: 'last_edited_time', direction: 'descending' },
        filter: { property: 'object', value: 'page' },
        page_size: pageSize,
      }),
    searchDataSources: (cursor?: string, query = '') =>
      request<NotionList<NotionDataSource>>('POST', '/search', {
        ...(query ? { query } : {}),
        filter: { property: 'object', value: 'data_source' },
        sort: { timestamp: 'last_edited_time', direction: 'descending' },
        page_size: 100,
        ...(cursor ? { start_cursor: cursor } : {}),
      }),
    queryDataSource: (id: string, properties: string[], filter?: unknown, cursor?: string) => {
      const fields = new URLSearchParams(
        properties.map((property) => ['filter_properties', property])
      )
      return request<NotionList<NotionPage>>(
        'POST',
        `/data_sources/${encodeURIComponent(id)}/query?${fields}`,
        {
          result_type: 'page',
          filter,
          page_size: 100,
          ...(cursor ? { start_cursor: cursor } : {}),
        }
      )
    },
    database: (id: string) =>
      request<{ data_sources: { id: string; name: string }[] }>(
        'GET',
        `/databases/${encodeURIComponent(id)}`
      ),
    dataSource: (id: string) =>
      request<NotionDataSource>('GET', `/data_sources/${encodeURIComponent(id)}`),
    page: (id: string, properties: string[] = []) => {
      const fields = new URLSearchParams(
        properties.map((property) => ['filter_properties', property])
      )
      return request<NotionPage>(
        'GET',
        `/pages/${encodeURIComponent(id)}${fields.size ? `?${fields}` : ''}`
      )
    },
    children: (id: string, cursor?: string) =>
      request<{ results: NotionBlock[]; next_cursor: string | null }>(
        'GET',
        `/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`
      ),
    remove: (id: string) => request<unknown>('DELETE', `/blocks/${id}`),
    async insert(parentId: string, block: BlockNode, position: Position): Promise<string> {
      const { results } = await append(parentId, [sent(block)], position)
      if (!results[0]?.id) throw new NotionError(502, 'unexpected_response')
      return results[0].id
    },
    createPage: (pageId: string, title: string) =>
      request<{ id: string; url: string }>('POST', '/pages', {
        parent: { type: 'page_id', page_id: pageId },
        properties: {
          title: { type: 'title', title: [{ type: 'text', text: { content: title } }] },
        },
        notifications: { mode: 'silent' },
      }),
    /** 테이블에 행을 하나 만든다. 적지 않은 칸은 비어 있다. */
    createRow: (dataSourceId: string, properties: Record<string, unknown>) =>
      request<{ id: string; url: string }>('POST', '/pages', {
        parent: { type: 'data_source_id', data_source_id: dataSourceId },
        properties,
        notifications: { mode: 'silent' },
      }),
    write,
  }
}

export type Notion = ReturnType<typeof createNotion>
