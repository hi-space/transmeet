import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda'
import { randomBytes, randomUUID } from 'crypto'
import { gunzipSync, gzipSync } from 'zlib'
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import { DecryptCommand, EncryptCommand, KMSClient } from '@aws-sdk/client-kms'
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda'
import type { ResolveSchedule, ScheduleSettings } from './scheduleStore'
import { buildMeetingMarkdown, meetingLabel } from '../../../src/lib/meetingExport'
import { isNotionExportContent, isNotionKind, type NotionKind, type NotionPlace, type NotionSavedKind } from '../../../src/types/notion'
import { callerId, ownsMeeting } from '../shared/owner'
import { countBlocks, divider, markdownToBlocks, section, toggle } from './blocks'
import { createNotion, NotionError, type Notion, type NotionPage } from './client'
import {
  authorizeUrl,
  CALLBACK_PATH,
  exchangeCode,
  oauthApp,
  OAuthError,
  refreshGrant,
  revokeToken,
} from './oauth'
import {
  blockUrl,
  isFoldable,
  newRow,
  parseNotionLink,
  placeAfter,
  plainText,
  resolveTable,
  resolveTarget,
  tableTitle,
  tableUrl,
  UserError,
  type Table,
  type Target,
} from './target'

// 회의록을 사용자의 Notion 에 저장한다.
//   GET    /me/notion             → { connected, oauth, last4?, workspace, target, table? }. exportPreference=1 이면 내보내기 기본값도 반환
//   PUT    /me/notion             { token?, targetUrl? } → 같은 모양. 둘 다 Notion 에 확인한 뒤 저장한다
//   PUT    /me/notion             { exportContent?, exportKind?, autoExport? } → 204. 지정한 사용자 기본값만 갱신
//   PUT    /me/notion             { table: 테이블 ID·링크 | null } → 연결 정보. 회의를 행으로 쌓을 테이블. null 이면 일정 페이지에 저장한다
//   DELETE /me/notion             → 204
//   GET    /me/notion/pages       ?q=검색어 → { items } 페이지 · ?inside=페이지ID → { items } 그 안의 토글 · ?tables=1 → { items } 테이블
//   POST   /me/notion/oauth       { origin } → { url, state } Notion 팝업 주소
//   PUT    /me/notion/oauth       { code, state } → 연결 정보. 팝업을 연 사용자 본인만 끝낼 수 있다
//   GET    /meetings/{id}/notion  → { saved?, job? }
//   POST   /meetings/{id}/notion  { label, markdown, transcript?, content?, kind, replace?, targetUrl? | scheduleEntryId? | tableId? } → 202 { saved?, job }
//
//   직접 호출 { notionAutoExport: { userId, meetingId } } → { status, message? } 요약이 만들어진 뒤 백엔드가 부른다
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
const EXPORT_PREFERENCE = 'export-content'
const OAUTH_STATE = 'oauth-state'
const OAUTH_STATE_MS = 10 * 60_000
const meetingKey = (meetingId: string) => `meeting#${meetingId}`
// 비동기 호출 본문 한도(256KB) 안에서. 압축한 뒤의 크기라 한글 발언 수천 건이 들어간다.
const PAYLOAD_MAX = 240_000
const TEXT_MAX = 3_000_000
// Lambda 제한 시간(10분)이 지나면 작업은 끝난 것이 확실하다
const JOB_STALE_MS = 11 * 60_000
// 펼쳐 넣은 블록은 초당 3개쯤만 지울 수 있다
const CLEANUP_MS = 120_000
const PROGRESS_EVERY_MS = 2_000

interface Connection extends ScheduleSettings {
  token: Uint8Array
  /** 팝업으로 연결했을 때만 있다 */
  refreshToken?: Uint8Array
  /** 토큰을 직접 넣었을 때만 있다 */
  last4?: string
  workspace?: string
  workspaceId?: string
  target?: { url: string; title: string; place: Target['place'] }
  /** 있으면 일정 페이지 대신 여기에 회의마다 한 행씩 쌓는다 */
  table?: Table
}

interface Saved {
  id: string
  /** inline 이나 row 로 넣은 블록 전부. 교체할 때 이것만 지운다 */
  ids?: string[]
  url: string
  kind: NotionSavedKind
  /** 행이 있는 테이블과, 앞 내용 뒤에 구분선을 두고 이어 썼는지 */
  tableId?: string
  divider?: boolean
  savedAt: string
  /** 요약만 저장했을 때만 있다. 자동 저장은 이것만 새 요약으로 바꾼다 */
  summaryOnly?: boolean
}

interface Job {
  id: string
  /** 요약이 만들어진 뒤 자동으로 시작한 저장 */
  auto?: boolean
  status: 'running' | 'done' | 'failed'
  startedAt: string
  done: number
  total: number
  message?: string
}

interface ExportRecord {
  saved?: Saved
  job?: Job
  destination?: Connection['target']
}

export interface WorkerEvent {
  notionJob: {
    userId: string
    meetingId: string
    jobId: string
    connectionId?: string
    startedAt: string
    auto?: boolean
    summaryOnly?: boolean
    kind: NotionKind
    label: string
    target: Target
    previousIds?: string[]
    /** gzip + base64 로 줄인 { markdown, transcript } */
    content: string
  }
}

