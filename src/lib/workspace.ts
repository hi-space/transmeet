export const utilityTabs = [
  { value: 'info', label: '회의 정보', icon: 'calendar' },
  { value: 'notes', label: '메모', icon: 'notes' },
  { value: 'summary', label: '요약', icon: 'summary' },
  { value: 'page', label: '회의록', icon: 'page' },
] as const

export type UtilityTab = (typeof utilityTabs)[number]['value']
export type WorkspaceTab = 'voice' | UtilityTab

/**
 * Decide which utility content is visible when desktop and mobile share panels.
 * Background summary requests may change desktopTab while a reader uses another tab.
 */
export function getVisibleUtilityTab(
  isDesktop: boolean,
  activeTab: WorkspaceTab,
  desktopTab: UtilityTab
): UtilityTab {
  // The desktop utility can update beside the conversation. On mobile, honor
  // the selected tab so a background summary never replaces notes or a page.
  if (isDesktop || activeTab === 'voice') return desktopTab
  return activeTab
}
