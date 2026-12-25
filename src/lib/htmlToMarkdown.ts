import { fromDom } from 'hast-util-from-dom'
import { defaultHandlers, toMdast } from 'hast-util-to-mdast'
import { gfmToMarkdown } from 'mdast-util-gfm'
import { toMarkdown } from 'mdast-util-to-markdown'

function textOf(element: Element | null): string {
  return (element?.textContent ?? '').replace(/\s+/g, ' ').trim()
}

function retag(element: Element, tag: string): HTMLElement {
  const replacement = element.ownerDocument.createElement(tag)
  replacement.append(...Array.from(element.childNodes))
  element.replaceWith(replacement)
  return replacement
}

// Only explicit desktop/mobile variants are the same drawing. Keep independent figures in order.
const variantPairs = [
  ['.ov-wide', '.ov-tall'],
  ['.hero-wide', '.hero-tall'],
  ['.hero-d', '.hero-m'],
  ['.map-d', '.map-m'],
  ['.ov-w', '.ov-n'],
]

function describeFigures(root: Element, sourceUrl?: string) {
  const alternate = new Map<SVGElement, SVGElement>()
  root.querySelectorAll('figure').forEach((figure) => {
    for (const [desktop, mobile] of variantPairs) {
      const wide = figure.querySelector<SVGElement>('svg' + desktop)
      const tall = figure.querySelector<SVGElement>('svg' + mobile)
      if (!wide || !tall) continue
      alternate.set(wide, tall)
      tall.remove()
    }
  })

  root.querySelectorAll('svg').forEach((svg) => {
    const figure = svg.closest('figure')
    const captionElement = figure?.querySelector('figcaption')
    const caption = textOf(captionElement ?? null)
    const preceding = figure?.previousElementSibling
    const heading = preceding?.matches('h1,h2,h3,h4,h5,h6') ? textOf(preceding) : ''
    if (caption && caption === heading) captionElement?.remove()
    const other = alternate.get(svg)
    const title =
      textOf(svg.querySelector(':scope > title')) ||
      svg.getAttribute('aria-label')?.trim() ||
      textOf(other?.querySelector(':scope > title') ?? null) ||
      other?.getAttribute('aria-label')?.trim()
    const description =
      textOf(svg.querySelector(':scope > desc')) ||
      textOf(other?.querySelector(':scope > desc') ?? null)
    const paragraphs: HTMLElement[] = []
    for (const text of Array.from(new Set([title, description]))) {
      if (!text || text === caption || text === heading) continue
      const paragraph = root.ownerDocument.createElement('p')
      paragraph.textContent = text
      paragraphs.push(paragraph)
    }
    // Without explanatory text, a set of SVG node names cannot express arrows or branches.
    const hasExplanation = [caption, description].some(
      (text) => text && text !== title && text !== heading
    )
    if (sourceUrl && !hasExplanation) {
      const link = root.ownerDocument.createElement('a')
      const target = new URL(sourceUrl)
      const anchor = (figure ?? svg.parentElement)?.closest('[id]')?.id
      if (anchor) target.hash = anchor
      link.href = target.href
      link.textContent = '원본 그림 보기'
      const paragraph = root.ownerDocument.createElement('p')
      paragraph.append(link)
      paragraphs.push(paragraph)
    }
    svg.replaceWith(...paragraphs)
  })
}

function normalizeSections(root: Element) {
  // Topic cards and numbered overview explanations are sections even when laid out as a list.
  root.querySelectorAll('details > summary').forEach((summary) => {
    if (summary.querySelector('h1,h2,h3,h4,h5,h6'))
      summary.replaceWith(...Array.from(summary.childNodes))
    else retag(summary, summary.parentElement?.matches('.topic') ? 'h3' : 'strong')
  })
  root.querySelectorAll('ol.points, ol.pts, ol.stations').forEach((list) => {
    for (const item of Array.from(list.children)) {
      const heading = item.querySelector('h3,h4') ?? item.querySelector(':scope > div > b')
      if (!heading) continue
      if (heading.tagName === 'B') retag(heading, 'h4')
      const number = item.querySelector(':scope > .num')
      if (number) {
        const text = textOf(number)
        number.remove()
        item.querySelector('h3,h4')?.prepend(text + ' ')
      }
    }
    // Some older .points lists contain ordinary sentences instead of section cards.
    if (Array.from(list.children).every((item) => item.querySelector('h3,h4'))) {
      Array.from(list.children).forEach((item) => retag(item, 'section'))
      retag(list, 'div')
    }
  })
  root.querySelectorAll('.topic-head').forEach((head) => {
    const heading = head.querySelector('h1,h2,h3,h4,h5,h6')
    if (!heading) return
    const time = head.querySelector('.time')
    if (time) {
      heading.append(' ', ...Array.from(time.childNodes))
      time.remove()
    }
  })
}