const respond = (statusCode: number, body?: unknown): APIGatewayProxyResult => ({
  statusCode,
  headers: {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'private, no-store',
  },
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

async function decrypt(userId: string, blob: Uint8Array): Promise<string> {
  const { Plaintext } = await kms.send(
    new DecryptCommand({
      KeyId: process.env.NOTION_KEY_ID,
      CiphertextBlob: blob,
      EncryptionContext: { userId },
    })
  )
  return Buffer.from(Plaintext!).toString('utf8')
}

async function encrypt(userId: string, value: string): Promise<Uint8Array> {
  const { CiphertextBlob } = await kms.send(
    new EncryptCommand({
      KeyId: process.env.NOTION_KEY_ID,
      Plaintext: Buffer.from(value, 'utf8'),
      EncryptionContext: { userId },
    })
  )
  return CiphertextBlob!
}

const sameToken = (a: Connection, b: Connection) => Buffer.compare(a.token, b.token) === 0

/** 만료된 토큰을 바꾼다. 다른 요청이 먼저 바꿨으면 그것을 쓴다. 바뀐 값은 connection 에도 반영한다. */
async function renewToken(userId: string, connection: Connection): Promise<string | undefined> {
  const takeNewer = async () => {
    const latest = await loadConnection(userId)
    if (!latest || latest.scheduleId !== connection.scheduleId)
      throw new UserError(409, 'Notion 연결이 바뀌었습니다. 다시 시도해 주세요.')
    if (sameToken(latest, connection)) return undefined
    Object.assign(connection, latest)
    return decrypt(userId, latest.token)
  }
  const newer = await takeNewer()
  if (newer) return newer
  const app = await oauthApp()
  if (!app || !connection.refreshToken) return undefined
  try {
    const grant = await refreshGrant(app, await decrypt(userId, connection.refreshToken))
    const token = await encrypt(userId, grant.access_token)
    const refreshToken = grant.refresh_token
      ? await encrypt(userId, grant.refresh_token)
      : connection.refreshToken
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { userId, sk: CONNECTION },
        UpdateExpression: 'SET #token = :new, refreshToken = :refresh',
        ConditionExpression: '#token = :token',
        ExpressionAttributeNames: { '#token': 'token' },
        ExpressionAttributeValues: {
          ':new': token,
          ':refresh': refreshToken,
          ':token': connection.token,
        },
      })
    )
    Object.assign(connection, { token, refreshToken })
    return grant.access_token
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return takeNewer()
    if (!(error instanceof OAuthError)) throw error
    console.error('Notion token refresh failed:', error.message)
    // 동시에 두 번 바꾸면 한쪽은 이미 쓴 refresh token 으로 거절된다
    return takeNewer()
  }
}

async function openNotion(userId: string, connection: Connection, deadline: number): Promise<Notion> {
  return createNotion(await decrypt(userId, connection.token), {
    deadline,
    ...(connection.refreshToken ? { renew: () => renewToken(userId, connection) } : {}),
  })
}

async function schedules(userId: string, current?: Connection) {
  const connection = current ?? await loadConnection(userId)
  if (!connection) return undefined
  // Backfill existing connections without changing the identity another request just assigned.
  if (!connection.scheduleId) {
    const { Attributes } = await ddb.send(new UpdateCommand({
      TableName: TABLE, Key: { userId, sk: CONNECTION },
      UpdateExpression: 'SET scheduleId = if_not_exists(scheduleId, :id)',
      ConditionExpression: '#token = :token', ExpressionAttributeNames: { '#token': 'token' },
      ExpressionAttributeValues: { ':id': randomUUID(), ':token': connection.token },
      ReturnValues: 'ALL_NEW',
    }))
    Object.assign(connection, Attributes)
  }
  const { scheduleStore } = await import('./scheduleStore')
  return scheduleStore(ddb, userId, connection, deadline => openNotion(userId, connection, deadline))
}

async function warmSchedule(userId: string) {
  if (!process.env.AWS_LAMBDA_FUNCTION_NAME || !process.env.BEDROCK_MODEL_ID) return
  try {
    await lambda.send(new InvokeCommand({
      FunctionName: process.env.AWS_LAMBDA_FUNCTION_NAME, InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ scheduleWarm: userId })),
    }))
  } catch {
    // First summary also discovers sources when the initial scan was unavailable.
    console.warn('Could not queue Notion schedule discovery')
  }
}

const publicConnection = async (connection?: Connection) => {
  // 앱 정보를 못 읽어도 토큰으로 연결한 사용자는 계속 쓸 수 있어야 한다
  const oauth = await oauthApp().then(Boolean, (error) => {
    console.error('Notion OAuth settings unavailable:', String(error))
    return false
  })
  return connection
    ? {
        connected: true,
        oauth,
        last4: connection.last4,
        workspace: connection.workspace,
        target: connection.target,
        table: connection.table && {
          id: connection.table.id, title: connection.table.title, url: connection.table.url,
        },
      }
    : { connected: false, oauth }
}

function targetId(link: string): string {
  const id = parseNotionLink(link)
  if (!id) throw new UserError(400, 'Notion 페이지나 블록의 링크가 아닙니다.')
  return id
}

const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : undefined

// ─── 연결 ───────────────────────────────────────────────────────────────────

