import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  BatchGetCommand,
  GetCommand,
  PutCommand,
  DeleteCommand,
  QueryCommand,
  UpdateCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb'
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime'
import { S3Client, CopyObjectCommand, GetObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3'
import { randomUUID } from 'crypto'
import { callerId, ownsMeeting } from '../shared/owner'
import {
  CUSTOM_SUMMARY_STYLE,
  DEFAULT_SUMMARY_STYLE,
  isSummaryStyle,
  type SummaryCustom,
} from '../../../src/lib/summaryStyles'
import { parseMeetingTags } from '../../../src/lib/meetingTags'
import { groupedTitle } from '../../../src/lib/meetingTitle'
import { cleanTagName } from '../../../src/lib/tagManagement'
import { isPageStyle } from '../../../src/lib/pageStyles'
import { titleFromResponse, titleRequest } from '../shared/titlePrompt'
import { deleteMessages, findNoteKey, loadMessages, spokenMessages } from '../shared/messages'

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.REGION }))
const s3 = new S3Client({ region: process.env.REGION })
// 발행된 페이지 기록은 미팅 항목이 아니라 별도 테이블에 있다(미팅 항목은 400 KB 한도에 닿을 수 있다).
const PAGES_TABLE = process.env.PAGES_TABLE ?? 'transmeet-pages'
// 내 양식 사본(meetingId 키). 회의 항목은 발언 전체를 담아 400 KB 한도에 가까우므로 따로 둔다.
const SNAPSHOTS_TABLE = () => process.env.SUMMARY_SNAPSHOTS_TABLE ?? 'transmeet-summary-snapshots'
// UpdateItem 은 키가 없으면 항목을 새로 만든다. 그사이 지워진 미팅을 되살리지 않도록 갱신에 붙인다.
const MEETING_EXISTS = 'attribute_exists(meetingId)'

const NOTE_RESOURCE = '/meetings/{id}/messages/{messageId}'
const NOTE_DELETE_ATTEMPTS = 4

// 메모를 지우고 messageCount 를 함께 줄인다. 이미 없으면 성공으로 본다(응답을 잃고 다시 보낸 경우).
async function deleteNote(meetingId: string, messageId: string): Promise<void> {
  const key = await findNoteKey(ddb, meetingId, messageId)
  if (!key) return
  for (let attempt = 1; ; attempt++) {
    try {
      await ddb.send(new TransactWriteCommand({
        TransactItems: [
          { Delete: {
            TableName: process.env.MESSAGES_TABLE,
            Key: key,
            ConditionExpression: 'attribute_exists(sk)',
          } },
          { Update: {
            TableName: process.env.MEETINGS_TABLE,
            Key: { meetingId },
            UpdateExpression: 'SET updatedAt = :now ADD messageCount :minusOne',
            ConditionExpression: MEETING_EXISTS,
            ExpressionAttributeValues: { ':now': new Date().toISOString(), ':minusOne': -1 },
          } },
        ],
      }))
      return
    } catch (err) {
      const reasons = (err as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? []
      if (reasons.some((reason) => reason.Code === 'ConditionalCheckFailed')) return
      // 녹음 중에는 발언 저장이 같은 회의 항목을 갱신해 트랜잭션이 부딪힐 수 있다.
      const conflict = reasons.some((reason) => reason.Code === 'TransactionConflict')
      if (!conflict || attempt >= NOTE_DELETE_ATTEMPTS) throw err
      await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt))
    }
  }
}

const isConditionFailed = (err: unknown) =>
  err instanceof Error && err.name === 'ConditionalCheckFailedException'

interface PageRecord {
  meetingId: string
  pageId: string
  url: string
  title?: string
  shareSummary?: string
  fullUrl?: string
  style?: string
  shared?: boolean // 없으면 비공개가 생기기 전에 공개된 페이지
  generatedAt?: string
  updatedAt?: string
}

async function loadPage(meetingId: string): Promise<PageRecord | undefined> {
  // 옛 공유 상태를 읽으면 열린 링크를 이미 닫힌 것으로 볼 수 있다
  const result = await ddb.send(
    new GetCommand({ TableName: PAGES_TABLE, Key: { meetingId }, ConsistentRead: true })
  )
  const item = result.Item as PageRecord | undefined
  return item?.pageId ? item : undefined
}

