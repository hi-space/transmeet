import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda'
import { randomUUID } from 'crypto'
import { gunzipSync, gzipSync } from 'zlib'
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { DecryptCommand, EncryptCommand, KMSClient } from '@aws-sdk/client-kms'
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda'
import { callerId, ownsMeeting } from '../shared/owner'
import { countBlocks, markdownToBlocks, toggle } from './blocks'
import { createNotion, NotionError, type Notion } from './client'
import {
  blockUrl,
  parseNotionLink,
  placeAfter,
  resolveTarget,
  UserError,
  type Target,
} from './target'

// 회의록을 사용자의 Notion 에 저장한다.
//   GET    /me/notion             → { connected, last4, workspace, target }
//   PUT    /me/notion             { token?, targetUrl? } → 같은 모양. 둘 다 Notion 에 확인한 뒤 저장한다
//   DELETE /me/notion             → 204
//   GET    /meetings/{id}/notion  → { saved?, job? }
//   POST   /meetings/{id}/notion  { label, markdown, transcript?, kind, replace?, targetUrl? } → 202 { saved?, job }
//
// 쓰기는 초당 3회 제한 때문에 API Gateway 의 29초를 넘길 수 있어, 자리만 확인하고 자기 자신을 비동기로 불러 쓴다.
// 토큰은 KMS 로 암호화해 두고(암호화 컨텍스트 = userId) 응답과 로그에 남기지 않는다.

const REGION = process.env.REGION
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }), {
  marshallOptions: { removeUndefinedValues: true },
})
const kms = new KMSClient({ region: REGION })
const lambda = new LambdaClient({ region: REGION })

const TABLE = process.env.NOTION_TABLE
const CONNECTION = 'connection'
const meetingKey = (meetingId: string) => `meeting#${meetingId}`
// 비동기 호출 본문 한도(256KB) 안에서. 압축한 뒤의 크기라 한글 발언 수천 건이 들어간다.
const PAYLOAD_MAX = 240_000
const TEXT_MAX = 3_000_000
// Lambda 제한 시간(10분)이 지나면 작업은 끝난 것이 확실하다
const JOB_STALE_MS = 11 * 60_000
const CLEANUP_MS = 40_000
const PROGRESS_EVERY_MS = 2_000

type Kind = 'toggle' | 'page'

interface Connection {
  token: Uint8Array
  last4: string
  workspace?: string
  target?: { url: string; title: string; place: Target['place'] }
}

interface Saved {
  id: string
  url: string
  kind: Kind
  savedAt: string
}

interface Job {
  id: string
  status: 'running' | 'done' | 'failed'
  startedAt: string
  done: number
  total: number
  message?: string
}

interface ExportRecord {
  saved?: Saved
  job?: Job
}

export interface WorkerEvent {
  notionJob: {
    userId: string
    meetingId: string
    jobId: string
    startedAt: string
    kind: Kind
    label: string
    target: Target
    previousId?: string
    /** gzip + base64 로 줄인 { markdown, transcript } */
    content: string
  }
}

const respond = (statusCode: number, body?: unknown): APIGatewayProxyResult => ({
  statusCode,
  headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
  body: body === undefined ? '' : JSON.stringify(body),
})

function notionMessage(error: NotionError): string {
  if (error.status === 401)
    return 'Notion 토큰이 만료됐거나 취소됐습니다. 설정에서 다시 연결해 주세요.'
  if (error.status === 403)
    return 'Notion 연결에 필요한 권한이 없습니다. 콘텐츠 읽기·업데이트·삽입 권한을 켜 주세요.'
  if (error.status === 404)
    return 'Notion에서 페이지를 찾지 못했습니다. 페이지의 ••• 메뉴 > 연결에서 이 연결을 추가했는지 확인해 주세요.'
  if (error.status === 429 || error.status === 529)
    return 'Notion이 지금 요청을 받지 않습니다. 잠시 뒤 다시 시도해 주세요.'
  if (error.status === 400) return 'Notion이 이 내용을 받지 않았습니다.'
  return 'Notion이 응답하지 않았습니다. 잠시 뒤 다시 시도해 주세요.'
}

async function loadConnection(userId: string): Promise<Connection | undefined> {
  const { Item } = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: { userId, sk: CONNECTION }, ConsistentRead: true })
  )
  return Item as Connection | undefined
}

async function decryptToken(userId: string, connection: Connection): Promise<string> {
  const { Plaintext } = await kms.send(
    new DecryptCommand({
      KeyId: process.env.NOTION_KEY_ID,
      CiphertextBlob: connection.token,
      EncryptionContext: { userId },
    })
  )
  return Buffer.from(Plaintext!).toString('utf8')
}