/** Notion 에 확인하는 동안 다른 창에서 해제하거나 바꾼 연결을 되살리지 않는다. */
async function putConnection(userId: string, next: Connection, current?: Connection) {
  try {
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: { userId, sk: CONNECTION, ...next },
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

async function saveConnection(userId: string, input: Record<string, unknown>) {
  const current = await loadConnection(userId)
  const deadline = Date.now() + 20_000
  if (input.token !== undefined) {
    const token = text(input.token, 500)
    // 헤더에 그대로 들어가므로 공백·제어 문자를 막는다
    if (!token || !/^[\x21-\x7e]{20,}$/.test(token))
      throw new UserError(400, 'Notion 토큰 형식이 아닙니다.')
    let me
    try {
      me = await createNotion(token, { deadline }).me()
    } catch (error) {
      if (error instanceof NotionError && error.status === 401)
        throw new UserError(400, 'Notion이 이 토큰을 받지 않았습니다. 다시 복사해 주세요.')
      throw error
    }
    // 다른 워크스페이스의 토큰일 수 있어 저장 위치는 새로 고르게 한다
    const updated = await putConnection(
      userId,
      {
        token: await encrypt(userId, token),
        last4: token.slice(-4),
        scheduleId: randomUUID(),
        scheduleTimeZone: text(input.timeZone, 80),
        workspace: me.bot?.workspace_name ?? undefined,
      },
      current
    )
    await warmSchedule(userId)
    return updated
  }
  if (!current) throw new UserError(400, '먼저 Notion을 연결해 주세요.')
  const url = text(input.targetUrl, 2000)
  if (!url) throw new UserError(400, 'Notion 페이지나 블록의 링크를 넣어 주세요.')
  const notion = await openNotion(userId, current, deadline)
  const { title, place } = await resolveTarget(notion, targetId(url))
  const target = { url, title, place }
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE, Key: { userId, sk: CONNECTION }, UpdateExpression: 'SET #target = :target',
      ConditionExpression: '#token = :token', ExpressionAttributeNames: { '#token': 'token', '#target': 'target' },
      ExpressionAttributeValues: { ':token': current.token, ':target': target },
    }))
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException)
      throw new UserError(409, '그사이 Notion 연결이 바뀌었습니다. 설정을 다시 열어 확인해 주세요.')
    throw error
  }
  return publicConnection({ ...current, target })
}

/** 회의를 쌓을 테이블을 정하거나 뺀다. */
async function saveTable(userId: string, input: Record<string, unknown>) {
  const current = await loadConnection(userId)
  if (!current) throw new UserError(400, '먼저 Notion을 연결해 주세요.')
  let table: Table | undefined
  if (input.table !== null) {
    const picked = text(input.table, 2000)
    if (!picked) throw new UserError(400, '저장할 테이블을 골라 주세요.')
    const id = parseNotionLink(picked) ?? parseNotionLink(blockUrl(picked))
    if (!id) throw new UserError(400, 'Notion 테이블의 링크가 아닙니다.')
    const source = await resolveTable(await openNotion(userId, current, Date.now() + 20_000), id)
    const calendar = [current.preferredSource, ...(current.scheduleSources ?? [])].some(
      (known) => known?.kind === 'data_source' && known.id === source.id && known.confirmed
    )
    table = {
      id: source.id, title: tableTitle(source), url: tableUrl(source), ...(calendar && { calendar }),
    }
  }
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE, Key: { userId, sk: CONNECTION },
      UpdateExpression: table ? 'SET #table = :table' : 'REMOVE #table',
      ConditionExpression: '#token = :token', ExpressionAttributeNames: { '#token': 'token', '#table': 'table' },
      ExpressionAttributeValues: { ':token': current.token, ...(table && { ':table': table }) },
    }))
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException)
      throw new UserError(409, '그사이 Notion 연결이 바뀌었습니다. 설정을 다시 열어 확인해 주세요.')
    throw error
  }
  return publicConnection({ ...current, table })
}

async function disconnect(userId: string) {
  const connection = await loadConnection(userId)
  await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { userId, sk: CONNECTION } }))
  if (!connection?.refreshToken) return
  // 우리 쪽에서는 이미 지웠다. Notion 쪽 취소는 실패해도 해제를 막지 않는다.
  try {
    const app = await oauthApp()
    if (app) await revokeToken(app, await decrypt(userId, connection.token))
  } catch (error) {
    console.error('Notion token revocation failed:', error instanceof Error ? error.message : 'unknown')
  }
}

// ─── 팝업 연결 ──────────────────────────────────────────────────────────────

async function startOAuth(userId: string, input: Record<string, unknown>) {
  const app = await oauthApp()
  if (!app) throw new UserError(404, 'Notion 팝업 연결이 아직 준비되지 않았습니다.')
  const origins = (process.env.APP_ORIGINS ?? '').split(',')
  const origin = origins.find((allowed) => allowed && allowed === input.origin)
  if (!origin) throw new UserError(400, '이 주소에서는 Notion 팝업으로 연결할 수 없습니다.')
  const redirectUri = origin + CALLBACK_PATH
  const state = randomBytes(32).toString('base64url')
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: { userId, sk: OAUTH_STATE, state, redirectUri, expiresAt: Date.now() + OAUTH_STATE_MS },
    })
  )
  return { url: authorizeUrl(app, redirectUri, state), state }
}

/**
 * state 는 로그인한 사용자의 것과 같아야 한다. 남이 만든 팝업 주소로 허용한 Notion 이
 * 그 사람의 계정에 연결되는 것을 막는다.
 */
async function finishOAuth(userId: string, input: Record<string, unknown>) {
  const code = text(input.code, 2000)
  const state = text(input.state, 200)
  const app = await oauthApp()
  const retry = 'Notion 연결을 마치지 못했습니다. 다시 연결해 주세요.'
  if (!app || !code || !state) throw new UserError(400, retry)
  let redirectUri: string
  try {
    // 한 번 쓴 state 는 바로 지운다
    const { Attributes } = await ddb.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: { userId, sk: OAUTH_STATE },
        ConditionExpression: '#state = :state AND expiresAt > :now',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':state': state, ':now': Date.now() },
        ReturnValues: 'ALL_OLD',
      })
    )
    redirectUri = Attributes!.redirectUri
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) throw new UserError(400, retry)
    throw error
  }
  const current = await loadConnection(userId)
  let grant
  try {
    grant = await exchangeCode(app, code, redirectUri)
  } catch (error) {
    if (!(error instanceof OAuthError)) throw error
    console.error('Notion code exchange failed:', error.message)
    throw new UserError(400, retry)
  }
  const sameWorkspace = !!current?.workspaceId && current.workspaceId === grant.workspace_id
  const updated = await putConnection(
    userId,
    {
      scheduleId: (sameWorkspace && current?.scheduleId) || randomUUID(),
      preferredSource: sameWorkspace ? current?.preferredSource : undefined,
      scheduleSources: sameWorkspace ? current?.scheduleSources : undefined,
      scheduleTimeZone: text(input.timeZone, 80) ?? (sameWorkspace ? current?.scheduleTimeZone : undefined),
      token: await encrypt(userId, grant.access_token),
      refreshToken: grant.refresh_token ? await encrypt(userId, grant.refresh_token) : undefined,
      workspace: grant.workspace_name ?? undefined,
      workspaceId: grant.workspace_id,
      // 페이지를 더 허용하려고 다시 연결한 것이면 저장 위치를 지킨다
      target:
        current?.workspaceId && current.workspaceId === grant.workspace_id
          ? current.target
          : undefined,
      table: sameWorkspace ? current?.table : undefined,
    },
    current
  )
  await warmSchedule(userId)
  return updated
}

