import type { Nodes, PhrasingContent, RootContent, Table } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'

// Markdown → Notion 블록. Notion 의 요청 제한은 https://developers.notion.com/reference/request-limits
const TEXT_MAX = 2000
const RICH_TEXT_MAX = 100
const URL_MAX = 2000

export interface RichText {
  type: 'text'
  text: { content: string; link?: { url: string } }
  annotations?: Partial<Record<'bold' | 'italic' | 'strikethrough' | 'code', boolean>>
}

/** 블록 하나와 그 하위 블록. 하위 블록은 요청 크기에 맞춰 나눠 보내므로 body 와 따로 둔다. */
export interface BlockNode {
  type: string
  body: Record<string, unknown>
  children: BlockNode[]
}

type Style = { annotations: NonNullable<RichText['annotations']>; url?: string }

const node = (type: string, body: Record<string, unknown>, children: BlockNode[] = []): BlockNode => ({
  type,
  body,
  children,
})

/** Notion 이 거절하는 주소가 하나라도 있으면 요청 전체가 400 이 된다. 그런 링크는 글자만 남긴다. */
function safeUrl(url: string): string | undefined {
  try {
    const { protocol } = new URL(url)
    return ['http:', 'https:', 'mailto:'].includes(protocol) && url.length <= URL_MAX ? url : undefined
  } catch {
    return undefined
  }
}

function pushText(out: RichText[], content: string, { annotations, url }: Style) {
  let rest = content
  while (rest) {
    let end = Math.min(TEXT_MAX, rest.length)
    // 이모지처럼 두 칸짜리 글자의 가운데를 자르지 않는다
    if (end < rest.length && /[\uD800-\uDBFF]/.test(rest[end - 1])) end -= 1
    out.push({
      type: 'text',
      text: { content: rest.slice(0, end), ...(url ? { link: { url } } : {}) },
      ...(Object.keys(annotations).length ? { annotations: { ...annotations } } : {}),
    })
    rest = rest.slice(end)
  }
}

function inline(nodes: PhrasingContent[], style: Style = { annotations: {} }): RichText[] {
  const out: RichText[] = []
  const nest = (children: PhrasingContent[], mark: keyof Style['annotations']) =>
    out.push(...inline(children, { ...style, annotations: { ...style.annotations, [mark]: true } }))
  for (const item of nodes) {
    switch (item.type) {
      case 'text':
        // CommonMark 는 `**"결론"**은` 처럼 문장부호 뒤에 한글이 붙은 강조를 인식하지 못한다
        item.value.split(/\*\*(?=\S)(.+?)(?<=\S)\*\*/s).forEach((part, index) =>
          pushText(
            out,
            part,
            index % 2 ? { ...style, annotations: { ...style.annotations, bold: true } } : style
          )
        )
        break
      case 'strong':
        nest(item.children, 'bold')
        break
      case 'emphasis':
        nest(item.children, 'italic')
        break
      case 'delete':
        nest(item.children, 'strikethrough')
        break
      case 'inlineCode':
        pushText(out, item.value, { ...style, annotations: { ...style.annotations, code: true } })
        break
      case 'link':
        out.push(...inline(item.children, { ...style, url: safeUrl(item.url) ?? style.url }))
        break
      case 'image':
        pushText(out, item.alt || item.url, { ...style, url: safeUrl(item.url) })
        break
      case 'break':
        pushText(out, '\n', style)
        break
      case 'html':
        pushText(out, /^<br\s*\/?>$/i.test(item.value) ? '\n' : item.value, style)
        break
      default:
        if ('children' in item) out.push(...inline(item.children as PhrasingContent[], style))
    }
  }
  return out
}

