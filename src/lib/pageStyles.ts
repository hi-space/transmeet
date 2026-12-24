// 회의 페이지 스타일. 값은 agent/runtime/graph.py STYLES, backend/app/page_agent.py PAGE_STYLES 와 같다.
export const PAGE_STYLES = [
  {
    value: 'visual',
    label: '기술 미팅',
    description: '전체 구조 그림과 주제별 기술 설명을 중심으로 정리합니다.',
  },
  {
    value: 'business',
    label: '비즈니스 미팅',
    description: '할 일, 결정, 조건을 먼저 보여주고 전략 판단을 더합니다.',
  },
] as const

export type PageStyle = (typeof PAGE_STYLES)[number]['value']
export const DEFAULT_PAGE_STYLE: PageStyle = 'visual'

export function isPageStyle(value: unknown): value is PageStyle {
  return PAGE_STYLES.some((style) => style.value === value)
}

export function normalizePageStyle(value: unknown): PageStyle {
  return isPageStyle(value) ? value : DEFAULT_PAGE_STYLE
}

export function pageStyleLabel(value: unknown): string {
  const style = normalizePageStyle(value)
  return PAGE_STYLES.find((option) => option.value === style)!.label
}
