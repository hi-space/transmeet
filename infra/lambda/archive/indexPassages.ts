import type { DynamoDBStreamEvent } from 'aws-lambda'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import { loadMessages } from '../shared/messages'
import { embed } from './embedding'
import { passages } from './passages'
import { archiveRevision } from './revision'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))
type Writes = NonNullable<TransactWriteCommandInput['TransactItems']>

async function storedPassages(meetingId: string) {
  const rows = new Map<string, { revision: string; userId: string }>()
  let cursor: Record<string, unknown> | undefined
  do {
    const page = await db.send(
      new QueryCommand({
        TableName: process.env.VECTOR_TABLE,
        KeyConditionExpression: 'meetingId = :id',
        ExpressionAttributeValues: { ':id': meetingId },
        ProjectionExpression: 'chunkId, revision, userId',
        ConsistentRead: true,
        ExclusiveStartKey: cursor,
      })
    )
    for (const row of page.Items ?? [])
      rows.set(row.chunkId, { revision: row.revision, userId: row.userId })
    cursor = page.LastEvaluatedKey
  } while (cursor)
  return rows
}

interface Snapshot {
  revision: string
  userId: string
  vectorRevision?: string
  vectorFailedAt?: number
}

async function reconcile(meetingId: string, archive?: Snapshot) {
  const Key = { meetingId }
  const guard = archive
    ? {
        ConditionExpression: 'userId = :owner AND revision = :rev',
        ExpressionAttributeValues: { ':owner': archive.userId, ':rev': archive.revision },
      }
    : { ConditionExpression: 'attribute_not_exists(meetingId)' }
  // An old stream event can arrive after deletion, recreation or a newer archive write.
  async function write(writes: Writes) {
    if (writes.length)
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            { ConditionCheck: { TableName: process.env.ARCHIVE_TABLE, Key, ...guard } },
            ...writes,
          ],
        })
      )
  }
  const rows = await storedPassages(meetingId)
  if (archive) {
    const { Item: meeting } = await db.send(
      new GetCommand({
        TableName: process.env.MEETINGS_TABLE,
        Key,
        ConsistentRead: true,
        ProjectionExpression:
          'userId, title, updatedAt, messageCount, briefUpdatedAt, summarizedAt, #s, brief',
        ExpressionAttributeNames: { '#s': 'summary' },
      })
    )
    if (
      !meeting ||
      meeting.userId !== archive.userId ||
      archiveRevision(meeting) !== archive.revision
    )
      return
    const chunks = passages(await loadMessages(db, meetingId))
    for (let i = 0; i < chunks.length; i += 24) {
      const group = chunks.slice(i, i + 24)
      const missing = group.filter((chunk) => rows.get(chunk.chunkId)?.userId !== archive.userId)
      const vectors = missing.length
        ? await embed(
            missing.map((c) => c.text),
            'search_document'
          )
        : []
      const writes: Writes = missing.map((c, j) => ({
        Put: {
          TableName: process.env.VECTOR_TABLE,
          Item: {
            ...Key,
            chunkId: c.chunkId,
            userId: archive.userId,
            revision: archive.revision,
            refs: c.refs,
            embedding: vectors[j],
          },
        },
      }))
      for (const { chunkId } of group) {
        const existing = rows.get(chunkId)
        if (
          existing &&
          existing.userId === archive.userId &&
          existing.revision !== archive.revision
        ) {
          writes.push({
            Update: {
              TableName: process.env.VECTOR_TABLE,
              Key: { meetingId, chunkId },
              UpdateExpression: 'SET revision = :rev',
              ConditionExpression: 'attribute_exists(chunkId)',
              ExpressionAttributeValues: { ':rev': archive.revision },
            },
          })
        }
        rows.delete(chunkId)
      }
      await write(writes)
    }
  }
  const obsolete = Array.from(rows.keys())
  for (let i = 0; i < obsolete.length; i += 80) {
    await write(
      obsolete.slice(i, i + 80).map((chunkId) => ({
        Delete: {
          TableName: process.env.VECTOR_TABLE,
          Key: { meetingId, chunkId },
        },
      }))
    )
  }
  if (archive)
    await db.send(
      new UpdateCommand({
        TableName: process.env.ARCHIVE_TABLE,
        Key,
        ...guard,
        UpdateExpression: 'SET vectorRevision = :rev REMOVE vectorFailedAt',
      })
    )
}

export async function handler(event: DynamoDBStreamEvent) {
  for (const record of event.Records) {
    const meetingId = record.dynamodb?.Keys?.meetingId?.S
    if (!meetingId) throw new Error('Missing meeting key in archive stream')
    const Key = { meetingId }
    const { Item } = await db.send(
      new GetCommand({
        TableName: process.env.ARCHIVE_TABLE,
        Key,
        ConsistentRead: true,
        ProjectionExpression: 'userId, revision, vectorRevision, vectorFailedAt',
      })
    )
    const archive = Item as Snapshot | undefined
    if (archive && archive.revision === archive.vectorRevision) continue
    try {
      await reconcile(meetingId, archive)
    } catch (err) {
      const e = err as { name: string; CancellationReasons?: { Code: string }[] }
      if (
        e.name === 'ConditionalCheckFailedException' ||
        e.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed'
      )
        continue
      // Report an actual outage while the stream retries. Write the marker only once per revision.
      if (archive && !archive.vectorFailedAt) {
        try {
          await db.send(
            new UpdateCommand({
              TableName: process.env.ARCHIVE_TABLE,
              Key,
              UpdateExpression: 'SET vectorFailedAt = :now',
              ConditionExpression:
                'userId = :owner AND revision = :rev AND attribute_not_exists(vectorRevision) AND attribute_not_exists(vectorFailedAt)',
              ExpressionAttributeValues: {
                ':owner': archive.userId,
                ':rev': archive.revision,
                ':now': Date.now(),
              },
            })
          )
        } catch (markerError) {
          if ((markerError as Error).name !== 'ConditionalCheckFailedException') throw markerError
        }
      }
      throw err
    }
  }
}