/** 글 조각이 100개를 넘으면 나머지를 같은 종류의 블록으로 잇는다. */
function textBlocks(type: string, text: RichText[], extra: Record<string, unknown> = {}): BlockNode[] {
  const out: BlockNode[] = []
  for (let i = 0; i === 0 || i < text.length; i += RICH_TEXT_MAX) {
    out.push(node(type, { rich_text: text.slice(i, i + RICH_TEXT_MAX), ...extra }))
  }
  return out
}

/** 첫 문단은 블록의 글로, 나머지는 하위 블록으로. */
function container(type: string, children: RootContent[], extra: Record<string, unknown> = {}): BlockNode[] {
  const [first, ...rest] = children
  const own = first?.type === 'paragraph'
  const blocks = textBlocks(type, own ? inline(first.children) : [], extra)
  blocks[blocks.length - 1].children.push(...convert(own ? rest : children))
  return blocks
}

function table(item: Table): BlockNode[] {
  const rows = item.children.map((row) =>
    row.children.map((cell) => inline(cell.children).slice(0, RICH_TEXT_MAX))
  )
  const width = Math.max(1, ...rows.map((cells) => cells.length))
  // 머리글이 없는 표는 빈 머리글 줄로 넘어온다(htmlToMarkdown)
  const header = !!rows[0]?.some((cells) => cells.length)
  const body = header ? rows : rows.slice(1)
  if (!body.length) return []
  return [
    node(
      'table',
      { table_width: width, has_column_header: header, has_row_header: false },
      body.map((cells) =>
        node('table_row', { cells: Array.from({ length: width }, (_, i) => cells[i] ?? []) })
      )
    ),
  ]
}

function convert(items: Nodes[]): BlockNode[] {
  return items.flatMap((item): BlockNode[] => {
    switch (item.type) {
      case 'heading':
        return textBlocks(`heading_${Math.min(item.depth, 4)}`, inline(item.children))
      case 'paragraph': {
        const text = inline(item.children)
        return text.length ? textBlocks('paragraph', text) : []
      }
      case 'list':
        return item.children.flatMap((entry) =>
          typeof entry.checked === 'boolean'
            ? container('to_do', entry.children, { checked: entry.checked })
            : container(item.ordered ? 'numbered_list_item' : 'bulleted_list_item', entry.children)
        )
      case 'blockquote':
        return container('quote', item.children)
      case 'code': {
        const text: RichText[] = []
        pushText(text, item.value, { annotations: {} })
        return textBlocks('code', text, {
          language: item.lang === 'mermaid' ? 'mermaid' : 'plain text',
        })
      }
      case 'table':
        return table(item)
      case 'thematicBreak':
        return [node('divider', {})]
      case 'html': {
        const text: RichText[] = []
        pushText(text, item.value, { annotations: {} })
        return textBlocks('paragraph', text)
      }
      default:
        return 'children' in item ? convert(item.children as Nodes[]) : []
    }
  })
}

export function markdownToBlocks(markdown: string): BlockNode[] {
  return convert(
    fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children
  )
}

export function toggle(label: string, children: BlockNode[] = []): BlockNode {
  const text: RichText[] = []
  pushText(text, label, { annotations: {} })
  return node('toggle', { rich_text: text.slice(0, RICH_TEXT_MAX) }, children)
}

/** 접지 않고 펼쳐 넣을 때: 구분선, 회의 제목, 한 단계씩 내린 본문. */
export const divider = () => node('divider', {})

export function section(label: string, blocks: BlockNode[]): BlockNode[] {
  const text: RichText[] = []
  pushText(text, label, { annotations: {} })
  return [
    divider(),
    node('heading_2', { rich_text: text.slice(0, RICH_TEXT_MAX) }),
    ...blocks.map((block) => {
      const level = /^heading_(\d)$/.exec(block.type)?.[1]
      return level ? { ...block, type: `heading_${Math.min(4, Number(level) + 1)}` } : block
    }),
  ]
}

export const countBlocks = (blocks: BlockNode[]): number =>
  blocks.reduce((sum, block) => sum + 1 + countBlocks(block.children), 0)
