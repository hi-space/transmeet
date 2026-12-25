import { buildArchiveDocument, canonicalTopics } from '@/lib/archive'
import type { ArchiveEntries } from '@/lib/archiveLibrary'
import { DEMO_TOPICS, MOCK_MEETINGS } from '@/lib/demoMeetings'

export const demoDocuments = () =>
  MOCK_MEETINGS.map((m) =>
    buildArchiveDocument(
      {
        meetingId: m.id,
        title: m.title,
        createdAt: m.startedAt,
        summary: m.summary,
        brief: m.brief,
      },
      m.messages.map((s) => ({ ...s, originalText: s.original, translatedText: s.translation })),
      canonicalTopics(m.title, DEMO_TOPICS[m.id] ?? [], [])
    )
  )
export const demoArchive: ArchiveEntries | undefined = process.env.NEXT_PUBLIC_API_ENDPOINT
  ? undefined
  : Object.fromEntries(demoDocuments().map((doc) => [doc.meetingId, { stamp: '', doc }]))