// CloudFront 는 `p/` 만 내보낸다. 에이전트는 `drafts/` 에 만들고, 공유하면 `p/` 로 복사한다.
type PageFolder = 'drafts' | 'p'
const isShared = (page: PageRecord) => page.shared !== false
const pageKey = (folder: PageFolder, page: PageRecord, full = false) =>
  `${folder}/${page.meetingId}/${page.pageId}${full ? '-full' : ''}.html`

const isMissingObject = (err: unknown) =>
  err instanceof Error && ['NoSuchKey', 'NotFound'].includes(err.name)

async function deletePageFiles(page: PageRecord, folder: PageFolder): Promise<void> {
  // 간결판과 시각판. 없는 키를 지워도 S3 는 성공한다.
  for (const full of [true, false]) {
    await s3.send(
      new DeleteObjectCommand({ Bucket: process.env.PAGES_BUCKET, Key: pageKey(folder, page, full) })
    )
  }
}

async function copyPageFiles(page: PageRecord, from: PageFolder, to: PageFolder): Promise<void> {
  for (const full of page.fullUrl ? [true, false] : [false]) {
    await s3.send(
      new CopyObjectCommand({
        Bucket: process.env.PAGES_BUCKET,
        CopySource: `${process.env.PAGES_BUCKET}/${pageKey(from, page, full)}`,
        Key: pageKey(to, page, full),
      })
    )
  }
}

/** 공유 상태를 바꾼다. 그사이 페이지가 다시 만들어졌거나 지워졌으면 false. */
async function setPageShared(page: PageRecord, shared: boolean): Promise<boolean> {
  if (shared) {
    try {
      await copyPageFiles(page, 'drafts', 'p')
    } catch (err) {
      await deletePageFiles(page, 'p') // 하나만 복사된 채 열려 있지 않게
      throw err
    }
  } else {
    try {
      await copyPageFiles(page, 'p', 'drafts') // 예전 페이지는 공개본뿐이다
    } catch (err) {
      // 지우다 실패해 다시 시도하는 경우. 원본은 이미 drafts 에 있다.
      if (!isMissingObject(err)) throw err
    }
    // 링크를 먼저 끊는다. 실패하면 "공유 중"으로 남아 다시 시도할 수 있다.
    await deletePageFiles(page, 'p')
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: PAGES_TABLE,
        Key: { meetingId: page.meetingId },
        UpdateExpression: 'SET #shared = :shared, updatedAt = :now',
        ConditionExpression: 'pageId = :pageId',
        ExpressionAttributeNames: { '#shared': 'shared' }, // DynamoDB 예약어
        ExpressionAttributeValues: {
          ':shared': shared,
          ':now': new Date().toISOString(),
          ':pageId': page.pageId,
        },
      })
    )
    return true
  } catch (err) {
    // 비공개로 기록된 채 링크만 열려 있으면 안 된다
    if (shared) await deletePageFiles(page, 'p')
    if (!isConditionFailed(err)) throw err
    if (!shared) await deletePageFiles(page, 'drafts')
    return false
  }
}

// 응답의 `page` 는 프런트의 MeetingPage 모양(pageId·url·fullUrl·title·shareSummary·generatedAt)이다.
function toMeetingPage(page: PageRecord) {
  const { meetingId: _meetingId, updatedAt: _updatedAt, ...rest } = page
  return rest
}
// 한 줄 요약과 녹음 여부, 그룹은 userId-index 에 없다. 기존 인덱스를 재생성하지 않고
// 기본 테이블에서 목록에 필요한 필드만 함께 읽는다.
async function attachListMetadata(items: Record<string, unknown>[]): Promise<void> {
  const table = process.env.MEETINGS_TABLE!
  const byId = new Map(items.map((item) => [String(item.meetingId), item]))
  const ids = [...byId.keys()]
  for (let i = 0; i < ids.length; i += 100) {
    let keys = ids.slice(i, i + 100).map((meetingId) => ({ meetingId }))
    for (let attempt = 0; keys.length; attempt++) {
      const result = await ddb.send(
        new BatchGetCommand({
          RequestItems: {
            [table]: {
              Keys: keys,
              ProjectionExpression:
                'meetingId, hasAudio, brief, briefUpdatedAt, briefMessageCount, briefLastMessageId, #group',
              ExpressionAttributeNames: { '#group': 'group' }, // DynamoDB 예약어
            },
          },
        })
      )
      for (const metadata of result.Responses?.[table] ?? []) {
        const item = byId.get(String(metadata.meetingId))
        if (item) Object.assign(item, metadata)
      }
      keys = (result.UnprocessedKeys?.[table]?.Keys ?? []).map((key) => ({
        meetingId: String(key.meetingId),
      }))
      if (!keys.length) break
      // 녹음 여부를 못 읽은 회의를 빈 회의로 반환하면 프런트가 삭제할 수 있다.
      if (attempt >= 3) throw new Error('Could not load meeting list metadata')
      await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt))
    }
  }
}

