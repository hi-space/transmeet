import type { Meeting } from '@/types/meeting'

export const DEMO_TOPICS: Record<string, { label: string; aliases: string[] }[]> = {
  m1: [
    { label: 'Q1 대시보드', aliases: ['Q1 dashboard'] },
    { label: '온보딩 재설계', aliases: [] },
  ],
  m2: [
    { label: 'Q1 대시보드', aliases: ['Q1 dashboard'] },
    { label: '디자인 시스템', aliases: ['design system'] },
  ],
}

export const MOCK_MEETINGS: Meeting[] = [
  {
    id: 'm1',
    title: 'Product Review',
    startedAt: '2026-03-17T09:00:00',
    messages: [
      {
        id: '1',
        speaker: 'speaker1',
        original: "Good morning everyone, let's get started with today's product review.",
        translation: '좋은 아침입니다 여러분, 오늘 제품 리뷰를 시작하겠습니다.',
        timestamp: '2026-03-17T09:01:00',
      },
      {
        id: '2',
        speaker: 'me',
        original: 'Good morning! Ready when you are.',
        translation: '좋은 아침이에요! 언제든지 준비됐습니다.',
        timestamp: '2026-03-17T09:01:30',
      },
      {
        id: '3',
        speaker: 'speaker2',
        original: "I've prepared the Q1 dashboard. Let me share my screen.",
        translation: '1분기 대시보드를 준비했습니다. 화면을 공유할게요.',
        timestamp: '2026-03-17T09:02:00',
      },
    ],
    summary: `## 회의 개요\n- 주제: Q1 제품 리뷰\n- 참석자: Speaker 1 (발표자), Me (참석자), Speaker 2\n\n## 주요 논의 사항\n- Q1 대시보드 공유 및 전환율 검토\n\n## 결정 사항\n- Q1 전환율 12% 증가 확인\n- 온보딩 재설계가 주요 성과 요인으로 인정\n\n## Action Items\n- Q2 목표: 전환율 최적화 진행`,
  },
  {
    id: 'm2',
    title: 'Design Sync',
    brief: 'Q1 대시보드에 반영할 온보딩 전환율 지표를 검토했습니다.',
    startedAt: '2026-03-16T14:00:00',
    messages: [
      {
        id: '4',
        speaker: 'speaker1',
        original: 'The new design system looks fantastic!',
        translation: '새 디자인 시스템이 정말 훌륭합니다!',
        timestamp: '2026-03-16T14:01:00',
      },
      {
        id: '5',
        speaker: 'speaker2',
        original: 'Track onboarding conversion in the Q1 dashboard before the product review.',
        translation: '제품 리뷰 전에 Q1 대시보드에서 온보딩 전환율을 확인합시다.',
        timestamp: '2026-03-16T14:02:00',
      },
    ],
  },
  {
    id: 'm3',
    title: 'Team Standup',
    startedAt: '2026-03-15T10:00:00',
    messages: [],
  },
]
