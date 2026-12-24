import type { APIGatewayProxyEvent } from 'aws-lambda'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { archiveRevision, revisionFields } from './revision'
import { semanticSearch, type VectorSource } from './semanticSearch'
import {
  buildArchiveDocument,
  searchArchive,
  needsTranscript,
  withTranscriptHits,
  type ArchiveDocument,
  type ArchivePage,
  type SemanticMatch,
} from '../../../src/lib/archive'
import { callerId } from '../shared/owner'
import { loadMessages } from '../shared/messages'

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const headers = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'private, no-store',
}
const respond = (statusCode: number, body: unknown) => ({
  statusCode,
  headers,
  body: JSON.stringify(body),
})
type IndexedDocument = ArchiveDocument & VectorSource

// Always check the current owner on the base table, even on a cache hit or stale GSI entry.
async function documentFor(
  userId: string,
  meetingId: string,
  q = '',
  retry = true
): Promise<IndexedDocument | undefined> {
  const Key = { meetingId }
  const [meeting, cached] = await Promise.all([
    ddb.send(
      new GetCommand({
        TableName: process.env.MEETINGS_TABLE,
        Key,
        ConsistentRead: true,
        ProjectionExpression:
          'userId, title, createdAt, updatedAt, messageCount, briefUpdatedAt, summarizedAt, #summary, brief, hasAudio',
        ExpressionAttributeNames: { '#summary': 'summary' },
      })
    ),
    ddb.send(new GetCommand({ TableName: process.env.ARCHIVE_TABLE, Key, ConsistentRead: true })),
  ])
  const item = meeting.Item
  if (!item || item.userId !== userId) return
  if (item.messageCount === 0 && !item.hasAudio && !item.summary && !item.brief) return
  const revision = archiveRevision(item)
  if (cached.Item?.userId === userId && cached.Item.revision === revision) {
    let vectorStatus: VectorSource['vectorStatus'] =
      cached.Item.vectorRevision === revision
        ? 'ready'
        : cached.Item.vectorFailedAt
          ? 'unavailable'
          : 'indexing'
    // Re-enqueue after a failed stream delivery. Concurrent searches request one retry.
    if (
      process.env.VECTOR_TABLE &&
      vectorStatus !== 'ready' &&
      (cached.Item.vectorQueuedAt ?? 0) < Date.now() - 300_000
    ) {
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: process.env.ARCHIVE_TABLE,
            Key,
            UpdateExpression: 'SET vectorQueuedAt = :now REMOVE vectorFailedAt',
            ConditionExpression:
              'userId = :owner AND revision = :rev AND attribute_not_exists(vectorRevision) AND (attribute_not_exists(vectorQueuedAt) OR vectorQueuedAt < :cutoff)',
            ExpressionAttributeValues: {
              ':owner': userId,
              ':rev': revision,
              ':now': Date.now(),
              ':cutoff': Date.now() - 300_000,
            },
          })
        )
        vectorStatus = 'indexing'
      } catch (err) {
        if ((err as Error).name !== 'ConditionalCheckFailedException') {
          console.warn('Archive vector retry unavailable', (err as Error).name)
          vectorStatus = 'unavailable'
        }
      }
    }
    const doc = cached.Item.document as ArchiveDocument
    const found = needsTranscript(doc, q)
      ? withTranscriptHits(doc, q, await loadMessages(ddb, meetingId))
      : doc
    return { ...found, revision, vectorStatus }
  }

  const messages = await loadMessages(ddb, meetingId)
  const document = buildArchiveDocument(
    {
      meetingId,
      title: item.title || '제목 없는 회의',
      createdAt: item.createdAt || '',
      summary: item.summary,
      brief: item.brief,
    },
    messages
  )
  const names: Record<string, string> = {}
  const values: Record<string, unknown> = { ':owner': userId }
  const checks = revisionFields.map((field, i) => {
    names['#f' + i] = field
    if (item[field] === undefined) return 'attribute_not_exists(#f' + i + ')'
    values[':v' + i] = item[field]
    return '#f' + i + ' = :v' + i
  })
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: process.env.MEETINGS_TABLE,
              Key,
              ConditionExpression: ['userId = :owner', ...checks].join(' AND '),
              ExpressionAttributeNames: names,
              ExpressionAttributeValues: values,
            },
          },
          {
            Put: {
              TableName: process.env.ARCHIVE_TABLE,
              Item: { meetingId, userId, revision, document, vectorQueuedAt: Date.now() },
            },
          },
        ],
      })
    )
  } catch (err) {
    const reasons = (err as { CancellationReasons?: { Code?: string }[] }).CancellationReasons
    if (
      retry &&
      reasons?.some((r) => ['ConditionalCheckFailed', 'TransactionConflict'].includes(r.Code ?? ''))
    ) {
      return documentFor(userId, meetingId, q, false)
    }
    throw err
  }
  const found = needsTranscript(document, q) ? withTranscriptHits(document, q, messages) : document
  return { ...found, revision, vectorStatus: 'indexing' }
}

