// 회의 페이지 스타일. 값은 agent/runtime/graph.py STYLES, backend/app/page_agent.py PAGE_STYLES 와 같다.
export const PAGE_STYLES = [
  {
    value: 'visual',
    label: '기술 미팅',
    description: '구조 그림과 기술 설명 중심',
  },
  {
    value: 'business',
    label: '비즈니스 미팅',
    description: '사업 현황과 전략 판단 중심',
  },
] as const

export type PageStyle = (typeof PAGE_STYLES)[number]['value']
export const DEFAULT_PAGE_STYLE: PageStyle = 'visual'

export function isPageStyle(value: unknown): value is PageStyle {
  return PAGE_STYLES.some((style) => style.value === value)
}

/** 회의에서 고른 값이 없으면 설정의 기본 스타일을 쓴다 */
export function normalizePageStyle(
  value: unknown,
  fallback: PageStyle = DEFAULT_PAGE_STYLE
): PageStyle {
  return isPageStyle(value) ? value : fallback
}

export function pageStyleLabel(value: unknown): string {
  const style = normalizePageStyle(value)
  return PAGE_STYLES.find((option) => option.value === style)!.label
}
