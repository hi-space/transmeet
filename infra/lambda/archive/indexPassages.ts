import type { DynamoDBStreamEvent } from 'aws-lambda'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import { loadMessages } from '../shared/messages'
import { embed, packVector } from './embedding'
import { passages } from './passages'
import { archiveRevision } from './revision'
import { extractDigest } from './digest'
import { extractTopics, topicsSource } from './topics'
import { claimTidy, readTagRules, saveTagRules, type StoredRules } from './tagRules'
import { suggestTidyTags } from './tidyTags'
import { groupKey, knownGroups, meetingGroup, type Grouped } from '../../../src/lib/meetingTitle'
import { currentTag, type TagRules } from '../../../src/lib/tagRules'
import { isKindTag } from '../../../src/lib/meetingTags'
import {
  buildTaggedDocument,
  canonicalTopics,
  needsVector,
  subjectText,
  type ArchiveTopic,
  type ExtractedTags,
} from '../../../src/lib/archive'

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

// Tags already used in this owner's archive under their current names, most common first.
async function topicVocabulary(userId: string, exceptMeetingId: string, rules: TagRules) {
  const ids: string[] = []
  const titles = new Map<string, Grouped & { startedAt: string }>()
  let cursor: Record<string, unknown> | undefined
  do {
    const page = await db.send(
      new QueryCommand({
        TableName: process.env.MEETINGS_TABLE,
        IndexName: 'userId-index',
        KeyConditionExpression: 'userId = :owner',
        ExpressionAttributeValues: { ':owner': userId },
        ProjectionExpression: 'meetingId, title, createdAt',
        ExclusiveStartKey: cursor,
      })
    )
    for (const { meetingId, title = '', createdAt = '' } of page.Items ?? []) {
      if (meetingId === exceptMeetingId) continue
      ids.push(meetingId)
      titles.set(meetingId, { title, startedAt: createdAt })
    }
    cursor = page.LastEvaluatedKey
  } while (cursor)
  const table = process.env.ARCHIVE_TABLE!
  const topics = new Map<string, { topic: ArchiveTopic; count: number }>()
  const byHand = new Set<string>()
  const named = new Set<string>()
  for (let i = 0; i < ids.length; i += 100) {
    let pending = ids.slice(i, i + 100).map((meetingId) => ({ meetingId }))
    for (let attempt = 0; pending.length; attempt++) {
      const result = await db.send(
        new BatchGetCommand({
          RequestItems: {
            [table]: {
              Keys: pending,
              ProjectionExpression:
                'meetingId, userId, topicsSource, #document.topics, #document.tags, extracted.topics, #document.#group',
              ExpressionAttributeNames: { '#document': 'document', '#group': 'group' },
            },
          },
        })
      )
      for (const row of result.Responses?.[table] ?? []) {
        if (row.userId !== userId) continue
        // The index that lists meetings does not carry the group.
        const listed = titles.get(row.meetingId)
        if (listed) listed.group = row.document?.group
        if (!row.topicsSource) continue
        for (const topic of row.extracted?.topics ?? [])
          if (topic.name) named.add(currentTag(rules, topic.label))
        for (const topic of row.document?.topics ?? []) {
          // The owner's own list says exactly what it means; rules rename only the model's tags.
          const label = row.document.tags?.topics ? topic.label : currentTag(rules, topic.label)
          if (!label || isKindTag(topic.label) || isKindTag(label)) continue
          if (row.document.tags?.topics) byHand.add(label)
          const key = label === topic.label ? topic.key : label.normalize('NFKC').toLowerCase()
          const entry = topics.get(key) ?? { topic: { key, label }, count: 0 }
          entry.count++
          topics.set(key, entry)
        }
      }
      pending = (result.UnprocessedKeys?.[table]?.Keys ?? []) as typeof pending
      if (pending.length && attempt >= 5) throw new Error('Could not read topic vocabulary')
      if (pending.length) await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt))
    }
  }
  // A named group already gathers its own meetings. Offer groups only where none is named.
  const groups = knownGroups(Array.from(titles.values()))
  const names = new Set(groups.map(groupKey))
  const subjects = Array.from(topics.values())
    .sort((a, b) => b.count - a.count)
    .filter(({ topic }) => !names.has(groupKey(topic.label)))
    .slice(0, 200)
  return {
    subjects,
    byHand,
    named,
    meetings: ids.length,
    groups: groups.map((label) => ({ key: label.normalize('NFKC').toLowerCase(), label })),
  }
}

// Tags scatter as meetings pile up. Gather them before the next meeting picks from the list.
async function tidiedVocabulary(userId: string, meetingId: string) {
  const stored: StoredRules = await readTagRules(db, userId)
  const vocabulary = await topicVocabulary(userId, meetingId, stored.rules)
  const { subjects, groups, byHand, named, meetings } = vocabulary
  const pinned = new Set([...stored.pinned, ...Array.from([...byHand, ...named], groupKey)])
  const isOneOff = ({ topic, count }: (typeof subjects)[number]) =>
    count === 1 && !pinned.has(groupKey(topic.label))
  try {
    if (!(await claimTidy(db, userId, stored, subjects.filter(isOneOff).length)))
      return { ...vocabulary, rules: stored.rules }
    const plan = await suggestTidyTags({
      meetings,
      tags: subjects.map(({ topic, count }) => ({ name: topic.label, count })),
      groups: groups.map((g) => g.label),
      keep: subjects.map(({ topic }) => topic.label).filter((name) => pinned.has(groupKey(name))),
    })
    const changes = [
      ...plan.merge.flatMap(({ to, from }) => from.map((name) => ({ from: name, to }))),
      ...plan.drop.map((name) => ({ from: name, to: '' })),
    ]
    const gone = new Set(changes.map((c) => groupKey(c.from)))
    const left = subjects.filter((s) => isOneOff(s) && !gone.has(groupKey(s.topic.label))).length
    const rules = await saveTagRules(db, userId, changes, left)
    console.log('Archive tags tidied', subjects.length, changes.length)
    return { ...(await topicVocabulary(userId, meetingId, rules)), rules }
  } catch (err) {
    // Tidying can wait. The meeting still gets its tags.
    console.warn('Archive tag tidying unavailable', (err as Error).name)
    return { ...vocabulary, rules: stored.rules }
  }
}

