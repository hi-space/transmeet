import type { APIGatewayProxyEvent } from 'aws-lambda'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { createHash } from 'node:crypto'
import { archiveRevision, revisionFields } from './revision'
import { loadTagRules, rulesStamp, saveTagRules } from './tagRules'
import { answerFromArchive, parseAsk } from './ask'
import { parseGroupRequest, suggestGroups } from './groups'
import { parseTidyRequest, suggestTidyTags } from './tidyTags'
import { topicsSource } from './topics'
import { applyTagRules, parseTagChanges } from '../../../src/lib/tagRules'
import { semanticSearch, type VectorSource } from './semanticSearch'
import {
  buildTaggedDocument,
  libraryDocument,
  namedTopics,
  needsVector,
  searchArchive,
  needsTranscript,
  withTranscriptHits,
  type ArchiveDocument,
  type ArchivePage,
  type ExtractedTags,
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
type IndexedDocument = ArchiveDocument & VectorSource & { topicsPending: boolean; stamp: string }

// Changes whenever a meeting's archived document could.
const archiveStamp = (item: Record<string, unknown>) =>
  createHash('sha256')
    .update(archiveRevision(item) + topicsSource(item))
    .digest('hex')
    .slice(0, 16)

async function archiveStamps(userId: string, suffix: string) {
  const stamps: Record<string, string> = {}
  const table = process.env.MEETINGS_TABLE!
  let cursor: Record<string, unknown> | undefined
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: table,
        IndexName: 'userId-index',
        KeyConditionExpression: 'userId = :owner',
        ExpressionAttributeValues: { ':owner': userId },
        ProjectionExpression: 'meetingId',
        Limit: 100,
        ExclusiveStartKey: cursor,
      })
    )
    cursor = page.LastEvaluatedKey
    let pending = (page.Items ?? []).map(({ meetingId }) => ({ meetingId }))
    for (let attempt = 0; pending.length; attempt++) {
      const result = await ddb.send(
        new BatchGetCommand({
          RequestItems: {
            [table]: {
              Keys: pending,
              ConsistentRead: true,
              ProjectionExpression:
                'meetingId, userId, title, updatedAt, messageCount, briefUpdatedAt, summarizedAt, #summary, brief, #group',
              ExpressionAttributeNames: { '#summary': 'summary', '#group': 'group' },
            },
          },
        })
      )
      for (const item of result.Responses?.[table] ?? [])
        if (item.userId === userId) stamps[item.meetingId] = archiveStamp(item) + suffix
      pending = (result.UnprocessedKeys?.[table]?.Keys ?? []) as typeof pending
      if (pending.length && attempt >= 4) throw new Error('Could not read archive stamps')
      if (pending.length) await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt))
    }
  } while (cursor)
  return stamps
}

// Always check the current owner on the base table, even on a cache hit or stale GSI entry.
async function storedDocument(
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
          'userId, title, createdAt, updatedAt, messageCount, briefUpdatedAt, summarizedAt, #summary, brief, hasAudio, tags, #group',
        ExpressionAttributeNames: { '#summary': 'summary', '#group': 'group' },
      })
    ),
    ddb.send(new GetCommand({ TableName: process.env.ARCHIVE_TABLE, Key, ConsistentRead: true })),
  ])
  const item = meeting.Item
  if (!item || item.userId !== userId) return
  if (item.messageCount === 0 && !item.hasAudio && !item.summary && !item.brief) return
  const revision = archiveRevision(item)
  const topicSource = topicsSource(item)
  const stamp = archiveStamp(item)
  const title = item.title || '제목 없는 회의'
  if (cached.Item?.userId === userId && cached.Item.revision === revision) {
    const topicsPending =
      cached.Item.topicsSource !== topicSource || needsVector(cached.Item.extracted)
    let vectorStatus: VectorSource['vectorStatus'] =
      cached.Item.vectorRevision === revision
        ? 'ready'
        : cached.Item.vectorFailedAt
          ? 'unavailable'
          : 'indexing'
    // Re-enqueue after a failed stream delivery. Concurrent searches request one retry.
    if (
      process.env.VECTOR_TABLE &&
      (vectorStatus !== 'ready' || topicsPending) &&
      (cached.Item.vectorQueuedAt ?? 0) < Date.now() - 300_000
    ) {
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: process.env.ARCHIVE_TABLE,
            Key,
            UpdateExpression: 'SET vectorQueuedAt = :now REMOVE vectorFailedAt',
            ConditionExpression:
              'userId = :owner AND revision = :rev AND (attribute_not_exists(vectorQueuedAt) OR vectorQueuedAt < :cutoff)',
            ExpressionAttributeValues: {
              ':owner': userId,
              ':rev': revision,
              ':now': Date.now(),
              ':cutoff': Date.now() - 300_000,
            },
          })
        )
        if (vectorStatus !== 'ready') vectorStatus = 'indexing'
      } catch (err) {
        if ((err as Error).name !== 'ConditionalCheckFailedException') {
          console.warn('Archive vector retry unavailable', (err as Error).name)
          if (vectorStatus !== 'ready') vectorStatus = 'unavailable'
        }
      }
    }
    const doc = { ...(cached.Item.document as ArchiveDocument) }
    // Documents written before topic extraction hold frequent words instead of topics.
    if (!cached.Item.topicsSource) doc.topics = namedTopics(title, item.group)
    const found = needsTranscript(doc, q)
      ? withTranscriptHits(doc, q, await loadMessages(ddb, meetingId))
      : doc
    return { ...found, revision, stamp, vectorStatus, topicsPending }
  }

  const messages = await loadMessages(ddb, meetingId)
  // Carry extracted topics across unrelated edits. The worker replaces them if their source changed.
  const previous =
    cached.Item?.userId === userId && cached.Item.topicsSource ? cached.Item : undefined
  // Archives written before the digest hold only the finished topics.
  const extracted: ExtractedTags | undefined =
    previous && (previous.extracted ?? { topics: previous.document.topics })
  const document = buildTaggedDocument(
    {
      meetingId,
      title,
      group: item.group,
      createdAt: item.createdAt || '',
      summary: item.summary,
      brief: item.brief,
      tags: item.tags,
    },
    messages,
    extracted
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
              Item: {
                meetingId,
                userId,
                revision,
                document,
                vectorQueuedAt: Date.now(),
                ...(previous && { topicsSource: previous.topicsSource, extracted }),
              },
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
      return storedDocument(userId, meetingId, q, false)
    }
    throw err
  }
  const found = needsTranscript(document, q) ? withTranscriptHits(document, q, messages) : document
  return {
    ...found,
    revision,
    stamp,
    vectorStatus: 'indexing',
    topicsPending: previous?.topicsSource !== topicSource || needsVector(extracted),
  }
}