// Layout labels that CSS separates need boundaries in text. Ordinary inline emphasis (including
// Korean particles immediately following a highlighted word) must retain its original spacing.
function normalizeLabels(root: Element) {
  root.querySelectorAll('span.badge').forEach((badge) => {
    const text = textOf(badge)
    badge.replaceWith(text ? ' [' + text + '] ' : '')
  })
  root
    .querySelectorAll('.rows > li > b + span, .node > small, .st-time > small, span.due')
    .forEach((label) => label.before(' '))
  root
    .querySelectorAll('.items > li > b:first-child, .stats li > b, span.who')
    .forEach((label) => label.after(' '))
  root.querySelectorAll('.pc > .pro, .pc > .con').forEach((item) => {
    item.prepend(item.classList.contains('pro') ? '장점: ' : '단점: ')
  })
  root.querySelectorAll('div.meta > span, .stats > li, .nodes > .node').forEach((item) => {
    if (item.nextElementSibling) item.after(' · ')
  })
  root.querySelectorAll('ul.stats').forEach((stats) => {
    Array.from(stats.children).forEach((item) => retag(item, 'span'))
    retag(stats, 'p')
  })
  root.querySelectorAll('blockquote > .spk, blockquote > .time').forEach((label) => {
    retag(label, 'strong').after(' ')
  })
  root.querySelectorAll('blockquote > .orig').forEach((original) => {
    retag(original, 'em').before(root.ownerDocument.createElement('br'))
  })
  root.querySelectorAll('dl').forEach((dl) => {
    // Both <div><dt>key</dt><dd>value</dd></div> and adjacent dt/dd occur in published pages.
    const definitions = root.ownerDocument.createElement('div')
    let group = root.ownerDocument.createElement('div')
    definitions.append(group)
    let hasValue = false
    dl.querySelectorAll('dt, dd').forEach((entry) => {
      if (entry.closest('dl') !== dl) return
      if (entry.tagName === 'DT') {
        group = root.ownerDocument.createElement('div')
        definitions.append(group)
        group.append(retag(entry, 'strong'), ': ')
        hasValue = false
      } else {
        if (hasValue) group.append(' · ')
        group.append(...Array.from(entry.childNodes))
        hasValue = true
      }
    })
    dl.replaceWith(definitions)
  })
}

export function htmlToMarkdown(html: string, sourceUrl?: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const root = doc.body
  root
    .querySelectorAll(
      'nav, .toc, .legend, .ov-hint, .sec-head > a.anchor, .glyph, [hidden], script, style, template, noscript, iframe'
    )
    .forEach((element) => element.remove())
  root.querySelectorAll('.sec-head > .hint').forEach((hint) => {
    if (textOf(hint) === '주제 제목을 누르면 접고 펼칠 수 있습니다.') hint.remove()
  })
  root.querySelectorAll('p.kicker').forEach((kicker) => {
    if (textOf(kicker) === '미팅록') kicker.remove()
  })
  describeFigures(root, sourceUrl)
  normalizeSections(root)
  root.querySelectorAll('span.num, span.n').forEach((number) => number.remove())
  normalizeLabels(root)

  // Internal navigation URLs belong to the HTML page. Their readable link text is still content.
  root.querySelectorAll('a').forEach((link) => {
    const href = link.getAttribute('href')?.trim()
    if (!href || href.startsWith('#')) {
      link.replaceWith(...Array.from(link.childNodes))
      return
    }
    try {
      const target = new URL(href, sourceUrl)
      if (['https:', 'http:', 'mailto:', 'tel:'].includes(target.protocol)) link.href = target.href
      else link.replaceWith(...Array.from(link.childNodes))
    } catch {
      link.replaceWith(...Array.from(link.childNodes))
    }
  })
  root.querySelectorAll('table > caption').forEach((caption) => {
    caption.parentElement?.before(retag(caption, 'p'))
  })
  // GFM cells occupy one line. Keep a word boundary when the HTML cell stacked its contents.
  root.querySelectorAll('td br, th br').forEach((br) => br.replaceWith(' '))
  root.querySelectorAll('td p, th p, td div, th div').forEach((block) => {
    block.replaceWith(' ', ...Array.from(block.childNodes), ' ')
  })

  const tree = toMdast(fromDom(root), {
    handlers: { mark: defaultHandlers.strong },
    nodeHandlers: { comment: () => undefined },
  })
  return toMarkdown(tree, {
    bullet: '-',
    emphasis: '_',
    listItemIndent: 'one',
    extensions: [gfmToMarkdown({ tablePipeAlign: false })],
  })
}
