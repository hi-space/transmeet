import type { BlockContent, List, ListItem, PhrasingContent, Root, RootContent } from 'mdast'

const BR = /^<br\s*\/?>$/i
const BULLET = /^\s*[-•*]\s+/

type Parent = { type: string; children: RootContent[] }

const isBreak = (node: RootContent) =>
  node.type === 'break' || (node.type === 'html' && BR.test(node.value))

/** `<br>` 로 나뉜 표 칸을 줄 단위로 자른다. 빈 줄은 버린다. */
function splitLines(children: PhrasingContent[]): PhrasingContent[][] {
  const lines: PhrasingContent[][] = [[]]
  for (const child of children) {
    if (isBreak(child)) lines.push([])
    else lines[lines.length - 1].push(child)
  }
  for (const line of lines) {
    const last = line[line.length - 1]
    if (last?.type === 'text') line[line.length - 1] = { ...last, value: last.value.trimEnd() }
  }
  return lines.filter((line) => line.some((node) => node.type !== 'text' || node.value.trim()))
}

/** "- 항목" 줄이면 기호를 뗀 내용을, 아니면 null 을 준다. */
function bulletContent(line: PhrasingContent[]): PhrasingContent[] | null {
  const [first, ...rest] = line
  if (first?.type !== 'text' || !BULLET.test(first.value)) return null
  return [{ ...first, value: first.value.replace(BULLET, '') }, ...rest]
}

/** 마크다운 표는 칸 안에 목록을 쓸 수 없어 모델이 `<br>- ` 로 흉내 낸다. 진짜 목록으로 되돌린다. */
function cellContent(children: PhrasingContent[]): (PhrasingContent | BlockContent)[] {
  const out: (PhrasingContent | BlockContent)[] = []
  let list: List | null = null
  for (const line of splitLines(children)) {
    const content = bulletContent(line)
    if (content) {
      if (!list) {
        list = { type: 'list', ordered: false, spread: false, children: [] }
        out.push(list)
      }
      const item: ListItem = {
        type: 'listItem',
        spread: false,
        children: [{ type: 'paragraph', children: content }],
      }
      list.children.push(item)
    } else {
      if (out.length > 0 && !list) out.push({ type: 'break' })
      list = null
      out.push(...line)
    }
  }
  return out
}

function visit(parent: Parent) {
  if (parent.type === 'tableCell' && parent.children.some(isBreak)) {
    parent.children = cellContent(parent.children as PhrasingContent[]) as RootContent[]
    return
  }
  parent.children = parent.children.map((node) => (isBreak(node) ? { type: 'break' } : node))
  for (const node of parent.children) if ('children' in node) visit(node as Parent)
}

/** `<br>` 만 줄바꿈으로 살린다. 다른 HTML 태그는 지금처럼 글자로 남는다. */
export default function remarkLineBreaks() {
  return (tree: Root) => visit(tree)
}