// 녹음 구간(parts/*.pcm)과 합친 MP3 를 모두 지운다. 접두사가 meetings/{id}/ 라 다른 미팅과 섞이지 않는다.
async function deleteMeetingAudio(meetingId: string): Promise<void> {
  const Bucket = process.env.AUDIO_BUCKET
  if (!Bucket) return
  let ContinuationToken: string | undefined
  do {
    const listed = await s3.send(
      new ListObjectsV2Command({ Bucket, Prefix: `meetings/${meetingId}/`, ContinuationToken })
    )
    const keys = (listed.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []))
    if (keys.length) await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: keys, Quiet: true } }))
    ContinuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined
  } while (ContinuationToken)
}

let _bedrock: BedrockRuntimeClient | null = null
function getBedrock() {
  if (!_bedrock) _bedrock = new BedrockRuntimeClient({ region: process.env.REGION })
  return _bedrock
}

const headers = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'private, no-store',
}

async function loadSummaryCustom(meetingId: string, userId: string | undefined): Promise<SummaryCustom | undefined> {
  const res = await ddb.send(new GetCommand({ TableName: SNAPSHOTS_TABLE(), Key: { meetingId } }))
  if (!res.Item || res.Item.userId !== userId) return undefined
  const { templateId, name, kind, body, templateUpdatedAt } = res.Item
  return { templateId, name, kind, body, templateUpdatedAt }
}

function respond(statusCode: number, body: unknown): APIGatewayProxyResult {
  return { statusCode, headers, body: JSON.stringify(body) }
}

// createdAt 이 없거나 파싱 불가한 레코드도 존재할 수 있다(중단된 세션/과거 데이터).
// NaN 을 반환하는 비교 함수는 정렬 결과 전체를 뒤섞으므로 항상 유효한 순서를 돌려준다.
function createdAtMs(item: Record<string, unknown>): number {
  const raw = item.createdAt
  if (typeof raw !== 'string') return -Infinity
  const ms = Date.parse(raw)
  return Number.isNaN(ms) ? -Infinity : ms
}