async function manageTags(event: APIGatewayProxyEvent, userId: string) {
  if (event.httpMethod === 'GET') return respond(200, { rules: await loadTagRules(ddb, userId) })
  let body: Record<string, unknown>
  try {
    body = JSON.parse(event.body ?? '{}') ?? {}
  } catch {
    return respond(400, { error: 'Invalid request body' })
  }
  try {
    if (event.httpMethod === 'PUT') {
      const changes = parseTagChanges(body.changes)
      if (!changes) return respond(400, { error: 'Invalid tag changes' })
      await saveTagRules(ddb, userId, changes)
      return respond(200, { saved: changes.length })
    }
    const request = parseTidyRequest(body)
    if (!request) return respond(400, { error: 'Invalid tag list' })
    return respond(200, await suggestTidyTags(request))
  } catch (error) {
    console.error('Tag management failed', error instanceof Error ? error.name : 'UnknownError')
    return respond(503, { error: '태그를 정리하지 못했습니다. 다시 시도해 주세요.' })
  }
}

// POST /archive/ask and /archive/groups: both read many meetings and wait for a model.
async function consult(event: APIGatewayProxyEvent, userId: string) {
  let body: Record<string, unknown>
  try {
    body = JSON.parse(event.body ?? '{}') ?? {}
  } catch {
    return respond(400, { error: 'Invalid request body' })
  }
  const asking = event.resource.endsWith('/ask')
  try {
    if (asking) {
      const request = parseAsk(body)
      if (!request) return respond(400, { error: '질문을 320자 안으로 적어 주세요.' })
      return respond(
        200,
        await answerFromArchive(ddb, userId, request, AbortSignal.timeout(26_000))
      )
    }
    const ids = parseGroupRequest(body)
    if (!ids) return respond(400, { error: 'Invalid meeting list' })
    return respond(200, { suggestions: await suggestGroups(ddb, userId, ids) })
  } catch (error) {
    const name = error instanceof Error ? error.name : 'UnknownError'
    console.error(asking ? 'Archive answer failed' : 'Group suggestion failed', name)
    return respond(503, {
      error: asking
        ? '답변을 만들지 못했습니다. 다시 시도해 주세요.'
        : '그룹을 추천하지 못했습니다. 다시 시도해 주세요.',
    })
  }
}

export async function handler(event: APIGatewayProxyEvent) {
  const userId = callerId(event)
  if (!userId) return respond(401, { error: 'Unauthorized' })
  if (event.resource?.endsWith('/tags')) return manageTags(event, userId)
  if (/\/(ask|groups)$/.test(event.resource ?? '')) return consult(event, userId)
  const {
    q = '',
    topic = '',
    relatedTo = '',
    cursor = '',
    stamps,
    ids,
  } = event.queryStringParameters ?? {}
  const requested = ids ? Array.from(new Set(ids.split(','))) : []
  if (requested.length > 12 || requested.some((id) => !id || id.length > 128)) {
    return respond(400, { error: '회의는 한 번에 12건까지 조회할 수 있습니다.' })
  }
  if (q.length > 320 || [topic, relatedTo, cursor].some((s) => s.length > 128)) {
    return respond(400, { error: '검색 조건이 너무 깁니다.' })
  }
  try {
    const rules = await loadTagRules(ddb, userId)
    const suffix = rulesStamp(rules)
    // Stored tags keep the names the model gave. Readers see the owner's current names.
    const documentFor = async (owner: string, meetingId: string, text = '') => {
      const doc = await storedDocument(owner, meetingId, text)
      return doc && { ...applyTagRules(doc, rules), stamp: doc.stamp + suffix }
    }
    if (stamps) return respond(200, { stamps: await archiveStamps(userId, suffix) })
    if (requested.length) {
      const found = await Promise.all(requested.map((id) => documentFor(userId, id)))
      const entries: Record<string, unknown> = {}
      for (const doc of found) {
        if (!doc) continue
        const { revision: _r, vectorStatus: _v, stamp, topicsPending, ...document } = doc
        entries[doc.meetingId] = {
          stamp,
          doc: libraryDocument(document),
          ...(topicsPending && { topicsPending }),
        }
      }
      return respond(200, { entries })
    }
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
      topicsPending: owned.some((doc) => doc.topicsPending) || !!source?.topicsPending,
      ...(page.LastEvaluatedKey && { nextCursor: page.LastEvaluatedKey.meetingId }),
    })
  } catch (error) {
    console.error('Archive lookup failed', error instanceof Error ? error.name : 'UnknownError')
    return respond(503, { error: '회의 보관함을 읽지 못했습니다. 다시 시도해 주세요.' })
  }
}
