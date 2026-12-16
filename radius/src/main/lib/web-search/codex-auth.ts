import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const OPENAI_CODEX_PROVIDER_ID = 'openai-codex'
export const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses'
export const OPENAI_CODEX_BASE_URL = 'https://chatgpt.com/backend-api'
export const OPENAI_AUTH_CLAIM = 'https://api.openai.com/auth'

export interface CodexCredential {
  accessToken: string
  accountId: string
}

function expandHomePath(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return path.join(homedir(), value.slice(2))
  return value
}

function agentDirPath(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR
  if (envDir && envDir.trim()) {
    return expandHomePath(envDir)
  }
  const radiusHome = process.env.RADIUS_HOME?.trim()
  const radiusBrowserHome = radiusHome ? expandHomePath(radiusHome) : path.join(homedir(), '.radius-browser')
  return path.join(radiusBrowserHome, 'pi', 'agent')
}

function safeJsonRead<T = unknown>(filePath: string): T | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const part = String(token).split('.')[1]
    if (!part) return null
    const normalized = part.replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

function openAICodexAccountId(token: string, credential: Record<string, unknown> | null): string {
  if (credential && typeof credential.accountId === 'string' && credential.accountId) {
    return credential.accountId
  }
  const payload = decodeJwtPayload(token)
  const auth = payload && (payload[OPENAI_AUTH_CLAIM] as Record<string, unknown> | undefined)
  return auth && typeof auth === 'object' && typeof auth.chatgpt_account_id === 'string'
    ? auth.chatgpt_account_id
    : ''
}

export function readOpenAICodexCredential(): CodexCredential | null {
  const auth = safeJsonRead<Record<string, unknown>>(path.join(agentDirPath(), 'auth.json'))
  const credential = auth && typeof auth === 'object' ? (auth[OPENAI_CODEX_PROVIDER_ID] as Record<string, unknown> | undefined) : undefined
  if (!credential || typeof credential !== 'object') return null
  if (credential.type === 'oauth' && typeof credential.access === 'string' && credential.access) {
    const accountId = openAICodexAccountId(credential.access, credential)
    if (!accountId) return null
    return { accessToken: credential.access, accountId }
  }
  return null
}

export function resolveCodexResponsesUrl(baseUrl: string | undefined): string {
  const raw = typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : OPENAI_CODEX_BASE_URL
  const normalized = raw.replace(/\/+$/, '')
  if (normalized.endsWith('/codex/responses')) return normalized
  if (normalized.endsWith('/codex')) return normalized + '/responses'
  return normalized + '/codex/responses'
}
