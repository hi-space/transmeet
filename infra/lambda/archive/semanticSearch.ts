import {
  BatchGetCommand,
  SearchVectorsCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb'
import { createHash } from 'node:crypto'
import type { ArchiveEvidence, SemanticMatch } from '../../../src/lib/archive'
import { embed } from './embedding'
import { VECTOR_INDEX } from './vectorConfig'
import { passageId, type PassageRef } from './passages'

// Unrelated questions reach about 0.35 against real meetings with this embedding model.
const MIN_SIMILARITY = 0.36

const queryCache = new Map<string, { until: number; vector: number[] }>()
async function queryVector(owner: string, q: string, signal: AbortSignal) {
  const key = createHash('sha256')
    .update(JSON.stringify([owner, q]))
    .digest('hex')
  const cached = queryCache.get(key)
  if (cached && cached.until > Date.now()) return cached.vector
  const [vector] = await embed([q], 'search_query', signal)
  if (queryCache.size >= 64) queryCache.delete(queryCache.keys().next().value!)
  queryCache.set(key, { until: Date.now() + 120_000, vector })
  return vector
}

export interface VectorSource {
  meetingId: string
  revision: string
  vectorStatus: 'ready' | 'indexing' | 'unavailable'
}

export interface PassageHit {
  meetingId: string
  chunkId: string
  refs: PassageRef[]
}

/** Index entries contain only offsets and IDs. Quote the actual utterances; undefined if they changed. */
export async function quotePassages(
  db: DynamoDBDocumentClient,
  hits: PassageHit[],
  signal: AbortSignal
): Promise<(ArchiveEvidence[] | undefined)[]> {
  const table = process.env.MESSAGES_TABLE!
  const keys = new Map<string, { meetingId: string; sk: string }>()
  const keyOf = (meetingId: string, sk: string) => JSON.stringify([meetingId, sk])
  for (const { meetingId, refs } of hits)
    for (const ref of refs) {
      const sk = ref.timestamp + '#' + ref.id
      keys.set(keyOf(meetingId, sk), { meetingId, sk })
    }
  const originals = new Map<string, string>()
  async function read(part: { meetingId: string; sk: string }[]) {
    let pending = part
    for (let i = 0; pending.length; i++) {
      const result = await db.send(
        new BatchGetCommand({
          RequestItems: {
            [table]: {
              Keys: pending,
              ConsistentRead: true,
              ProjectionExpression: 'meetingId, sk, originalText, speaker, noteOnly',
            },
          },
        }),
        { abortSignal: signal }
      )
      for (const m of result.Responses?.[table] ?? []) {
        if (m.speaker !== 'me' && !m.noteOnly && typeof m.originalText === 'string')
          originals.set(keyOf(m.meetingId, m.sk), m.originalText)
      }
      pending = (result.UnprocessedKeys?.[table]?.Keys ?? []) as typeof pending
      if (pending.length && i >= 3) throw new Error('Could not read semantic evidence')
      if (pending.length) await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** i))
    }
  }
  const all = Array.from(keys.values())
  const parts: (typeof all)[] = []
  for (let i = 0; i < all.length; i += 100) parts.push(all.slice(i, i + 100))
  await Promise.all(parts.map(read))
  return hits.map(({ meetingId, chunkId, refs }) => {
    const evidence: ArchiveEvidence[] = []
    for (const ref of refs) {
      const quote = originals
        .get(keyOf(meetingId, ref.timestamp + '#' + ref.id))
        ?.slice(ref.start, ref.end)
        .trim()
      if (quote) evidence.push({ messageId: ref.id, timestamp: ref.timestamp, quote })
    }
    const text = evidence.map((e) => e.quote).join('\n')
    const intact = evidence.length === refs.length && passageId(refs, text) === chunkId
    return intact ? evidence : undefined
  })
}

export async function semanticSearch(
  db: DynamoDBDocumentClient,
  owner: string,
  q: string,
  docs: VectorSource[],
  signal: AbortSignal
) {
  const ready = docs.filter((doc) => doc.vectorStatus === 'ready')
  const matches = new Map<string, SemanticMatch>()
  if (!ready.length) return matches
  const revisions = new Map(ready.map((doc) => [doc.meetingId, doc.revision]))
  const values: Record<string, string> = { ':owner': owner }
  const ids = ready.map((doc, i) => {
    const slot = ':m' + i
    values[slot] = doc.meetingId
    return slot
  })
  // Limit ANN to this archive page inside the index. A busy tenant or earlier page cannot crowd it out.
  const page = await db.send(
    new SearchVectorsCommand({
      TableName: process.env.VECTOR_TABLE,
      IndexName: VECTOR_INDEX,
      SearchVector: await queryVector(owner, q, signal),
      TopK: 48,
      SearchConditionExpression: '#owner = :owner AND meetingId IN (' + ids.join(', ') + ')',
      ExpressionAttributeNames: { '#owner': 'userId' },
      ExpressionAttributeValues: values,
      ProjectionExpression: 'meetingId, chunkId, #owner, revision, refs',
    }),
    { abortSignal: signal }
  )
  const best = new Map<string, { chunkId: string; similarity: number; refs: PassageRef[] }>()
  for (const { Item: row, Score } of page.SearchResults ?? []) {
    if (
      !row ||
      !Number.isFinite(Score) ||
      row.userId !== owner ||
      !revisions.has(row.meetingId) ||
      row.revision !== revisions.get(row.meetingId)
    )
      continue
    const similarity = 1 - Score!
    if (
      similarity < MIN_SIMILARITY ||
      (best.get(row.meetingId)?.similarity ?? -Infinity) >= similarity
    )
      continue
    best.set(row.meetingId, { chunkId: row.chunkId, similarity, refs: row.refs })
  }
  const hits = Array.from(best, ([meetingId, hit]) => ({ meetingId, ...hit }))
  const quotes = await quotePassages(db, hits, signal)
  hits.forEach(({ meetingId, similarity }, i) => {
    const evidence = quotes[i]
    if (evidence) matches.set(meetingId, { similarity, evidence })
  })
  return matches
}