interface Snapshot {
  extracted?: ExtractedTags
  topicsSource?: string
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
  let topicError: unknown
  let rows: Awaited<ReturnType<typeof storedPassages>>
  if (archive) {
    const { Item: meeting } = await db.send(
      new GetCommand({
        TableName: process.env.MEETINGS_TABLE,
        Key,
        ConsistentRead: true,
        ProjectionExpression:
          'userId, title, createdAt, updatedAt, messageCount, briefUpdatedAt, summarizedAt, #s, brief, tags, #group',
        ExpressionAttributeNames: { '#s': 'summary', '#group': 'group' },
      })
    )
    if (
      !meeting ||
      meeting.userId !== archive.userId ||
      archiveRevision(meeting) !== archive.revision
    )
      return
    const source = topicsSource(meeting)
    const vectorsReady = archive.vectorRevision === archive.revision
    let { extracted } = archive
    if (vectorsReady && archive.topicsSource === source && !needsVector(extracted)) return
    const messages = await loadMessages(db, meetingId)
    if (archive.topicsSource !== source) {
      // Topics and passages fail independently. Finish the passages before asking for a retry.
      try {
        const { rules, subjects, groups } = await tidiedVocabulary(archive.userId, meetingId)
        const title = meeting.title || '제목 없는 회의'
        const listed = subjects.map(({ topic }) => topic)
        const vocabulary = meetingGroup({ title, group: meeting.group }).group ? listed : [...listed, ...groups]
        const [topics, digest] = await Promise.all([
          extractTopics(
            meeting,
            messages,
            vocabulary.map((t) => t.label)
          ),
          extractDigest(meeting),
        ])
        const current = topics
          .map((t) => ({ ...t, label: currentTag(rules, t.label) }))
          .filter((t) => t.label)
        // Groups come first: 에스원 is filed under the group S1 when its words say so.
        const names = new Set(
          current.filter((t) => t.name).flatMap((t) => [t.label, ...t.aliases].map(groupKey))
        )
        const latest: ExtractedTags = {
          topics: canonicalTopics('', current, [...groups, ...listed]).map((topic) => ({
            ...topic,
            ...(names.has(groupKey(topic.label)) && { name: true }),
          })),
          ...digest,
        }
        await db.send(
          new UpdateCommand({
            TableName: process.env.ARCHIVE_TABLE,
            Key,
            ConditionExpression: guard.ConditionExpression,
            UpdateExpression:
              'SET #document = :document, extracted = :extracted, topicsSource = :source',
            ExpressionAttributeNames: { '#document': 'document' },
            ExpressionAttributeValues: {
              ...guard.ExpressionAttributeValues,
              ':source': source,
              ':extracted': latest,
              ':document': buildTaggedDocument(
                {
                  meetingId,
                  title,
                  group: meeting.group,
                  createdAt: meeting.createdAt || '',
                  summary: meeting.summary,
                  brief: meeting.brief,
                  tags: meeting.tags,
                },
                messages,
                latest
              ),
            },
          })
        )
        extracted = latest
      } catch (err) {
        if ((err as Error).name === 'ConditionalCheckFailedException') throw err
        console.warn('Archive topics unavailable', (err as Error).name)
        topicError = err
      }
    }
    // Kept apart from the topics, so a missing vector never makes the model choose tags again.
    if (!topicError && needsVector(extracted)) {
      try {
        const subject = subjectText(meeting.title ?? '', extracted?.digest)
        const [vector] = await embed([subject], 'search_document')
        await db.send(
          new UpdateCommand({
            TableName: process.env.ARCHIVE_TABLE,
            Key,
            ConditionExpression: guard.ConditionExpression,
            UpdateExpression: 'SET extracted.#vector = :vector, #document.#vector = :vector',
            ExpressionAttributeNames: { '#document': 'document', '#vector': 'vector' },
            ExpressionAttributeValues: {
              ...guard.ExpressionAttributeValues,
              ':vector': packVector(vector),
            },
          })
        )
      } catch (err) {
        if ((err as Error).name === 'ConditionalCheckFailedException') throw err
        console.warn('Archive subject vector unavailable', (err as Error).name)
        topicError = err
      }
    }
    if (vectorsReady) {
      if (topicError) throw topicError
      return
    }
    rows = await storedPassages(meetingId)
    const chunks = passages(messages)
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
  } else rows = await storedPassages(meetingId)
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
  if (topicError) throw topicError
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
        ProjectionExpression:
          'userId, revision, vectorRevision, vectorFailedAt, topicsSource, extracted',
      })
    )
    const archive = Item as Snapshot | undefined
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