const publicConnection = (connection?: Connection) =>
  connection
    ? {
        connected: true,
        last4: connection.last4,
        workspace: connection.workspace,
        target: connection.target,
      }
    : { connected: false }

function targetId(link: string): string {
  const id = parseNotionLink(link)
  if (!id) throw new UserError(400, 'Notion 페이지나 블록의 링크가 아닙니다.')
  return id
}

const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : undefined

// ─── 연결 ───────────────────────────────────────────────────────────────────

async function saveConnection(userId: string, input: Record<string, unknown>) {
  const current = await loadConnection(userId)
  let next = current
  let token: string
  if (input.token !== undefined) {
    const value = text(input.token, 500)
    // 헤더에 그대로 들어가므로 공백·제어 문자를 막는다
    if (!value || !/^[\x21-\x7e]{20,}$/.test(value))
      throw new UserError(400, 'Notion 토큰 형식이 아닙니다.')
    token = value
    let me
    try {
      me = await createNotion(token, { deadline: Date.now() + 20_000 }).me()
    } catch (error) {
      if (error instanceof NotionError && error.status === 401)
        throw new UserError(400, 'Notion이 이 토큰을 받지 않았습니다. 다시 복사해 주세요.')
      throw error
    }
    const { CiphertextBlob } = await kms.send(
      new EncryptCommand({
        KeyId: process.env.NOTION_KEY_ID,
        Plaintext: Buffer.from(token, 'utf8'),
        EncryptionContext: { userId },
      })
    )
    next = {
      token: CiphertextBlob!,
      last4: token.slice(-4),
      workspace: me.bot?.workspace_name ?? undefined,
      // 다른 워크스페이스의 토큰일 수 있어 기본 위치는 새로 확인받는다
      target: undefined,
    }
  } else {
    if (!current) throw new UserError(400, '먼저 Notion을 연결해 주세요.')
    token = await decryptToken(userId, current)
  }
  if (input.targetUrl !== undefined) {
    const url = text(input.targetUrl, 2000)
    if (!url) throw new UserError(400, 'Notion 페이지나 블록의 링크를 넣어 주세요.')
    const notion = createNotion(token, { deadline: Date.now() + 20_000 })
    const { title, place } = await resolveTarget(notion, targetId(url))
    next = { ...next!, target: { url, title, place } }
  }
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { userId, sk: CONNECTION, ...next },
        // Notion 에 확인하는 동안 다른 창에서 해제하거나 바꾼 연결을 되살리지 않는다
        ...(current
          ? {
              ConditionExpression: '#token = :token',
              ExpressionAttributeNames: { '#token': 'token' },
              ExpressionAttributeValues: { ':token': current.token },
            }
          : { ConditionExpression: 'attribute_not_exists(sk)' }),
      })
    )
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException)
      throw new UserError(409, '그사이 Notion 연결이 바뀌었습니다. 설정을 다시 열어 확인해 주세요.')
    throw error
  }
  return publicConnection(next)
}

// ─── 회의 저장 ──────────────────────────────────────────────────────────────

async function loadRecord(userId: string, meetingId: string): Promise<ExportRecord> {
  const { Item } = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: { userId, sk: meetingKey(meetingId) },
      ConsistentRead: true,
    })
  )
  const { saved, job } = (Item ?? {}) as ExportRecord
  if (job?.status === 'running' && Date.now() - Date.parse(job.startedAt) > JOB_STALE_MS)
    return {
      saved,
      job: { ...job, status: 'failed', message: '저장이 중간에 멈췄습니다. 다시 시도해 주세요.' },
    }
  return { saved, job }
}

/** 교체할 때는 이전에 저장한 블록의 바로 뒤에 새로 쓰고, 다 쓴 뒤 이전 것을 지운다. */
async function replacePlace(notion: Notion, saved: Saved): Promise<Target> {
  const missing = new UserError(
    409,
    '이전에 저장한 내용을 Notion에서 찾지 못했습니다. 새로 추가해 주세요.',
    'previous_missing'
  )
  try {
    const block = await notion.block(saved.id)
    if (block.in_trash) throw missing
    if (saved.kind === 'toggle') return await placeAfter(notion, block)
    const pageId = block.parent.page_id
    if (!pageId) throw missing
    return { parentId: pageId, position: { type: 'end' }, pageId, title: '', place: 'page' }
  } catch (error) {
    if (error instanceof NotionError && error.status === 404) throw missing
    throw error
  }
}

