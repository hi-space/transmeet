'use client'

import Tabs from '@/components/ui/Tabs'
import { utilityTabs, type WorkspaceTab } from '@/lib/workspace'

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
    <div className="shrink-0 bg-panel lg:hidden">
      <Tabs
        label="회의 화면"
        value={activeTab}
        onChange={onTabChange}
        items={[
          ...utilityTabs.map((tab) => ({
            ...tab,
            badge: (tab.value === 'notes' && hasNewNotes) || (tab.value === 'page' && hasNewPage),
            panelId: 'meeting-utility-panel',
          })),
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
        ]}
        className="rounded-none px-3 [&_.ui-tab]:min-h-11 [&_.ui-tab]:flex-auto [&_.ui-tab]:gap-1 [&_.ui-tab]:whitespace-nowrap [&_.ui-tab]:px-1 [&_.ui-tab_svg]:hidden min-[480px]:[&_.ui-tab_svg]:block"
      />
    </div>
  )
}
