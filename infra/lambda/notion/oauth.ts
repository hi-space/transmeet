import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm'

// Notion 팝업 연결(OAuth). 앱 정보는 SSM 파라미터 두 개에 둔다. 없으면 토큰을 직접 넣는 방식만 보인다.
//   {NOTION_OAUTH_PREFIX}/client-id · {NOTION_OAUTH_PREFIX}/client-secret (SecureString)

const API = 'https://api.notion.com/v1/oauth'
const NOTION_VERSION = '2026-12-01'
export const CALLBACK_PATH = '/noprecache/notion-callback.html'

interface App {
  id: string
  secret: string
}

export interface Grant {
  access_token: string
  refresh_token?: string | null
  workspace_id?: string
  workspace_name?: string | null
}

export class OAuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(`Notion OAuth ${status} ${code}`)
  }
}

const ssm = new SSMClient({ region: process.env.REGION })
const FOUND_MS = 5 * 60_000
// 앱을 막 등록했을 때 곧바로 보이도록 없다는 답은 짧게만 기억한다
const MISSING_MS = 30_000
let cached: { app?: App; until: number } | undefined

export async function oauthApp(): Promise<App | undefined> {
  if (cached && Date.now() < cached.until) return cached.app
  const names = ['client-id', 'client-secret'].map((name) => `${process.env.NOTION_OAUTH_PREFIX}/${name}`)
  const { Parameters = [] } = await ssm.send(
    new GetParametersCommand({ Names: names, WithDecryption: true })
  )
  const [id, secret] = names.map((name) => Parameters.find((p) => p.Name === name)?.Value?.trim())
  const app = id && secret ? { id, secret } : undefined
  cached = { app, until: Date.now() + (app ? FOUND_MS : MISSING_MS) }
  return app
}

async function call<T>(app: App, path: string, body: Record<string, string>): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${API}/${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${app.id}:${app.secret}`).toString('base64')}`,
        'Notion-Version': NOTION_VERSION,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
    throw new OAuthError(504, 'network')
  }
  const result = (await response.json().catch(() => ({}))) as T & { error?: string; code?: string }
  if (!response.ok) throw new OAuthError(response.status, result.error ?? result.code ?? 'unknown')
  return result
}

export function authorizeUrl(app: App, redirectUri: string, state: string): string {
  const query = new URLSearchParams({
    client_id: app.id,
    redirect_uri: redirectUri,
    response_type: 'code',
    owner: 'user',
    state,
  })
  return `${API}/authorize?${query}`
}

export const exchangeCode = (app: App, code: string, redirectUri: string) =>
  call<Grant>(app, 'token', { grant_type: 'authorization_code', code, redirect_uri: redirectUri })

export const refreshGrant = (app: App, refreshToken: string) =>
  call<Grant>(app, 'token', { grant_type: 'refresh_token', refresh_token: refreshToken })

export const revokeToken = (app: App, token: string) => call<unknown>(app, 'revoke', { token })