async function startExport(userId: string, meetingId: string, input: Record<string, unknown>) {
  const label = text(input.label, 500)
  const markdown = typeof input.markdown === 'string' ? input.markdown : ''
  const transcript = typeof input.transcript === 'string' ? input.transcript : ''
  if (!label || !(markdown.trim() || transcript.trim()))
    throw new UserError(400, '저장할 내용이 없습니다.')
  if (input.kind !== 'toggle' && input.kind !== 'page')
    throw new UserError(400, '저장 방식이 올바르지 않습니다.')
  const content = gzipSync(JSON.stringify({ markdown, transcript })).toString('base64')
  if (markdown.length + transcript.length > TEXT_MAX || content.length > PAYLOAD_MAX)
    throw new UserError(413, '회의가 너무 길어 한 번에 저장할 수 없습니다. 대화 전체를 빼고 저장해 주세요.')

  const [connection, record] = await Promise.all([
    loadConnection(userId),
    loadRecord(userId, meetingId),
  ])
  if (!connection) throw new UserError(400, '먼저 설정에서 Notion을 연결해 주세요.')
  const busy = new UserError(409, '이 회의를 Notion에 저장하고 있습니다.', 'running')
  if (record.job?.status === 'running') throw busy

  const notion = createNotion(await decryptToken(userId, connection), {
    deadline: Date.now() + 20_000,
  })
  const previous = input.replace === true ? record.saved : undefined
  if (input.replace === true && !previous)
    throw new UserError(409, '이전에 저장한 내용이 없습니다. 새로 추가해 주세요.', 'previous_missing')
  const link = text(input.targetUrl, 2000) ?? connection.target?.url
  if (!previous && !link) throw new UserError(400, '저장할 위치의 Notion 링크를 넣어 주세요.')
  const target = previous
    ? await replacePlace(notion, previous)
    : await resolveTarget(notion, targetId(link!))

  const job: Job = {
    id: randomUUID(),
    status: 'running',
    startedAt: new Date().toISOString(),
    done: 0,
    total: 0,
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { userId, sk: meetingKey(meetingId) },
        UpdateExpression: 'SET job = :job',
        // 두 번 눌러도 한 번만 쓴다
        ConditionExpression:
          'attribute_not_exists(job) OR job.#status <> :running OR job.startedAt < :stale',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':job': job,
          ':running': 'running',
          ':stale': new Date(Date.now() - JOB_STALE_MS).toISOString(),
        },
      })
    )
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) throw busy
    throw error
  }
  const event: WorkerEvent = {
    notionJob: {
      userId,
      meetingId,
      jobId: job.id,
      startedAt: job.startedAt,
      kind: previous?.kind ?? input.kind,
      label,
      target,
      previousId: previous?.id,
      content,
    },
  }
  try {
    await lambda.send(
      new InvokeCommand({
        FunctionName: process.env.AWS_LAMBDA_FUNCTION_NAME,
        InvocationType: 'Event',
        Payload: Buffer.from(JSON.stringify(event)),
      })
    )
  } catch (error) {
    await updateJob(event.notionJob, {
      ...job,
      status: 'failed',
      message: '저장을 시작하지 못했습니다. 다시 시도해 주세요.',
    })
    throw error
  }
  return { saved: record.saved, job }
}

/** 이 작업이 아직 최신일 때만 기록한다. 회의가 지워졌으면 기록을 되살리지 않는다. */
async function updateJob(
  { userId, meetingId, jobId }: Pick<WorkerEvent['notionJob'], 'userId' | 'meetingId' | 'jobId'>,
  job: Job,
  saved?: Saved
) {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { userId, sk: meetingKey(meetingId) },
        UpdateExpression: `SET job = :job${saved ? ', saved = :saved' : ''}`,
        ConditionExpression: 'job.id = :id',
        ExpressionAttributeValues: {
          ':job': job,
          ':id': jobId,
          ...(saved ? { ':saved': saved } : {}),
        },
      })
    )
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error
  }
}