// ─── 위치 고르기 ────────────────────────────────────────────────────────────

const MAX_CHILD_REQUESTS = 5

function pagePlace(page: NotionPage): NotionPlace {
  return {
    id: page.id, pageId: page.id, url: blockUrl(page.id), kind: 'page', hasChildren: true,
    editedAt: page.last_edited_time,
    icon: page.icon?.type === 'emoji' ? page.icon.emoji : undefined,
    title: (Object.values(page.properties).find(value => value.type === 'title')?.title ?? [])
      .map(part => part.plain_text ?? '').join('').slice(0, 200),
  }
}

async function listPlaces(userId: string, query: Record<string, string | undefined>) {
  const connection = await loadConnection(userId)
  if (!connection) throw new UserError(400, '먼저 Notion을 연결해 주세요.')
  const notion = await openNotion(userId, connection, Date.now() + 20_000)
  const cursor = text(query.cursor, 500)
  if (query.tables === '1') {
    const result = await notion.searchDataSources(cursor, (query.q ?? '').trim().slice(0, 200))
    return {
      items: result.results.filter((source) => !source.in_trash).map((source): NotionPlace => ({
        id: source.id, kind: 'data_source', title: tableTitle(source), url: tableUrl(source),
      })),
      nextCursor: result.next_cursor ?? undefined,
    }
  }
  if (query.inside === undefined) {
    const result = await notion.search((query.q ?? '').trim().slice(0, 200), cursor)
    return { items: result.results.filter(page => !page.in_trash && !page.is_archived).map(pagePlace),
      nextCursor: result.next_cursor ?? undefined }
  }
  const parentId = targetId(blockUrl(query.inside))
  if (query.tree === '1') {
    if (query.kind === 'database') {
      const db = await notion.database(parentId)
      return { items: db.data_sources.map(source => ({
        id: source.id, title: source.name, kind: 'data_source', url: blockUrl(parentId), hasChildren: true,
      })) }
    }
    if (query.kind === 'data_source') {
      const result = await notion.queryDataSource(parentId, [], undefined, cursor)
      return { items: result.results.filter(page => !page.in_trash && !page.is_archived).map(pagePlace),
        nextCursor: result.next_cursor ?? undefined }
    }
    const pageId = query.pageId ? targetId(blockUrl(query.pageId)) : parentId
    const { results, next_cursor } = await notion.children(parentId, cursor)
    const items: NotionPlace[] = []
    for (const block of results) {
      if (block.in_trash) continue
      const page = block.type === 'child_page'
      const database = block.type === 'child_database'
      const foldable = isFoldable(block)
      if (!page && !database && !foldable && !block.has_children) continue
      items.push({
        id: block.id, pageId: page ? block.id : pageId,
        kind: page ? 'page' : database ? 'database' : foldable ? 'block' : 'container',
        hasChildren: page || database || !!block.has_children,
        title: plainText(block) || (block.type === 'column' ? '열' : block.type === 'column_list' ? '열 목록' : '하위 항목'),
        url: page || database ? blockUrl(block.id) : blockUrl(pageId, block.id),
      })
    }
    return { items, nextCursor: next_cursor ?? undefined }
  }
  // Older clients know how to choose only a toggle on the first level.
  const pageId = parentId
  const items: { id: string; url: string; title: string }[] = []
  let legacyCursor: string | undefined
  for (let i = 0; i < MAX_CHILD_REQUESTS; i += 1) {
    const { results, next_cursor } = await notion.children(pageId, legacyCursor)
    for (const block of results.filter(isFoldable))
      items.push({ id: block.id, url: blockUrl(pageId, block.id), title: plainText(block) })
    if (!next_cursor) break
    legacyCursor = next_cursor
  }
  return { items }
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
  const choice = Item?.destination
  const destination = choice?.connectionId && choice.connectionId === (await loadConnection(userId))?.scheduleId
    ? choice.target as Connection['target'] : undefined
  if (job?.status === 'running' && Date.now() - Date.parse(job.startedAt) > JOB_STALE_MS)
    return {
      saved,
      destination,
      job: { ...job, status: 'failed', message: '저장이 중간에 멈췄습니다. 다시 시도해 주세요.' },
    }
  return { saved, job, destination }
}

