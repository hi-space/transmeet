import { BatchGetCommand, QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import type { ArchiveDocument } from '../../../src/lib/archive'

export type Meeting = Pick<
  ArchiveDocument,
  'meetingId' | 'title' | 'group' | 'createdAt' | 'overview' | 'digest' | 'vector'
>

/** 이 사용자의 모든 회의에서 AI가 정리한 내용. 발언은 읽지 않는다. */
export async function ownedMeetings(
  db: DynamoDBDocumentClient,
  userId: string,
  signal: AbortSignal
) {
  const ids: string[] = []
  let cursor: Record<string, unknown> | undefined
  do {
    const page = await db.send(
      new QueryCommand({
        TableName: process.env.MEETINGS_TABLE,
        IndexName: 'userId-index',
        KeyConditionExpression: 'userId = :owner',
        ExpressionAttributeValues: { ':owner': userId },
        ProjectionExpression: 'meetingId',
        ExclusiveStartKey: cursor,
      }),
      { abortSignal: signal }
    )
    ids.push(...(page.Items ?? []).map((item) => item.meetingId as string))
    cursor = page.LastEvaluatedKey
  } while (cursor)
  const table = process.env.ARCHIVE_TABLE!
  async function read(keys: string[]) {
    const found: Meeting[] = []
    let pending = keys.map((meetingId) => ({ meetingId }))
    for (let attempt = 0; pending.length; attempt++) {
      const result = await db.send(
        new BatchGetCommand({
          RequestItems: {
            [table]: {
              Keys: pending,
              ProjectionExpression:
                'userId, #d.meetingId, #d.title, #d.#g, #d.createdAt, #d.overview, #d.digest, #d.#v',
              ExpressionAttributeNames: { '#d': 'document', '#g': 'group', '#v': 'vector' },
            },
          },
        }),
        { abortSignal: signal }
      )
      for (const row of result.Responses?.[table] ?? [])
        if (row.userId === userId && row.document) found.push(row.document as Meeting)
      pending = (result.UnprocessedKeys?.[table]?.Keys ?? []) as typeof pending
      if (pending.length && attempt >= 4) throw new Error('Could not read meetings')
      if (pending.length) await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt))
    }
    return found
  }
  const parts: string[][] = []
  for (let i = 0; i < ids.length; i += 100) parts.push(ids.slice(i, i + 100))
  return (await Promise.all(parts.map(read))).flat()
}