export async function handler(event: APIGatewayProxyEvent) {
  const userId = callerId(event)
  if (!userId) return respond(401, { error: 'Unauthorized' })
  const { q = '', topic = '', relatedTo = '', cursor = '' } = event.queryStringParameters ?? {}
  if (q.length > 320 || [topic, relatedTo, cursor].some((s) => s.length > 128)) {
    return respond(400, { error: '검색 조건이 너무 깁니다.' })
  }
  try {
    const source = relatedTo ? await documentFor(userId, relatedTo) : undefined
    if (relatedTo && !source) return respond(404, { error: '기준 회의를 찾을 수 없습니다.' })
    // The cursor supplies only a sort position. Its partition always comes from the verified token.
    const page = await ddb.send(
      new QueryCommand({
        TableName: process.env.MEETINGS_TABLE,
        IndexName: 'userId-index',
        KeyConditionExpression: 'userId = :owner',
        ExpressionAttributeValues: { ':owner': userId },
        ProjectionExpression: 'meetingId',
        Limit: 12,
        ...(cursor && { ExclusiveStartKey: { userId, meetingId: cursor } }),
      })
    )
    const docs = await Promise.all(
      (page.Items ?? []).map(({ meetingId }) =>
        meetingId === relatedTo ? source : documentFor(userId, meetingId, q)
      )
    )
    const owned = docs.filter((doc): doc is IndexedDocument => !!doc)
    const candidates = owned.filter(
      (doc) =>
        doc.meetingId !== relatedTo &&
        (!source || doc.topics.some((t) => source.topics.some((s) => s.key === t.key)))
    )
    let matches = new Map<string, SemanticMatch>()
    let semanticStatus: ArchivePage['semanticStatus']
    if (q.trim() && process.env.VECTOR_TABLE) {
      semanticStatus = candidates.some((doc) => doc.vectorStatus === 'unavailable')
        ? 'unavailable'
        : candidates.some((doc) => doc.vectorStatus === 'indexing')
          ? 'indexing'
          : 'ready'
      try {
        matches = await semanticSearch(ddb, userId, q.trim(), candidates, AbortSignal.timeout(5000))
      } catch (err) {
        console.warn(
          'Semantic lookup unavailable',
          err instanceof Error ? err.name : 'UnknownError'
        )
        semanticStatus = 'unavailable'
      }
    }
    const results = searchArchive(owned, { q, topic, relatedTo }, source, matches)
    return respond(200, {
      ...results,
      semanticStatus,
      ...(page.LastEvaluatedKey && { nextCursor: page.LastEvaluatedKey.meetingId }),
    })
  } catch (error) {
    console.error('Archive lookup failed', error instanceof Error ? error.name : 'UnknownError')
    return respond(503, { error: '회의 보관함을 읽지 못했습니다. 다시 시도해 주세요.' })
  }
}
