import { createHash } from 'node:crypto'
import { VECTOR_VERSION } from './vectorConfig'

export const revisionFields = [
  'updatedAt',
  'messageCount',
  'briefUpdatedAt',
  'summarizedAt',
  'title',
] as const
export function archiveRevision(item: Record<string, unknown>) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        2,
        VECTOR_VERSION,
        ...revisionFields.map((k) => item[k]),
        item.brief,
        item.summary,
      ])
    )
    .digest('hex')
}