async function runExport(input: WorkerEvent['notionJob'], context: Context) {
  const { userId, kind, label, target, previousId } = input
  const job: Job = {
    id: input.jobId,
    status: 'running',
    startedAt: input.startedAt,
    done: 0,
    total: 0,
  }
  const endsAt = Date.now() + context.getRemainingTimeInMillis()
  let token: string | undefined
  let createdId: string | undefined
  try {
    const connection = await loadConnection(userId)
    if (!connection) throw new UserError(400, 'Notion 연결이 해제됐습니다.')
    token = await decryptToken(userId, connection)
    // 실패했을 때 쓰던 블록을 치울 시간을 남긴다
    const notion = createNotion(token, { deadline: endsAt - CLEANUP_MS })

    const { markdown, transcript } = JSON.parse(
      gunzipSync(Buffer.from(input.content, 'base64')).toString('utf8')
    ) as { markdown: string; transcript: string }
    const blocks = markdownToBlocks(markdown)
    if (transcript.trim()) blocks.push(toggle('전체 대화', markdownToBlocks(transcript)))
    job.total = countBlocks(blocks)
    await updateJob(input, job)

    let url: string
    if (kind === 'page') {
      const page = await notion.createPage(target.pageId, label)
      createdId = page.id
      url = page.url
    } else {
      createdId = await notion.insert(target.parentId, toggle(label), target.position)
      url = blockUrl(target.pageId, createdId)
    }
    let reportedAt = Date.now()
    await notion.write(createdId, blocks, async (count) => {
      job.done += count
      if (Date.now() - reportedAt < PROGRESS_EVERY_MS) return
      reportedAt = Date.now()
      await updateJob(input, job)
    })

    const saved: Saved = { id: createdId, url, kind, savedAt: new Date().toISOString() }
    // 여기부터는 새 내용이 온전하다. 이전 것을 못 지워도 새로 쓴 것을 되돌리지 않는다.
    createdId = undefined
    if (previousId) {
      try {
        await notion.remove(previousId)
      } catch (error) {
        console.error('Notion previous block removal failed:', String(error))
        job.message = '새로 저장했지만 이전 내용은 지우지 못했습니다. Notion에서 직접 지워 주세요.'
      }
    }
    await updateJob(input, { ...job, status: 'done' }, saved)
  } catch (error) {
    // 오류 객체에 요청 내용이 실릴 수 있어 이름과 상태만 남긴다
    console.error('Notion export failed:', error instanceof Error ? `${error.name}: ${error.message}` : 'unknown')
    let message =
      error instanceof NotionError
        ? notionMessage(error)
        : error instanceof UserError
          ? error.message
          : '저장하지 못했습니다. 다시 시도해 주세요.'
    if (createdId && token) {
      try {
        await createNotion(token, { deadline: endsAt - 5_000 }).remove(createdId)
      } catch (cleanupError) {
        console.error('Notion cleanup failed:', String(cleanupError))
        message += ' 쓰다 만 내용이 Notion에 남아 있을 수 있습니다.'
      }
    }
    await updateJob(input, { ...job, status: 'failed', message })
  }
}

// ─── 진입점 ─────────────────────────────────────────────────────────────────

async function handleRequest(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const userId = callerId(event)
  if (!userId) return respond(401, { error: 'Unauthorized' })
  const method = event.httpMethod
  let input: Record<string, unknown> = {}
  if (method === 'PUT' || method === 'POST') {
    try {
      input = JSON.parse(event.body ?? '')
    } catch {
      return respond(400, { error: 'Invalid request body' })
    }
    if (!input || typeof input !== 'object') return respond(400, { error: 'Invalid request body' })
  }

  if (event.resource === '/me/notion') {
    if (method === 'GET') return respond(200, publicConnection(await loadConnection(userId)))
    if (method === 'PUT') return respond(200, await saveConnection(userId, input))
    if (method === 'DELETE') {
      await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { userId, sk: CONNECTION } }))
      return respond(204)
    }
  }
  const meetingId = event.pathParameters?.id
  if (event.resource === '/meetings/{id}/notion' && meetingId) {
    if (!(await ownsMeeting(ddb, meetingId, userId)))
      return respond(404, { error: 'Meeting not found' })
    if (method === 'GET') return respond(200, await loadRecord(userId, meetingId))
    if (method === 'POST') return respond(202, await startExport(userId, meetingId, input))
  }
  return respond(405, { error: 'Method not allowed' })
}

export async function handler(
  event: APIGatewayProxyEvent | WorkerEvent,
  context: Context
): Promise<APIGatewayProxyResult | void> {
  // API Gateway 이벤트의 최상위 키는 요청자가 정할 수 없어 HTTP 로 작업을 흉내 낼 수 없다
  if ('notionJob' in event) return runExport(event.notionJob, context)
  try {
    return await handleRequest(event)
  } catch (error) {
    if (error instanceof UserError)
      return respond(error.status, { error: error.message, code: error.code })
    if (error instanceof NotionError)
      return respond(error.status === 429 || error.status >= 500 ? 503 : 400, {
        error: notionMessage(error),
      })
    console.error('Notion handler error:', error instanceof Error ? `${error.name}: ${error.message}` : 'unknown')
    return respond(500, { error: 'Internal server error' })
  }
}