async function setMeetingDestination(userId: string, meetingId: string, input: Record<string, unknown>) {
  const connection = await loadConnection(userId)
  if (!connection) throw new UserError(400, '먼저 Notion을 연결해 주세요.')
  if (!connection.scheduleId) await schedules(userId, connection)
  let target: Connection['target']
  if (input.targetUrl !== null) {
    const url = text(input.targetUrl, 2000)
    if (!url) throw new UserError(400, '저장할 페이지나 블록의 링크를 넣어 주세요.')
    const { title, place } = await resolveTarget(await openNotion(userId, connection, Date.now() + 18_000), targetId(url))
    target = { url, title, place }
  }
  try {
    await ddb.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: {
        TableName: process.env.MEETINGS_TABLE, Key: { meetingId }, ConditionExpression: 'userId = :user',
        ExpressionAttributeValues: { ':user': userId },
      } },
      { ConditionCheck: {
        TableName: TABLE, Key: { userId, sk: CONNECTION }, ConditionExpression: 'scheduleId = :cid',
        ExpressionAttributeValues: { ':cid': connection.scheduleId },
      } },
      { Update: {
        TableName: TABLE, Key: { userId, sk: meetingKey(meetingId) },
        UpdateExpression: target ? 'SET #dest = :choice' : 'REMOVE #dest',
        ExpressionAttributeNames: { '#dest': 'destination' },
        ...(target && { ExpressionAttributeValues: { ':choice': { connectionId: connection.scheduleId, target } } }),
      } },
    ] }))
  } catch (error) {
    if ((error as Error).name === 'TransactionCanceledException') throw new UserError(409, '연결이 바뀌었습니다. 다시 선택해 주세요.')
    throw error
  }
  return { destination: target }
}

const MAX_PLACE_CHECKS = 20

/** 이미 만든 행의 본문. after 가 있으면 그 가운데 남아 있는 마지막 블록 뒤, 없으면 맨 아래. */
async function rowPlace(notion: Notion, saved: Saved, after: string[] = []): Promise<Target | undefined> {
  try {
    const page = await notion.page(saved.id)
    if (page.in_trash || page.is_archived) return undefined
  } catch (error) {
    if (error instanceof NotionError && error.status === 404) return undefined
    throw error
  }
  const place: Target = {
    parentId: saved.id, pageId: saved.id, position: { type: 'end' }, title: '', place: 'page',
    row: { tableId: saved.tableId ?? '' },
  }
  for (const id of after.slice(-MAX_PLACE_CHECKS).reverse()) {
    try {
      const block = await notion.block(id)
      if (!block.in_trash && block.parent.page_id === saved.id)
        return { ...place, position: { type: 'after_block', after_block: { id } } }
    } catch (error) {
      if (!(error instanceof NotionError && error.status === 404)) throw error
    }
  }
  return place
}

