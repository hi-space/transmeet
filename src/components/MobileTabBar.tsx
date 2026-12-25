'use client'

import Tabs from '@/components/ui/Tabs'

import type { WorkspaceTab } from '@/lib/workspace'

interface Props {
  activeTab: WorkspaceTab
  onTabChange: (tab: WorkspaceTab) => void
  hasNewVoice?: boolean
  hasNewNotes?: boolean
  hasNewPage?: boolean
  showConversation?: boolean
}

export default function MobileTabBar({
  activeTab,
  onTabChange,
  hasNewVoice,
  hasNewNotes,
  hasNewPage,
  showConversation = true,
}: Props) {
  return (
    <div className="shrink-0 bg-panel px-2 lg:hidden">
      <Tabs
        label="회의 화면"
        value={activeTab}
        onChange={onTabChange}
        items={[
          ...(showConversation
            ? [
                {
                  value: 'voice' as const,
                  label: '대화',
                  icon: 'waveform' as const,
                  badge: hasNewVoice,
                  panelId: 'meeting-voice-panel',
                },
              ]
            : []),
          {
            value: 'notes',
            label: '내 메모',
            icon: 'notes',
            badge: hasNewNotes,
            panelId: 'meeting-utility-panel',
          },
          { value: 'summary', label: '요약', icon: 'summary', panelId: 'meeting-utility-panel' },
          {
            value: 'page',
            label: '회의 페이지',
            icon: 'page',
            badge: hasNewPage,
            panelId: 'meeting-utility-panel',
          },
          { value: 'info', label: '회의 정보', icon: 'calendar', panelId: 'meeting-utility-panel' },
        ]}
        className="[&_.ui-tab]:min-h-11 [&_.ui-tab]:flex-auto [&_.ui-tab]:gap-1 [&_.ui-tab]:whitespace-nowrap [&_.ui-tab]:px-1 [&_.ui-tab_svg]:hidden min-[480px]:[&_.ui-tab_svg]:block"
      />
    </div>
  )
}