// 최신순. createdAt 없는 항목은 맨 뒤로 밀되 meetingId 로 순서를 고정한다.
function byCreatedAtDesc(
  a: Record<string, unknown>,
  b: Record<string, unknown>
): number {
  const am = createdAtMs(a)
  const bm = createdAtMs(b)
  if (am !== bm) return bm > am ? 1 : -1
  return String(a.meetingId ?? '').localeCompare(String(b.meetingId ?? ''))
}

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const method = event.httpMethod
  const meetingId = event.pathParameters?.id
  const resource = event.resource ?? ''
  const userId = callerId(event)
  if (!userId) {
    return respond(401, { error: 'Unauthorized' })
  }

  try {
    // /meetings/{id}/* 는 모두 호출자 소유 미팅만 다룬다.
    // GET /meetings/{id} 는 어차피 항목 전체를 읽으므로 그 결과로 소유권을 확인한다(왕복 1회 절약).
    // 정확히 이 리소스만 건너뛴다 — GET 하위 경로가 생겨도 검사가 빠지지 않게(fail-closed).
    const isGetOne = method === 'GET' && resource === '/meetings/{id}'
    if (meetingId && !isGetOne && !(await ownsMeeting(ddb, meetingId, userId))) {
      return respond(404, { error: 'Meeting not found' })
    }

    switch (method) {
      case 'GET': {
        if (meetingId && resource.endsWith('/messages')) {
          // GET /meetings/{id}/messages — 대화만. 소유권은 위 ownsMeeting 이 확인했다.
          return respond(200, { messages: await loadMessages(ddb, meetingId) })
        }
        if (meetingId && resource.endsWith('/page')) {
          // GET /meetings/{id}/page — 소유자에게 회의록 본문을 준다. 비공개 페이지는 이 길로만 열린다.
          const page = await loadPage(meetingId)
          const { pageId, version } = event.queryStringParameters ?? {}
          if (!page || (pageId && pageId !== page.pageId)) return respond(404, { error: 'Page not found' })
          try {
            const object = await s3.send(
              new GetObjectCommand({
                Bucket: process.env.PAGES_BUCKET,
                Key: pageKey(isShared(page) ? 'p' : 'drafts', page, version === 'full' && !!page.fullUrl),
              })
            )
            return respond(200, { html: await object.Body!.transformToString('utf-8') })
          } catch (err) {
            if (isMissingObject(err)) return respond(404, { error: 'Page not found' })
            throw err
          }
        }
        if (meetingId) {
          // ?messages=0 이면 대화를 빼고 돌려준다. 프런트가 요약을 먼저 띄우고 대화는
          // /messages 로 따로 받는다. 기본값(대화 포함)은 이전 프런트와의 호환용.
          const withMessages = event.queryStringParameters?.messages !== '0'
          // GET /meetings/{id}
          const result = await ddb.send(
            new GetCommand({
              TableName: process.env.MEETINGS_TABLE,
              Key: { meetingId },
            })
          )
          // 남의 미팅과 없는 미팅을 구분하지 않는다 — 둘 다 404.
          if (!result.Item || result.Item.userId !== userId) {
            return respond(404, { error: 'Meeting not found' })
          }
          // 대화는 메시지 테이블에 있다. 예전 항목에 남은 messages 속성은 버리고 테이블 값만 쓴다.
          const { messages: _legacyMessages, ...meeting } = result.Item
          // 세 테이블은 서로 의존하지 않으므로 동시에 읽는다.
          const [messages, page, summaryCustom] = await Promise.all([
            withMessages ? loadMessages(ddb, meetingId) : Promise.resolve(undefined),
            loadPage(meetingId),
            result.Item.summaryStyle === CUSTOM_SUMMARY_STYLE
              ? loadSummaryCustom(meetingId, userId)
              : Promise.resolve(undefined),
          ])
          return respond(200, {
            ...meeting,
            ...(messages ? { messages } : {}),
            ...(page ? { page: toMeetingPage(page) } : {}),
            ...(summaryCustom ? { summaryCustom } : {}),
          })
        }

        // GET /meetings - 호출자의 미팅 전부 (userId-index, 1MB 페이지 단위로 이어 받는다)
        const items: Record<string, unknown>[] = []
        let lastKey: Record<string, unknown> | undefined
        do {
          const page = await ddb.send(
            new QueryCommand({
              TableName: process.env.MEETINGS_TABLE,
              IndexName: 'userId-index',
              KeyConditionExpression: 'userId = :uid',
              ProjectionExpression: 'meetingId, title, createdAt, #st, messageCount',
              ExpressionAttributeNames: { '#st': 'status' },
              ExpressionAttributeValues: { ':uid': userId },
              ExclusiveStartKey: lastKey,
            })
          )
          if (page.Items) items.push(...page.Items)
          lastKey = page.LastEvaluatedKey
        } while (lastKey)
        await attachListMetadata(items)
        items.sort(byCreatedAtDesc)
        return respond(200, items)
      }

      case 'POST': {
        if (meetingId && resource.endsWith('/messages')) {
          let input: { id?: unknown; text?: unknown; timestamp?: unknown }
          try {
            input = JSON.parse(event.body || '{}')
          } catch {
            return respond(400, { error: 'Invalid note' })
          }
          if (
            !input || typeof input.id !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.id) ||
            typeof input.text !== 'string' || !input.text.trim() || input.text.length > 10000 ||
            typeof input.timestamp !== 'string' || !Number.isFinite(Date.parse(input.timestamp))
          ) return respond(400, { error: 'Invalid note' })
          const timestamp = new Date(input.timestamp).toISOString()
          const note = {
            id: input.id, speaker: 'me', originalText: input.text.trim(),
            translatedText: '', detectedLanguage: '', timestamp, noteOnly: true,
          }
          const key = { meetingId, sk: `${timestamp}#${input.id}` }
          try {
            await ddb.send(new TransactWriteCommand({
              TransactItems: [
                { Put: {
                  TableName: process.env.MESSAGES_TABLE,
                  Item: { ...key, ...note },
                  ConditionExpression: 'attribute_not_exists(sk)',
                } },
                { Update: {
                  TableName: process.env.MEETINGS_TABLE,
                  Key: { meetingId },
                  UpdateExpression: 'SET updatedAt = :now ADD messageCount :one',
                  ConditionExpression: 'attribute_exists(meetingId) AND userId = :userId',
                  ExpressionAttributeValues: { ':now': new Date().toISOString(), ':one': 1, ':userId': userId },
                } },
              ],
            }))
          } catch (err) {
            if (!(err instanceof Error) || err.name !== 'TransactionCanceledException') throw err
            // Retry a lost HTTP response using the same identity, without counting twice.
            const { Item: existing } = await ddb.send(new GetCommand({
              TableName: process.env.MESSAGES_TABLE, Key: key, ConsistentRead: true,
            }))
            if (existing?.noteOnly === true && existing.originalText === note.originalText) {
              return respond(200, note)
            }
            if (!(await ownsMeeting(ddb, meetingId, userId))) {
              return respond(404, { error: 'Meeting not found' })
            }
            if (existing) return respond(409, { error: 'Note identity already exists' })
            throw err
          }
          return respond(201, note)
        }
        if (resource.endsWith('/title')) {
          // A saved schedule can supply the title even before the first spoken message.
          if (!meetingId) {
            return respond(400, { error: 'Missing meeting id' })
          }

          const result = await ddb.send(
            new GetCommand({
              TableName: process.env.MEETINGS_TABLE,
              Key: { meetingId },
              ConsistentRead: true,
            })
          )

          if (!result.Item) {
            return respond(404, { error: 'Meeting not found' })
          }

          const schedule = process.env.NOTION_FUNCTION
            ? await (await import('../shared/scheduleContext')).resolveSchedule(userId, meetingId, '', undefined, 'snapshot')
            : undefined
          if (schedule?.meetingTitle || (!schedule && result.Item.notionScheduleTitle))
            return respond(200, { meetingId, title: schedule?.meetingTitle ?? result.Item.title })

          const messages = spokenMessages(await loadMessages(ddb, meetingId))
          if (messages.length === 0) {
            return respond(400, { error: 'No messages to generate title from' })
          }

          const currentTitle = (result.Item.title as string | undefined) ?? ''
          // AI가 지은 제목에는 정한 그룹을 붙인다
          const labelled = groupedTitle({ title: currentTitle, group: result.Item.group })
          const title = titleFromResponse(
            labelled,
            await getBedrock().send(
              new ConverseCommand({
                modelId: process.env.BEDROCK_MODEL_ID ?? '',
                ...titleRequest(labelled, messages.map((m) => m.originalText)),
              })
            )
          )
          if (!title) {
            // 발언이 너무 적거나 깨져 안건을 알 수 없다. 기존 제목을 남긴다
            return respond(422, { error: 'Could not determine a title' })
          }

          try {
            await ddb.send(
              new UpdateCommand({
                TableName: process.env.MEETINGS_TABLE,
                Key: { meetingId },
                UpdateExpression: 'SET title = :t, updatedAt = :u REMOVE notionScheduleTitle',
                ConditionExpression: MEETING_EXISTS + ' AND (attribute_not_exists(title) OR title = :before) AND ' +
                  (result.Item.notionScheduleTitle ? 'notionScheduleTitle = :source' : 'attribute_not_exists(notionScheduleTitle)'),
                ExpressionAttributeValues: {
                  ':before': currentTitle,
                  ...(result.Item.notionScheduleTitle && { ':source': result.Item.notionScheduleTitle }),
                  ':t': title,
                  ':u': new Date().toISOString(),
                },
              })
            )
          } catch (err) {
            if (isConditionFailed(err)) {
              const { Item } = await ddb.send(new GetCommand({
                TableName: process.env.MEETINGS_TABLE, Key: { meetingId }, ConsistentRead: true,
              }))
              return Item?.userId === userId ? respond(200, { meetingId, title: Item.title }) : respond(404, { error: 'Meeting not found' })
            }
            throw err
          }

          return respond(200, { title, meetingId })
        }

        // POST /meetings - create new meeting
        const body = JSON.parse(event.body ?? '{}') as { title?: string }
        const now = new Date().toISOString()
        const newMeeting = {
          meetingId: randomUUID(),
          userId,
          title: body.title ?? new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' }),
          status: 'active',
          createdAt: now,
          updatedAt: now,
          // 대화는 메시지 테이블에 쌓이므로 미팅 항목에는 messages 를 두지 않는다.
          // 빈 회의 자동 정리가 messageCount === 0 을 근거로 삼으므로 생성 시점부터 0 을 기록한다.
          messageCount: 0,
          summary: null,
          summaryStyle: DEFAULT_SUMMARY_STYLE,
        }
        await ddb.send(
          new PutCommand({
            TableName: process.env.MEETINGS_TABLE,
            Item: newMeeting,
          })
        )
        return respond(201, { ...newMeeting, messages: [] })
      }

      case 'PUT': {
        if (meetingId && resource === NOTE_RESOURCE) {
          const messageId = event.pathParameters?.messageId
          let text: unknown
          try {
            text = JSON.parse(event.body || '{}')?.text
          } catch {
            return respond(400, { error: 'Invalid note' })
          }
          if (!messageId || typeof text !== 'string' || !text.trim() || text.length > 10000) {
            return respond(400, { error: 'Invalid note' })
          }
          const key = await findNoteKey(ddb, meetingId, messageId)
          if (!key) return respond(404, { error: 'Note not found' })
          const editedAt = new Date().toISOString()
          try {
            // 답변받기로 보낸 글도 고치면 순수 메모가 된다 — 예전 영어 번역과 답변은 새 글과 맞지 않는다.
            await ddb.send(new UpdateCommand({
              TableName: process.env.MESSAGES_TABLE,
              Key: key,
              UpdateExpression:
                'SET originalText = :text, translatedText = :empty, detectedLanguage = :empty, noteOnly = :true, editedAt = :now REMOVE qaResponse, qaSources',
              ConditionExpression: 'attribute_exists(sk)',
              ExpressionAttributeValues: { ':text': text.trim(), ':empty': '', ':true': true, ':now': editedAt },
            }))
          } catch (err) {
            if (isConditionFailed(err)) return respond(404, { error: 'Note not found' })
            throw err
          }
          return respond(200, { id: messageId, editedAt })
        }
        if (meetingId && resource.endsWith('/messages')) {
          let input
          try { input = JSON.parse(event.body || '{}') } catch { return respond(400, { error: 'Invalid translation' }) }
          if (!input || typeof input.id !== 'string' || input.id.length > 128 ||
              typeof input.timestamp !== 'string' || !Number.isFinite(Date.parse(input.timestamp)) ||
              typeof input.text !== 'string' || !input.text.trim() || input.text.length > 20000) {
            return respond(400, { error: 'Invalid translation' })
          }
          try {
            await ddb.send(new UpdateCommand({
              TableName: process.env.MESSAGES_TABLE,
              Key: { meetingId, sk: `${input.timestamp}#${input.id}` },
              UpdateExpression: 'SET translatedText = :text',
              ConditionExpression: 'translationEngine = :device AND (translatedText = :empty OR translatedText = :text)',
              ExpressionAttributeValues: { ':device': 'device', ':empty': '', ':text': input.text.trim() },
            }))
          } catch (error) {
            if (isConditionFailed(error)) return respond(409, { error: 'Translation no longer pending' })
            throw error
          }
          return respond(200, {})
        }
        if (resource.endsWith('/summary-style')) {
          if (!meetingId) return respond(400, { error: 'Missing meeting id' })
          let body: { summaryStyle?: unknown; templateId?: unknown } | null
          try {
            body = JSON.parse(event.body ?? '{}')
          } catch {
            return respond(400, { error: 'Invalid request body' })
          }
          if (!isSummaryStyle(body?.summaryStyle)) {
            return respond(400, { error: 'Invalid summary style' })
          }
          const summaryStyle = body.summaryStyle
          let summaryCustom: SummaryCustom | undefined
          if (summaryStyle === CUSTOM_SUMMARY_STYLE) {
            // 내 양식은 서버가 양식 테이블에서 직접 읽어 사본을 둔다 — 클라이언트가 보낸 본문은 쓰지 않는다.
            const templateId = body.templateId
            if (typeof templateId !== 'string' || !templateId) {
              return respond(400, { error: 'Missing template id' })
            }
            const template = await ddb.send(new GetCommand({
              TableName: process.env.SUMMARY_TEMPLATES_TABLE,
              Key: { userId, templateId },
            }))
            if (!template.Item) return respond(404, { error: 'Template not found' })
            summaryCustom = {
              templateId,
              name: template.Item.name,
              kind: template.Item.kind,
              body: template.Item.body,
              templateUpdatedAt: template.Item.updatedAt,
            }
            // 사본을 먼저 둔다 — 선택값만 바뀌고 사본이 없는 순간이 없게(그 사이 요약은 이전 사본 또는 detailed)
            await ddb.send(new PutCommand({
              TableName: SNAPSHOTS_TABLE(),
              Item: { meetingId, userId, ...summaryCustom },
            }))
          }
          try {
            await ddb.send(new UpdateCommand({
              TableName: process.env.MEETINGS_TABLE,
              Key: { meetingId },
              UpdateExpression: 'SET summaryStyle = :style',
              ConditionExpression: `${MEETING_EXISTS} AND userId = :uid`,
              ExpressionAttributeValues: { ':style': summaryStyle, ':uid': userId },
            }))
          } catch (err) {
            // 그사이 지워졌거나 소유자가 아니면 없는 미팅으로 본다
            if (isConditionFailed(err)) return respond(404, { error: 'Meeting not found' })
            throw err
          }
          if (summaryCustom) return respond(200, { meetingId, summaryStyle, summaryCustom })
          return respond(200, { meetingId, summaryStyle })
        }
        if (resource.endsWith('/tags')) {
          if (!meetingId) return respond(400, { error: 'Missing meeting id' })
          let tags: ReturnType<typeof parseMeetingTags> = null
          try {
            tags = parseMeetingTags(JSON.parse(event.body ?? '{}')?.tags)
          } catch {
            return respond(400, { error: 'Invalid request body' })
          }
          if (!tags) return respond(400, { error: 'Invalid tags' })
          try {
            await ddb.send(new UpdateCommand({
              TableName: process.env.MEETINGS_TABLE,
              Key: { meetingId },
              // updatedAt 이 바뀌어야 보관함이 이 회의를 다시 읽는다
              UpdateExpression: 'SET tags = :tags, updatedAt = :u',
              ConditionExpression: `${MEETING_EXISTS} AND userId = :uid`,
              ExpressionAttributeValues: { ':tags': tags, ':u': new Date().toISOString(), ':uid': userId },
            }))
          } catch (err) {
            if (isConditionFailed(err)) return respond(404, { error: 'Meeting not found' })
            throw err
          }
          return respond(200, { meetingId, tags })
        }
        if (meetingId && resource.endsWith('/page')) {
          let input: { shared?: unknown; pageId?: unknown } | null
          try {
            input = JSON.parse(event.body ?? '{}')
          } catch {
            return respond(400, { error: 'Invalid request body' })
          }
          if (typeof input?.shared !== 'boolean' || typeof input.pageId !== 'string') {
            return respond(400, { error: 'Invalid page sharing' })
          }
          const page = await loadPage(meetingId)
          if (!page) return respond(404, { error: 'Page not found' })
          // 화면에 보이던 것과 다른 회의록을 공개하지 않는다
          if (page.pageId !== input.pageId) return respond(409, { error: 'Page changed' })
          // 해제는 기록이 이미 비공개여도 공개본을 지운다
          const unchanged = input.shared && isShared(page)
          if (!unchanged && !(await setPageShared(page, input.shared))) {
            return respond(409, { error: 'Page changed' })
          }
          return respond(200, { page: toMeetingPage({ ...page, shared: input.shared }) })
        }
        if (resource.endsWith('/page-style')) {
          if (!meetingId) return respond(400, { error: 'Missing meeting id' })
          let pageStyle: unknown
          try {
            pageStyle = JSON.parse(event.body ?? '{}')?.pageStyle
          } catch {
            return respond(400, { error: 'Invalid request body' })
          }
          if (!isPageStyle(pageStyle)) return respond(400, { error: 'Invalid page style' })
          try {
            await ddb.send(new UpdateCommand({
              TableName: process.env.MEETINGS_TABLE,
              Key: { meetingId },
              UpdateExpression: 'SET pageStyle = :style',
              ConditionExpression: `${MEETING_EXISTS} AND userId = :uid`,
              ExpressionAttributeValues: { ':style': pageStyle, ':uid': userId },
            }))
          } catch (err) {
            if (isConditionFailed(err)) return respond(404, { error: 'Meeting not found' })
            throw err
          }
          return respond(200, { meetingId, pageStyle })
        }
        if (resource.endsWith('/title')) {
          if (!meetingId) {
            return respond(400, { error: 'Missing meeting id' })
          }
          const body = JSON.parse(event.body ?? '{}') as { title?: string; group?: unknown }
          // 그룹만 바꿀 때는 제목이 오지 않는다. 그사이 바뀐 제목을 덮어쓰지 않는다.
          const title = (body.title ?? '').trim()
          if (!title && (body.title !== undefined || body.group === undefined)) {
            return respond(400, { error: 'Title cannot be empty' })
          }
          if (body.group !== undefined && typeof body.group !== 'string') {
            return respond(400, { error: 'Invalid group' })
          }
          const group = body.group === undefined ? undefined : cleanTagName('group', body.group)
          try {
            await ddb.send(
              new UpdateCommand({
                TableName: process.env.MEETINGS_TABLE,
                Key: { meetingId },
                UpdateExpression:
                  'SET ' +
                  [title && 'title = :t', 'updatedAt = :u', group !== undefined && '#group = :group']
                    .filter(Boolean)
                    .join(', '),
                ConditionExpression: MEETING_EXISTS,
                ...(group !== undefined && { ExpressionAttributeNames: { '#group': 'group' } }),
                ExpressionAttributeValues: {
                  ...(group !== undefined && { ':group': group }),
                  ...(title && { ':t': title }),
                  ':u': new Date().toISOString(),
                },
              })
            )
          } catch (err) {
            if (isConditionFailed(err)) return respond(404, { error: 'Meeting not found' })
            throw err
          }
          return respond(200, { title: title || undefined, meetingId, group })
        }
        return respond(404, { error: 'Not found' })
      }

      case 'DELETE': {
        if (meetingId && resource === NOTE_RESOURCE) {
          const messageId = event.pathParameters?.messageId
          if (!messageId) return respond(400, { error: 'Missing message id' })
          await deleteNote(meetingId, messageId)
          return respond(204, '')
        }
        // 하위 경로의 DELETE 가 회의 전체 삭제로 흘러가지 않게 정확히 이 리소스만 받는다.
        if (resource !== '/meetings/{id}') return respond(404, { error: 'Not found' })
        // DELETE /meetings/{id}
        if (!meetingId) {
          return respond(400, { error: 'Missing meeting id' })
        }
        // 페이지 기록과 발행된 HTML 도 함께 지운다. S3 삭제가 실패하면 기록은 남겨 링크가 보이게 둔다.
        const page = await loadPage(meetingId)
        if (page && process.env.PAGES_BUCKET) {
          await deletePageFiles(page, 'p')
          await deletePageFiles(page, 'drafts')
        }
        if (page) {
          await ddb.send(new DeleteCommand({ TableName: PAGES_TABLE, Key: { meetingId } }))
        }
        await deleteMeetingAudio(meetingId)
        await ddb.send(new DeleteCommand({ TableName: SNAPSHOTS_TABLE(), Key: { meetingId } }))
        // 대화를 먼저 지운다. 실패하면 던져서 500 으로 끝내고 미팅 항목은 남긴다(재시도 가능).
        await deleteMessages(ddb, meetingId)
        const meetingKey = { TableName: process.env.MEETINGS_TABLE, Key: { meetingId } }
        if (process.env.ARCHIVE_TABLE || process.env.NOTION_TABLE) {
          // Close the same transaction that a schedule lookup or archive update checks for ownership.
          const deletes = [{ Delete: meetingKey }]
          if (process.env.ARCHIVE_TABLE) deletes.push({ Delete: { TableName: process.env.ARCHIVE_TABLE, Key: { meetingId } } })
          await ddb.send(new TransactWriteCommand({ TransactItems: [
            ...deletes,
            ...(process.env.NOTION_TABLE ? [{ Delete: {
              TableName: process.env.NOTION_TABLE, Key: { userId, sk: `meeting#${meetingId}` },
            } }] : []),
          ] }))
        } else {
          await ddb.send(new DeleteCommand(meetingKey))
        }
        return respond(204, '')
      }

      default:
        return respond(405, { error: 'Method not allowed' })
    }
  } catch (err) {
    console.error('Meetings handler error:', err)
    return respond(500, { error: 'Internal server error' })
  }
}