/** 교체할 때는 이전에 저장한 블록의 바로 뒤에 새로 쓰고, 다 쓴 뒤 이전 것을 지운다. */
async function replacePlace(notion: Notion, saved: Saved): Promise<Target> {
  const missing = new UserError(
    409,
    '이전에 저장한 내용을 Notion에서 찾지 못했습니다. 새로 추가해 주세요.',
    'previous_missing'
  )
  if (saved.kind === 'row') {
    const place = await rowPlace(notion, saved, saved.ids)
    if (!place) throw missing
    return { ...place, row: { ...place.row!, divider: saved.divider } }
  }
  if (saved.ids) {
    // 사용자가 몇 개를 지웠을 수 있어 뒤에서부터 남아 있는 블록을 찾는다
    for (const id of saved.ids.slice(-MAX_PLACE_CHECKS).reverse()) {
      try {
        const block = await notion.block(id)
        if (!block.in_trash) return await placeAfter(notion, block)
      } catch (error) {
        if (!(error instanceof NotionError && error.status === 404)) throw error
      }
    }
    throw missing
  }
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

/**
 * 자동 교체. 일정이나 저장 위치가 다른 페이지로 바뀌었으면 그쪽으로 옮기고, 이전 것이 없어졌으면 새로 쓴다.
 * stay 면 이전 것이 남아 있는 한 옮기지 않는다.
 */
async function replaceOrMove(notion: Notion, saved: Saved, chosenPlace?: () => Promise<Target>, stay = false): Promise<Target> {
  let place: Target | undefined
  try {
    place = await replacePlace(notion, saved)
  } catch (error) {
    if (!(chosenPlace && error instanceof UserError && error.code === 'previous_missing')) throw error
  }
  if (place && stay) return place
  const wanted = await chosenPlace?.()
  return place && (!wanted || wanted.pageId === place.pageId) ? place : wanted!
}

/** The schedule link may identify a database row or a timed block inside a daily note. */
async function scheduleTarget(notion: Notion, entry: { url: string; title: string }): Promise<Target> {
  const pageUrl = new URL(entry.url)
  const anchor = pageUrl.hash
  pageUrl.hash = ''
  const pageId = targetId(pageUrl.href)
  if (anchor) {
    const place = await resolveTarget(notion, targetId(entry.url))
    if (place.pageId !== pageId) throw new UserError(409, '일정 블록이 다른 페이지로 이동했습니다. 저장 위치를 다시 골라 주세요.')
    return place
  }
  const page = await notion.page(pageId)
  if (page.in_trash || page.is_archived) throw new UserError(400, '휴지통에 있는 일정 페이지입니다.')
  return { parentId: pageId, pageId, position: { type: 'end' }, title: entry.title, place: 'page' }
}

export interface AutoExportEvent {
  notionAutoExport: { userId: string; meetingId: string }
}

/** Lambda 는 UTC 로 돈다. 시간대를 뺀 현지 시각으로 바꿔 두면 화면에서 저장할 때와 같은 날짜가 나온다. */
function localTime(value: string, timeZone: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('sv-SE', { timeZone }).replace(' ', 'T')
}

/**
 * 새 요약을 설정의 기본 방식으로 저장한다. 전에 저장한 요약이 있으면 새 요약으로 바꾼다.
 * 전에 저장한 것이 회의록이거나 대화가 들어 있으면 요약으로 덮지 않고 저장 버튼에 맡긴다.
 */
async function autoExport({ userId, meetingId }: AutoExportEvent['notionAutoExport']) {
  const skipped = (message?: string) => ({ status: 'skipped' as const, ...(message && { message }) })
  if (!(await ownsMeeting(ddb, meetingId, userId))) return skipped()
  const [{ Item: preference }, connection, record, { Item: meeting }] = await Promise.all([
    ddb.send(new GetCommand({ TableName: TABLE, Key: { userId, sk: EXPORT_PREFERENCE }, ConsistentRead: true })),
    loadConnection(userId),
    loadRecord(userId, meetingId),
    ddb.send(new GetCommand({
      TableName: process.env.MEETINGS_TABLE, Key: { meetingId }, ConsistentRead: true,
      ProjectionExpression: 'title, createdAt, summary',
    })),
  ])
  if (preference?.autoExport !== true || !connection || !meeting?.summary?.trim()) return skipped()
  if ((record.saved && !record.saved.summaryOnly) || record.job?.status === 'running') return skipped()
  const source = {
    title: String(meeting.title ?? ''),
    startedAt: localTime(String(meeting.createdAt ?? ''), connection.scheduleTimeZone ?? 'Asia/Seoul'),
    summary: String(meeting.summary),
    messages: [],
  }
  try {
    await startExport(userId, meetingId, {
      label: meetingLabel(source),
      markdown: buildMeetingMarkdown({ meeting: source, includeTranscript: false, omitTitle: true, content: 'summary' }),
      kind: isNotionKind(preference.exportKind) ? preference.exportKind : 'inline',
      content: 'summary',
      replace: !!record.saved,
    }, true)
    return { status: 'started' as const }
  } catch (error) {
    if (error instanceof UserError)
      return error.code === 'running' ? skipped() : { status: 'failed' as const, message: error.message }
    if (error instanceof NotionError) return { status: 'failed' as const, message: notionMessage(error) }
    throw error
  }
}

async function startExport(userId: string, meetingId: string, input: Record<string, unknown>, auto = false) {
  const label = text(input.label, 500)
  const markdown = typeof input.markdown === 'string' ? input.markdown : ''
  const transcript = typeof input.transcript === 'string' ? input.transcript : ''
  if (!label || !(markdown.trim() || transcript.trim()))
    throw new UserError(400, '저장할 내용이 없습니다.')
  if (!isNotionKind(input.kind))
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

  const previous = input.replace === true ? record.saved : undefined
  if (input.replace === true && !previous)
    throw new UserError(409, '이전에 저장한 내용이 없습니다. 새로 추가해 주세요.', 'previous_missing')
  const explicit = text(input.targetUrl, 2000)
  if (input.targetUrl !== undefined && !explicit)
    throw new UserError(400, '저장할 Notion 링크가 올바르지 않습니다.')
  if (input.tableId !== undefined && input.tableId !== connection.table?.id)
    throw new UserError(409, '설정의 저장 테이블이 바뀌었습니다. 저장 위치를 다시 확인해 주세요.')
  // 이번만 고른 자리, 이 회의에 정해 둔 자리가 기본 테이블보다 먼저다
  const table =
    input.tableId !== undefined || (!explicit && input.scheduleEntryId === undefined && !record.destination)
      ? connection.table
      : undefined
  let selected: { id: string; url: string; title: string } | undefined
  if (!table && (!previous || auto) && !explicit && (input.scheduleEntryId !== undefined || !record.destination)) {
    const store = await schedules(userId, connection)
    if (auto) {
      // 요약을 만들면서 이미 찾았다. 여기서 또 찾지 않는다.
      selected = (await store?.get(meetingId))?.selected
      if (!selected && !previous)
        throw new UserError(400, '연결된 일정이 없어 Notion에 자동 저장하지 못했어요. 회의 정보에서 일정이나 저장 위치를 골라 주세요.')
      // 시작할 때 짐작한 일정이 확인되지 않은 채 남았을 수 있다. 엉뚱한 페이지에 쓰지 않는다.
      if (selected && !(await store?.trusted(meetingId))) {
        selected = undefined
        if (!previous) throw new UserError(400, '연결된 일정이 녹음 시간과 맞는지 확실하지 않아 Notion에 자동 저장하지 않았어요. 일정을 확인하고 저장해 주세요.')
      }
    } else if (input.scheduleEntryId !== undefined) {
      selected = (await store?.get(meetingId))?.selected
      if (!selected || selected.id !== input.scheduleEntryId)
        throw new UserError(409, '연결된 일정이 바뀌었습니다. 저장 위치를 다시 확인해 주세요.')
    } else {
      selected = (await store?.resolve({
        userId, meetingId, transcript: text(input.scheduleExcerpt, 8000) ?? '', timeZone: text(input.timeZone, 80),
      }, { reuseSelection: true }))?.selected
    }
  }

  const notion = await openNotion(userId, connection, Date.now() + 20_000)
  const chosenPlace = async () => {
    if (table) {
      // 요약을 저장한 회의에 회의록을 더하면 같은 행에 이어 쓴다. 회의 하나는 행 하나다.
      const { saved } = record
      const row = !previous && saved?.kind === 'row' && saved.tableId === table.id && await rowPlace(notion, saved)
      if (row) return { ...row, row: { ...row.row!, divider: true } }
      const { Item: meeting } = await ddb.send(new GetCommand({
        TableName: process.env.MEETINGS_TABLE, Key: { meetingId }, ProjectionExpression: 'title, createdAt',
      }))
      const at = Date.parse(meeting?.createdAt ?? '')
      return newRow(notion, table, {
        label,
        title: String(meeting?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
        startedAt: Number.isNaN(at) ? undefined : new Date(at).toISOString(),
      })
    }
    if (selected) return scheduleTarget(notion, selected)
    const link = explicit ?? record.destination?.url
    if (!link) throw new UserError(400, '이 회의의 저장 위치를 선택해 주세요.')
    return resolveTarget(notion, targetId(link))
  }
  let target: Target
  if (previous && auto) target = await replaceOrMove(notion, previous, 
    table || selected || record.destination ? chosenPlace : undefined, !!table || previous.kind === 'row')
  else target = previous ? await replacePlace(notion, previous) : await chosenPlace()

  const job: Job = {
    id: randomUUID(),
    status: 'running',
    startedAt: new Date().toISOString(),
    done: 0,
    total: 0,
    ...(auto && { auto }),
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { userId, sk: meetingKey(meetingId) },
        UpdateExpression: 'SET job = :job',
        // 두 번 눌러도 한 번만 쓴다
        ConditionExpression: '(attribute_not_exists(job) OR job.#status <> :running OR job.startedAt < :stale)' +
          (auto ? (previous ? ' AND saved.id = :previous' : ' AND attribute_not_exists(saved)') : '') +
          (selected ? ' AND #schedule.connectionId = :cid AND #schedule.selectedId = :sid' : ''),
        ExpressionAttributeNames: { '#status': 'status', ...(selected ? { '#schedule': 'schedule' } : {}) },
        ExpressionAttributeValues: {
          ...(selected ? { ':cid': connection.scheduleId, ':sid': selected.id } : {}),
          ...(auto && previous ? { ':previous': previous.id } : {}),
          ':job': job,
          ':running': 'running',
          ':stale': new Date(Date.now() - JOB_STALE_MS).toISOString(),
        },
      })
    )
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) {
      if (selected && (await loadRecord(userId, meetingId)).job?.status !== 'running')
        throw new UserError(409, '연결된 일정이 바뀌었습니다. 저장 위치를 다시 확인해 주세요.')
      throw busy
    }
    throw error
  }
  // 페이지로 만든 것은 페이지로만 바꾼다. 나머지는 펼치기와 토글 사이를 오갈 수 있다.
  const chosen = input.kind
  const kind =
    previous && previous.kind !== 'row' && (previous.kind === 'page' || chosen === 'page') ? previous.kind : chosen
  const event: WorkerEvent = {
    notionJob: {
      userId,
      meetingId,
      jobId: job.id,
      connectionId: connection.scheduleId,
      startedAt: job.startedAt,
      ...(auto && { auto }),
      ...(input.content === 'summary' && !transcript.trim() && { summaryOnly: true }),
      kind,
      label,
      target,
      // 행은 남기고 그 안에 우리가 쓴 블록만 바꾼다. 새 행을 만드는 것은 이전 행이 없어졌을 때뿐이다.
      previousIds: previous && (previous.ids ?? (previous.kind === 'row' ? [] : [previous.id])),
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

/** 사용자가 이미 지운 블록(404, 휴지통에 있어 400)은 건너뛴다. */
async function removeAll(notion: Notion, ids: string[]) {
  for (const id of ids) {
    try {
      await notion.remove(id)
    } catch (error) {
      if (!(error instanceof NotionError && [400, 404].includes(error.status))) throw error
    }
  }
}

async function runExport(input: WorkerEvent['notionJob'], context: Context) {
  const { userId, kind, label, target, previousIds } = input
  const job: Job = {
    id: input.jobId,
    status: 'running',
    startedAt: input.startedAt,
    done: 0,
    total: 0,
    ...(input.auto && { auto: true }),
  }
  const endsAt = Date.now() + context.getRemainingTimeInMillis()
  let connection: Connection | undefined
  let created: string[] = []
  try {
    connection = await loadConnection(userId)
    if (!connection || (input.connectionId && connection.scheduleId !== input.connectionId))
      throw new UserError(400, 'Notion 연결이 바뀌었습니다. 다시 저장해 주세요.')
    // 실패했을 때 쓰던 블록을 치울 시간을 남긴다
    const notion = await openNotion(userId, connection, endsAt - CLEANUP_MS)

    const { markdown, transcript } = JSON.parse(
      gunzipSync(Buffer.from(input.content, 'base64')).toString('utf8')
    ) as { markdown: string; transcript: string }
    let blocks = markdownToBlocks(markdown)
    if (transcript.trim()) blocks.push(toggle('전체 대화', markdownToBlocks(transcript)))
    if (target.row?.divider) blocks.unshift(divider())
    if (!target.row && kind === 'inline') blocks = section(label, blocks)
    job.total = countBlocks(blocks)
    await updateJob(input, job)

    let reportedAt = Date.now()
    const report = async (count: number) => {
      job.done += count
      if (Date.now() - reportedAt < PROGRESS_EVERY_MS) return
      reportedAt = Date.now()
      await updateJob(input, job)
    }
    let place: Pick<Saved, 'id' | 'url' | 'ids'>
    if (target.row) {
      const { properties } = target.row
      const id = properties ? (await notion.createRow(target.parentId, properties)).id : target.pageId
      if (properties) created = [id]
      const ids: string[] = []
      await notion.write(id, blocks, report, target.position, (added) => {
        ids.push(...added)
        // 실패하면 새 행은 통째로, 있던 행은 이번에 쓴 블록만 치운다
        if (!properties) created.push(...added)
      })
      place = { id, url: blockUrl(id), ids }
    } else if (kind === 'inline') {
      await notion.write(target.parentId, blocks, report, target.position, (ids) => {
        created.push(...ids)
      })
      // 링크는 구분선 다음의 회의 제목으로 연다
      place = { id: created[1], url: blockUrl(target.pageId, created[1]), ids: created }
    } else {
      if (kind === 'page') {
        const { id, url } = await notion.createPage(target.pageId, label)
        place = { id, url }
      } else {
        const id = await notion.insert(target.parentId, toggle(label), target.position)
        place = { id, url: blockUrl(target.pageId, id) }
      }
      created = [place.id]
      await notion.write(place.id, blocks, report)
    }

    const saved: Saved = {
      ...place, kind: target.row ? 'row' : kind, savedAt: new Date().toISOString(),
      ...(target.row && { tableId: target.row.tableId, ...(target.row.divider && { divider: true }) }),
      ...(input.summaryOnly && { summaryOnly: true }),
    }
    // 여기부터는 새 내용이 온전하다. 이전 것을 못 지워도 새로 쓴 것을 되돌리지 않는다.
    created = []
    if (previousIds) {
      try {
        await removeAll(notion, previousIds)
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
    if (created.length && connection) {
      try {
        await removeAll(await openNotion(userId, connection, endsAt - 5_000), created)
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
    if (method === 'GET') {
      const [connection, preference] = await Promise.all([
        loadConnection(userId).then(publicConnection),
        event.queryStringParameters?.exportPreference === '1'
          ? ddb.send(new GetCommand({
              TableName: TABLE, Key: { userId, sk: EXPORT_PREFERENCE }, ConsistentRead: true,
            }))
          : undefined,
      ])
      const { exportContent, exportKind, autoExport } = preference?.Item ?? {}
      return respond(200, {
        ...connection,
        ...(isNotionExportContent(exportContent) && { exportContent }),
        ...(isNotionKind(exportKind) && { exportKind }),
        ...(typeof autoExport === 'boolean' && { autoExport }),
      })
    }
    if (method === 'PUT' && ('exportContent' in input || 'exportKind' in input || 'autoExport' in input)) {
      const { exportContent, exportKind, autoExport } = input
      const updates = []
      const values: Record<string, string | boolean> = {}
      if ('autoExport' in input) {
        if (typeof autoExport !== 'boolean') throw new UserError(400, '자동 저장 설정이 올바르지 않습니다.')
        updates.push('autoExport = :auto')
        values[':auto'] = autoExport
      }
      if ('exportContent' in input) {
        if (!isNotionExportContent(exportContent)) throw new UserError(400, '저장할 내용을 선택해 주세요.')
        updates.push('exportContent = :content')
        values[':content'] = exportContent
      }
      if ('exportKind' in input) {
        if (!isNotionKind(exportKind)) throw new UserError(400, '저장 방식이 올바르지 않습니다.')
        updates.push('exportKind = :kind')
        values[':kind'] = exportKind
      }
      await ddb.send(new UpdateCommand({
        TableName: TABLE, Key: { userId, sk: EXPORT_PREFERENCE },
        UpdateExpression: 'SET ' + updates.join(', '),
        ExpressionAttributeValues: values,
      }))
      return respond(204)
    }
    if (method === 'PUT' && 'table' in input) return respond(200, await saveTable(userId, input))
    if (method === 'PUT') return respond(200, await saveConnection(userId, input))
    if (method === 'DELETE') {
      await disconnect(userId)
      return respond(204)
    }
  }
  if (event.resource === '/me/notion/pages' && method === 'GET')
    return respond(200, await listPlaces(userId, event.queryStringParameters ?? {}))
  if (event.resource === '/me/notion/oauth') {
    if (method === 'POST') return respond(200, await startOAuth(userId, input))
    if (method === 'PUT') return respond(200, await finishOAuth(userId, input))
  }
  const meetingId = event.pathParameters?.id
  if (event.resource === '/meetings/{id}/notion/schedule' && meetingId) {
    if (!(await ownsMeeting(ddb, meetingId, userId))) return respond(404, { error: 'Meeting not found' })
    const store = await schedules(userId)
    if (!store) return respond(200, { connected: false, candidates: [] })
    if (method === 'GET') return respond(200, await store.get(meetingId))
    if (method === 'POST' && input.findPast === true) return respond(200, await store.findPast(
      meetingId, text(input.scheduleExcerpt, 8000) ?? '', text(input.timeZone, 80), text(input.firstSpeechAt, 40), input.previewOnly === true
    ))
    if (method === 'POST') return respond(200, await store.resolve({
      userId, meetingId, transcript: text(input.scheduleExcerpt, 8000) ?? '', timeZone: text(input.timeZone, 80),
    }, { reuseSelection: true }))
    if (method === 'PUT') return respond(200, await store.choose(meetingId, input))
  }
  if (event.resource === '/meetings/{id}/notion' && meetingId) {
    if (!(await ownsMeeting(ddb, meetingId, userId)))
      return respond(404, { error: 'Meeting not found' })
    if (method === 'GET') return respond(200, await loadRecord(userId, meetingId))
    if (method === 'PUT') return respond(200, await setMeetingDestination(userId, meetingId, input))
    if (method === 'POST') return respond(202, await startExport(userId, meetingId, input))
  }
  return respond(405, { error: 'Method not allowed' })
}

export async function handler(
  event: APIGatewayProxyEvent | WorkerEvent | { scheduleWarm: string } | { scheduleResolve: ResolveSchedule } | AutoExportEvent,
  context: Context
): Promise<APIGatewayProxyResult | void | (import('../../../src/types/schedule').ScheduleEntry & { meetingTitle?: string }) |
  import('../../../src/types/schedule').MeetingSchedule | Awaited<ReturnType<typeof autoExport>> | null> {
  // API Gateway 이벤트의 최상위 키는 요청자가 정할 수 없어 HTTP 로 작업을 흉내 낼 수 없다
  if ('scheduleWarm' in event) {
    const store = await schedules(event.scheduleWarm)
    if (store) await store.warm()
    return
  }
  if ('scheduleResolve' in event) {
    const input = event.scheduleResolve
    if (!await ownsMeeting(ddb, input.meetingId, input.userId)) return null
    const store = await schedules(input.userId)
    const live = input.mode === 'recordingStart' || input.mode === 'recordingRetry' || input.mode === 'snapshot'
    if (!store) return live ? { connected: false, candidates: [] } : null
    const schedule = input.mode === 'saved' || input.mode === 'snapshot'
      ? await store.get(input.meetingId) : await store.resolve(input)
    return live ? schedule : schedule.selected ? { ...schedule.selected, meetingTitle: schedule.meetingTitle } : null
  }
  if ('notionAutoExport' in event) return autoExport(event.notionAutoExport)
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
