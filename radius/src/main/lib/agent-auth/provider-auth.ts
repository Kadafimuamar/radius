import type {
  OAuthAuthInfo,
  OAuthCredentials,
  OAuthPrompt,
} from '@earendil-works/pi-ai/oauth'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { chmod, mkdir, readFile } from 'node:fs/promises'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import path from 'node:path'

import {
  INFERENCE_AZURE_OPENAI_PROVIDER_ID,
  getInferenceProviderDefinition,
  INFERENCE_OPENAI_API_PROVIDER_ID,
  INFERENCE_OPENAI_CODEX_PROVIDER_ID,
  type InferenceProviderId,
} from '../../../shared/agent-auth/inference-providers.ts'
import { getCatalogModel } from './provider-model-metadata'
import { writeUtf8File } from '../encoding/safe-utf8.ts'
import { radiusBrowserHome } from '../persistence/radius-browser-state.ts'
import {
  renderOAuthErrorHtml,
  renderOAuthSuccessHtml,
} from './oauth-page.ts'

export { INFERENCE_AZURE_OPENAI_PROVIDER_ID, INFERENCE_OPENAI_API_PROVIDER_ID, INFERENCE_OPENAI_CODEX_PROVIDER_ID }
export const INFERENCE_OPENAI_CODEX_PROVIDER_NAME = 'Codex account'
export const INFERENCE_ANTHROPIC_PROVIDER_ID = 'anthropic'
export const INFERENCE_ANTHROPIC_PROVIDER_NAME = 'Claude Code'
export const INFERENCE_OAUTH_TIMEOUT_MS = 5 * 60 * 1000

const INFERENCE_AZURE_OPENAI_BASE_URL_PLACEHOLDER = 'https://YOUR_RESOURCE_NAME.openai.azure.com/openai/v1'
const INFERENCE_AZURE_OPENAI_DEPLOYMENT_PLACEHOLDER = 'YOUR_DEPLOYMENT_NAME'
const INFERENCE_AZURE_OPENAI_DEFAULT_MODEL_ID = 'gpt-5.5'
const INFERENCE_OPENAI_CODEX_CALLBACK_HOSTS = ['127.0.0.1', '::1'] as const
const INFERENCE_OPENAI_CODEX_PREFERRED_CALLBACK_PORT = 1455
const INFERENCE_OPENAI_CODEX_DYNAMIC_PORT_ATTEMPTS = 10
const INFERENCE_OPENAI_CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
const INFERENCE_OPENAI_CODEX_AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize'
const INFERENCE_OPENAI_CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token'
const INFERENCE_OPENAI_CODEX_SCOPE = 'openid profile email offline_access'
const INFERENCE_OPENAI_CODEX_AUTH_CLAIM = 'https://api.openai.com/auth'
const INFERENCE_OPENAI_CODEX_LOG_PREFIX = '[browser-shell:provider-auth:openai-codex]'
const INFERENCE_ANTHROPIC_CALLBACK_HOSTS = INFERENCE_OPENAI_CODEX_CALLBACK_HOSTS
const INFERENCE_ANTHROPIC_PREFERRED_CALLBACK_PORT = 53692
const INFERENCE_ANTHROPIC_DYNAMIC_PORT_ATTEMPTS = 10
const INFERENCE_ANTHROPIC_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
const INFERENCE_ANTHROPIC_AUTHORIZE_URL = 'https://claude.com/cai/oauth/authorize'
const INFERENCE_ANTHROPIC_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token'
const INFERENCE_ANTHROPIC_SCOPE = 'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload'
const INFERENCE_ANTHROPIC_LOG_PREFIX = '[browser-shell:provider-auth:anthropic]'
const INFERENCE_AGENT_DIR_ENV = 'PI_CODING_AGENT_DIR'
const INFERENCE_AGENT_CONFIG_FILENAMES = ['auth.json', 'models.json'] as const
const completedLegacyAgentMigrationKeys = new Set<string>()

type OpenAICodexLogDetails = Record<string, boolean | number | string | string[] | null | undefined>

function getOAuthSuccessHtml(): string {
  return renderOAuthSuccessHtml()
}

function oAuthErrorHtml(providerName: string, message: string): string {
  return renderOAuthErrorHtml(providerName, message)
}

function openAICodexErrorHtml(message: string): string {
  return oAuthErrorHtml('Codex', message)
}

function anthropicErrorHtml(message: string): string {
  return oAuthErrorHtml(INFERENCE_ANTHROPIC_PROVIDER_NAME, message)
}

function openAICodexLog(message: string, details: OpenAICodexLogDetails = {}): void {
  console.info(`${INFERENCE_OPENAI_CODEX_LOG_PREFIX} ${message}`, JSON.stringify(details))
}

function openAICodexWarn(message: string, details: OpenAICodexLogDetails = {}): void {
  console.warn(`${INFERENCE_OPENAI_CODEX_LOG_PREFIX} ${message}`, JSON.stringify(details))
}

function anthropicLog(message: string, details: OpenAICodexLogDetails = {}): void {
  console.info(`${INFERENCE_ANTHROPIC_LOG_PREFIX} ${message}`, JSON.stringify(details))
}

function anthropicWarn(message: string, details: OpenAICodexLogDetails = {}): void {
  console.warn(`${INFERENCE_ANTHROPIC_LOG_PREFIX} ${message}`, JSON.stringify(details))
}

function describeOpenAICodexUrl(value: string): OpenAICodexLogDetails {
  try {
    const url = new URL(value)
    return {
      origin: url.origin,
      pathname: url.pathname,
      queryKeys: Array.from(new Set(url.searchParams.keys())).sort(),
    }
  } catch {
    return { invalidUrl: true }
  }
}

function openAICodexErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

type ApiKeyCredential = {
  type: 'api_key'
  key: string
}

type OAuthCredential = {
  type: 'oauth'
} & OAuthCredentials

export type AuthCredential = ApiKeyCredential | OAuthCredential
export type AuthData = Record<string, AuthCredential>
type ModelsProviderConfig = Record<string, unknown>
type ModelsConfig = Record<string, unknown> & {
  providers?: Record<string, ModelsProviderConfig>
}
export type ProviderAuthSource = 'auth-file' | 'environment' | 'ambient' | 'models-json' | 'none'
export type ProviderCredentialType = 'oauth' | 'api-key' | 'ambient' | 'none'

export type ProviderAuthStatus = {
  connected: boolean
  source: ProviderAuthSource
  credentialType: ProviderCredentialType
}

export type ProviderApiKeyResolution = {
  apiKey: string
  source: Extract<ProviderAuthSource, 'auth-file' | 'environment' | 'models-json'>
  envName?: string
}

type OpenAICodexCallbackResult =
  | { type: 'code'; code: string }
  | { type: 'id_token'; idToken: string }

type AnthropicCallbackResult = {
  code: string
  state: string
}

type OpenAICodexCallbackBindFailure = {
  host: string
  port: number
  code?: string
  error: string
}

type OpenAICodexCallbackBindSuccess = {
  host: string
  port: number
  server: Server
}

type OpenAICodexCallbackBinding = {
  port: number
  redirectUri: string
  servers: Server[]
  boundHosts: string[]
  usedFallbackPort: boolean
  bindFailures: OpenAICodexCallbackBindFailure[]
}

type OpenAICodexCallbackListenFunction = (
  createCallbackServer: (host: string) => Server,
  host: string,
  port: number,
) => Promise<OpenAICodexCallbackBindSuccess | OpenAICodexCallbackBindFailure>

export type OpenAICodexLocalServerOptions = {
  preferredPort?: number
  dynamicPortAttempts?: number
  hosts?: readonly string[]
}

export type AnthropicOAuthLoginOptions = OAuthProviderLoginOptions & {
  callbackServerOptions?: OpenAICodexLocalServerOptions
}

type OpenAICodexLocalServer = {
  port: number
  redirectUri: string
  boundHosts: string[]
  usedFallbackPort: boolean
  bindFailures: OpenAICodexCallbackBindFailure[]
  close: () => void
  cancelWait: () => void
  waitForCallback: () => Promise<OpenAICodexCallbackResult | null>
}

type AnthropicLocalServer = Omit<OpenAICodexLocalServer, 'waitForCallback'> & {
  waitForCallback: () => Promise<AnthropicCallbackResult | null>
}

export interface OAuthProviderLoginOptions {
  authPath?: string
  openExternal: (url: string) => Promise<void>
  signal?: AbortSignal
  timeoutMs?: number
  onAuth?: (info: OAuthAuthInfo) => void
  onDeviceCode?: (info: { userCode: string; verificationUri: string }) => void
  openDeviceCodeInBrowser?: boolean
  shouldOpenDeviceCodeInBrowser?: () => boolean
  onProgress?: (message: string) => void
  onPrompt?: (prompt: OAuthPrompt) => Promise<string>
}

export type OpenAICodexLoginOptions = OAuthProviderLoginOptions & {
  callbackServerOptions?: OpenAICodexLocalServerOptions
}

function expandTildePath(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return path.join(homedir(), value.slice(2))
  return value
}

export function getAgentDir(): string {
  const envDir = process.env[INFERENCE_AGENT_DIR_ENV]?.trim()
  return envDir ? expandTildePath(envDir) : getRadiusAgentDir()
}

export function getRadiusAgentDir(): string {
  return path.join(radiusBrowserHome(), 'pi', 'agent')
}

export function getLegacyAgentDir(): string {
  return path.join(homedir(), '.pi', 'agent')
}

export function getAuthPath(agentDir = getAgentDir()): string {
  return path.join(agentDir, 'auth.json')
}

export function getModelsPath(agentDir = getAgentDir()): string {
  return path.join(agentDir, 'models.json')
}

export async function ensureAgentDir(agentDir = getAgentDir()): Promise<string> {
  await mkdir(agentDir, { recursive: true, mode: 0o700 })
  return agentDir
}

function isDefaultRadiusAgentDir(agentDir: string): boolean {
  return !process.env[INFERENCE_AGENT_DIR_ENV]?.trim() && path.resolve(agentDir) === path.resolve(getRadiusAgentDir())
}

export function migrateLegacyAgentConfigIfNeeded({
  targetAgentDir = getAgentDir(),
  legacyAgentDir = getLegacyAgentDir(),
}: {
  targetAgentDir?: string
  legacyAgentDir?: string
} = {}): void {
  if (!isDefaultRadiusAgentDir(targetAgentDir)) return
  const resolvedTargetAgentDir = path.resolve(targetAgentDir)
  const resolvedLegacyAgentDir = path.resolve(legacyAgentDir)
  if (resolvedTargetAgentDir === resolvedLegacyAgentDir) return

  const migrationKey = `${resolvedTargetAgentDir}\0${resolvedLegacyAgentDir}`
  if (completedLegacyAgentMigrationKeys.has(migrationKey)) return

  const migratedFiles: string[] = []
  let hadCopyFailure = false
  for (const fileName of INFERENCE_AGENT_CONFIG_FILENAMES) {
    const sourcePath = path.join(resolvedLegacyAgentDir, fileName)
    const targetPath = path.join(resolvedTargetAgentDir, fileName)
    if (existsSync(targetPath) || !existsSync(sourcePath)) continue

    try {
      mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 })
      copyFileSync(sourcePath, targetPath)
      try {
        chmodSync(targetPath, 0o600)
      } catch {
        // Permissions are best-effort on non-POSIX filesystems.
      }
      migratedFiles.push(fileName)
    } catch (error) {
      hadCopyFailure = true
      console.warn('[browser-shell:provider-auth] skipped legacy provider config migration', JSON.stringify({
        legacyAgentDir: resolvedLegacyAgentDir,
        targetAgentDir: resolvedTargetAgentDir,
        fileName,
        error: error instanceof Error ? error.message : String(error),
      }))
    }
  }

  if (migratedFiles.length > 0) {
    console.info('[browser-shell:provider-auth] migrated legacy provider config into Radius Browser home', JSON.stringify({
      legacyAgentDir: resolvedLegacyAgentDir,
      targetAgentDir: resolvedTargetAgentDir,
      files: migratedFiles,
    }))
  }
  if (!hadCopyFailure) {
    completedLegacyAgentMigrationKeys.add(migrationKey)
  }
}

function migrateLegacyAgentConfigForPath(filePath: string): void {
  const agentDir = path.dirname(filePath)
  if (!isDefaultRadiusAgentDir(agentDir)) return
  migrateLegacyAgentConfigIfNeeded({ targetAgentDir: agentDir })
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}

function base64UrlEncode(buffer: Buffer): string {
  return buffer.toString('base64url')
}

function createOpenAICodexState(): string {
  return randomBytes(16).toString('hex')
}

function decodeOpenAICodexJwt(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  if (parts.length !== 3 || !parts[1]) return null

  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

function getOpenAICodexAccountId(token: string): string | null {
  const payload = decodeOpenAICodexJwt(token)
  const auth = payload?.[INFERENCE_OPENAI_CODEX_AUTH_CLAIM]
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) return null
  const accountId = (auth as { chatgpt_account_id?: unknown }).chatgpt_account_id
  return typeof accountId === 'string' && accountId.length > 0 ? accountId : null
}

function getOpenAICodexExpires(token: string): number {
  const payload = decodeOpenAICodexJwt(token)
  const exp = payload?.exp
  if (typeof exp === 'number' && Number.isFinite(exp) && exp > 0) {
    return exp * 1000
  }
  return Date.now() + INFERENCE_OAUTH_TIMEOUT_MS
}

export function createOpenAICodexCredentialsFromIdToken(idToken: string): OAuthCredentials {
  const accountId = getOpenAICodexAccountId(idToken)
  if (!accountId) {
    throw new Error('Failed to extract accountId from OpenAI Codex token.')
  }
  const expires = getOpenAICodexExpires(idToken)
  if (expires <= Date.now()) {
    openAICodexWarn('id-token callback rejected because token is expired', {
      expiredMsAgo: Date.now() - expires,
    })
    throw new Error('OpenAI Codex token is already expired. Return to Radius and try connecting again.')
  }

  return {
    access: idToken,
    refresh: idToken,
    expires,
    accountId,
  }
}

function createOpenAICodexRedirectUri(port: number): string {
  return `http://localhost:${port}/auth/callback`
}

async function createOpenAICodexAuthorizationFlow(
  state: string,
  redirectUri: string,
): Promise<{
  state: string
  verifier: string
  url: string
}> {
  const verifier = base64UrlEncode(randomBytes(32))
  const challenge = base64UrlEncode(createHash('sha256').update(verifier).digest())
  const url = new URL(INFERENCE_OPENAI_CODEX_AUTHORIZE_URL)

  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', INFERENCE_OPENAI_CODEX_CLIENT_ID)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('scope', INFERENCE_OPENAI_CODEX_SCOPE)
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', state)
  url.searchParams.set('id_token_add_organizations', 'true')
  url.searchParams.set('codex_cli_simplified_flow', 'true')
  url.searchParams.set('originator', 'pi')

  return { state, verifier, url: url.toString() }
}

export function parseOpenAICodexAuthorizationInput(
  input: string,
  expectedState?: string,
): OpenAICodexCallbackResult | null {
  const value = input.trim()
  if (!value) return null

  let url: URL | null = null
  try {
    url = new URL(value)
  } catch {
    // Plain code or query-string fallback.
  }

  const searchParams = url?.searchParams ?? (value.includes('=') ? new URLSearchParams(value) : null)
  if (searchParams) {
    const state = searchParams.get('state') ?? undefined
    if (state && expectedState && state !== expectedState) {
      throw new Error('State mismatch')
    }
    const idToken = searchParams.get('id_token')
    if (idToken) return { type: 'id_token', idToken }
    const code = searchParams.get('code')
    if (code) return { type: 'code', code }
  }

  if (value.includes('#')) {
    const [code, state] = value.split('#', 2)
    if (state && expectedState && state !== expectedState) {
      throw new Error('State mismatch')
    }
    return code ? { type: 'code', code } : null
  }

  return { type: 'code', code: value }
}

function sendOpenAICodexCallbackResponse(
  response: ServerResponse,
  statusCode: number,
  body: string,
): void {
  response.statusCode = statusCode
  response.setHeader('Content-Type', 'text/html; charset=utf-8')
  response.end(body)
}

function formatOpenAICodexBindFailures(
  failures: readonly OpenAICodexCallbackBindFailure[],
): string[] {
  return failures.map((failure) => `${failure.host}:${failure.port}:${failure.code ?? failure.error}`)
}

async function closeOpenAICodexServers(servers: readonly Server[]): Promise<void> {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
    if (!server.listening) {
      resolve()
      return
    }
    server.close(() => resolve())
  })))
}

function getOpenAICodexAddressPort(server: Server, requestedPort: number): number {
  const address = server.address()
  if (address && typeof address === 'object' && 'port' in address && typeof address.port === 'number') {
    return address.port
  }
  return requestedPort
}

function createOpenAICodexCallbackBinding(
  successes: readonly OpenAICodexCallbackBindSuccess[],
  usedFallbackPort: boolean,
  bindFailures: readonly OpenAICodexCallbackBindFailure[],
): OpenAICodexCallbackBinding {
  const port = successes[0]?.port
  if (!port) {
    throw new Error('No OpenAI Codex callback server was bound.')
  }
  return {
    port,
    redirectUri: createOpenAICodexRedirectUri(port),
    servers: successes.map((success) => success.server),
    boundHosts: successes.map((success) => success.host),
    usedFallbackPort,
    bindFailures: [...bindFailures],
  }
}

let openAICodexCallbackListenForTesting: OpenAICodexCallbackListenFunction | null = null

function listenOpenAICodexCallbackServerDefault(
  createCallbackServer: (host: string) => Server,
  host: string,
  port: number,
): Promise<OpenAICodexCallbackBindSuccess | OpenAICodexCallbackBindFailure> {
  return new Promise((resolve) => {
    const server = createCallbackServer(host)
    const onError = (error: Error) => {
      resolve({
        host,
        port,
        code: isNodeError(error) ? error.code : undefined,
        error: error.message,
      })
    }
    server.once('error', onError)
    server.listen(port, host, () => {
      server.off('error', onError)
      const actualPort = getOpenAICodexAddressPort(server, port)
      openAICodexLog('callback server listening', {
        host,
        port: actualPort,
        requestedPort: port,
      })
      resolve({ host, port: actualPort, server })
    })
  })
}

function listenOpenAICodexCallbackServer(
  createCallbackServer: (host: string) => Server,
  host: string,
  port: number,
): Promise<OpenAICodexCallbackBindSuccess | OpenAICodexCallbackBindFailure> {
  return openAICodexCallbackListenForTesting
    ? openAICodexCallbackListenForTesting(createCallbackServer, host, port)
    : listenOpenAICodexCallbackServerDefault(createCallbackServer, host, port)
}

function isOpenAICodexBindSuccess(
  result: OpenAICodexCallbackBindSuccess | OpenAICodexCallbackBindFailure,
): result is OpenAICodexCallbackBindSuccess {
  return 'server' in result
}

async function bindOpenAICodexPreferredCallback(
  createCallbackServer: (host: string) => Server,
  hosts: readonly string[],
  preferredPort: number,
): Promise<{
  binding: OpenAICodexCallbackBinding | null
  failures: OpenAICodexCallbackBindFailure[]
}> {
  openAICodexLog('preferred callback port bind starting', {
    port: preferredPort,
    hosts: [...hosts],
  })
  const results = await Promise.all(
    hosts.map((host) => listenOpenAICodexCallbackServer(createCallbackServer, host, preferredPort)),
  )
  const successes = results.filter(isOpenAICodexBindSuccess)
  const failures = results.filter((result): result is OpenAICodexCallbackBindFailure => !isOpenAICodexBindSuccess(result))

  if (successes.length > 0) {
    return {
      binding: createOpenAICodexCallbackBinding(successes, false, failures),
      failures,
    }
  }

  return { binding: null, failures }
}

async function bindOpenAICodexDynamicCallback(
  createCallbackServer: (host: string) => Server,
  hosts: readonly string[],
  attempts: number,
  existingFailures: readonly OpenAICodexCallbackBindFailure[],
): Promise<{
  binding: OpenAICodexCallbackBinding | null
  failures: OpenAICodexCallbackBindFailure[]
}> {
  const failures = [...existingFailures]
  const [firstHost, ...remainingHosts] = hosts
  if (!firstHost) {
    return {
      binding: null,
      failures: [
        ...failures,
        {
          host: 'none',
          port: 0,
          error: 'No loopback callback hosts were configured.',
        },
      ],
    }
  }

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    openAICodexLog('dynamic callback port bind starting', {
      attempt,
      attempts,
      hosts: [...hosts],
    })
    const firstResult = await listenOpenAICodexCallbackServer(createCallbackServer, firstHost, 0)
    if (!isOpenAICodexBindSuccess(firstResult)) {
      failures.push(firstResult)
      continue
    }

    const successes: OpenAICodexCallbackBindSuccess[] = [firstResult]
    const port = firstResult.port
    for (const host of remainingHosts) {
      const result = await listenOpenAICodexCallbackServer(createCallbackServer, host, port)
      if (isOpenAICodexBindSuccess(result)) {
        successes.push(result)
        continue
      }
      failures.push(result)
      await closeOpenAICodexServers(successes.map((success) => success.server))
      break
    }

    if (successes.length === hosts.length) {
      return {
        binding: createOpenAICodexCallbackBinding(successes, true, failures),
        failures,
      }
    }
  }

  return { binding: null, failures }
}

async function startOpenAICodexLocalServer(
  state: string,
  options: OpenAICodexLocalServerOptions = {},
): Promise<OpenAICodexLocalServer> {
  const preferredPort = options.preferredPort ?? INFERENCE_OPENAI_CODEX_PREFERRED_CALLBACK_PORT
  const dynamicPortAttempts = options.dynamicPortAttempts ?? INFERENCE_OPENAI_CODEX_DYNAMIC_PORT_ATTEMPTS
  const hosts = options.hosts?.length ? [...options.hosts] : [...INFERENCE_OPENAI_CODEX_CALLBACK_HOSTS]
  let settleWait: ((value: OpenAICodexCallbackResult | null) => void) | undefined
  const waitForCallbackPromise = new Promise<OpenAICodexCallbackResult | null>((resolve) => {
    let settled = false
    settleWait = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
  })

  const createCallbackServer = (host: string) => createServer((request, response) => {
    try {
      const url = new URL(request.url || '', 'http://localhost')
      const queryKeys = Array.from(new Set(url.searchParams.keys())).sort()
      openAICodexLog('callback request received', {
        host,
        method: request.method ?? 'UNKNOWN',
        pathname: url.pathname,
        queryKeys,
        remoteAddress: request.socket.remoteAddress ?? null,
      })
      if (url.pathname === '/auth/callback') {
        if (url.searchParams.get('state') !== state) {
          openAICodexWarn('callback rejected state mismatch', { host, pathname: url.pathname })
          sendOpenAICodexCallbackResponse(response, 400, openAICodexErrorHtml('State mismatch. Return to Radius and try connecting again.'))
          return
        }
        const code = url.searchParams.get('code')
        if (!code) {
          openAICodexWarn('callback rejected missing authorization code', { host, pathname: url.pathname })
          sendOpenAICodexCallbackResponse(response, 400, openAICodexErrorHtml('Missing authorization code. Return to Radius and try connecting again.'))
          return
        }
        openAICodexLog('authorization-code callback accepted', {
          host,
          codeLength: code.length,
        })
        sendOpenAICodexCallbackResponse(response, 200, getOAuthSuccessHtml())
        settleWait?.({ type: 'code', code })
        return
      }

      if (url.pathname === '/success') {
        const idToken = url.searchParams.get('id_token')
        if (!idToken) {
          openAICodexWarn('success callback rejected missing id token', { host, pathname: url.pathname })
          sendOpenAICodexCallbackResponse(response, 400, openAICodexErrorHtml('Missing Codex token. Return to Radius and try connecting again.'))
          return
        }
        openAICodexLog('id-token success callback accepted', {
          host,
          tokenLength: idToken.length,
        })
        sendOpenAICodexCallbackResponse(response, 200, getOAuthSuccessHtml())
        settleWait?.({ type: 'id_token', idToken })
        return
      }

      openAICodexWarn('callback route not found', { host, pathname: url.pathname })
      sendOpenAICodexCallbackResponse(response, 404, openAICodexErrorHtml('Callback route not found. Return to Radius and try connecting again.'))
    } catch (error) {
      openAICodexWarn('callback request failed', { host, error: openAICodexErrorMessage(error) })
      sendOpenAICodexCallbackResponse(response, 500, openAICodexErrorHtml('Internal error while processing the Codex callback.'))
    }
  })

  const preferred = await bindOpenAICodexPreferredCallback(createCallbackServer, hosts, preferredPort)
  let binding = preferred.binding
  let bindFailures = preferred.failures

  if (!binding) {
    openAICodexWarn('preferred callback port unavailable; trying dynamic callback port', {
      preferredPort,
      hosts,
      fallbackToEphemeral: true,
      bindFailures: formatOpenAICodexBindFailures(bindFailures),
    })
    const dynamic = await bindOpenAICodexDynamicCallback(
      createCallbackServer,
      hosts,
      dynamicPortAttempts,
      bindFailures,
    )
    binding = dynamic.binding
    bindFailures = dynamic.failures
  }

  if (!binding) {
    openAICodexWarn('callback server failed to bind on every localhost host', {
      preferredPort,
      hosts,
      bindFailures: formatOpenAICodexBindFailures(bindFailures),
    })
    settleWait?.(null)
    throw new Error(
      `Radius could not start the ${INFERENCE_OPENAI_CODEX_PROVIDER_NAME} OAuth callback server on a dual-loopback localhost port. Try again after closing the app using the callback port, or check Radius logs for the bind failure.`,
    )
  }

  openAICodexLog('callback server binding selected', {
    port: binding.port,
    redirectUri: binding.redirectUri,
    boundHosts: binding.boundHosts,
    fallbackToEphemeral: binding.usedFallbackPort,
    bindFailures: formatOpenAICodexBindFailures(binding.bindFailures),
  })

  return {
    port: binding.port,
    redirectUri: binding.redirectUri,
    boundHosts: binding.boundHosts,
    usedFallbackPort: binding.usedFallbackPort,
    bindFailures: binding.bindFailures,
    close: () => {
      for (const server of binding.servers) {
        server.close()
      }
      openAICodexLog('callback server closed', {
        hosts: binding.boundHosts,
        port: binding.port,
      })
    },
    cancelWait: () => {
      openAICodexLog('callback wait cancelled')
      settleWait?.(null)
    },
    waitForCallback: () => waitForCallbackPromise,
  }
}

function createAnthropicRedirectUri(port: number): string {
  return `http://localhost:${port}/callback`
}

async function createAnthropicAuthorizationFlow(
  state: string,
  redirectUri: string,
  scope: string = INFERENCE_ANTHROPIC_SCOPE,
): Promise<{
  state: string
  verifier: string
  url: string
}> {
  const verifier = state
  const challenge = base64UrlEncode(createHash('sha256').update(verifier).digest())
  const url = new URL(INFERENCE_ANTHROPIC_AUTHORIZE_URL)

  url.searchParams.set('code', 'true')
  url.searchParams.set('client_id', INFERENCE_ANTHROPIC_CLIENT_ID)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('scope', scope)
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', state)

  return { state, verifier, url: url.toString() }
}

function createAnthropicState(): string {
  return base64UrlEncode(randomBytes(32))
}

export function parseAnthropicAuthorizationInput(
  input: string,
  expectedState?: string,
): AnthropicCallbackResult | null {
  const value = input.trim()
  if (!value) return null

  let url: URL | null = null
  try {
    url = new URL(value)
  } catch {
    // Plain code or query-string fallback.
  }

  const searchParams = url?.searchParams ?? (value.includes('=') ? new URLSearchParams(value) : null)
  if (searchParams) {
    const code = searchParams.get('code') ?? undefined
    const state = searchParams.get('state') ?? undefined
    if (state && expectedState && state !== expectedState) {
      throw new Error('State mismatch')
    }
    return code ? { code, state: state ?? expectedState ?? '' } : null
  }

  if (value.includes('#')) {
    const [code, state] = value.split('#', 2)
    if (state && expectedState && state !== expectedState) {
      throw new Error('State mismatch')
    }
    return code ? { code, state: state ?? expectedState ?? '' } : null
  }

  return { code: value, state: expectedState ?? '' }
}

async function startAnthropicLocalServer(
  state: string,
  options: OpenAICodexLocalServerOptions = {},
): Promise<AnthropicLocalServer> {
  const preferredPort = options.preferredPort ?? INFERENCE_ANTHROPIC_PREFERRED_CALLBACK_PORT
  const dynamicPortAttempts = options.dynamicPortAttempts ?? INFERENCE_ANTHROPIC_DYNAMIC_PORT_ATTEMPTS
  const hosts = options.hosts?.length ? [...options.hosts] : [...INFERENCE_ANTHROPIC_CALLBACK_HOSTS]
  let settleWait: ((value: AnthropicCallbackResult | null) => void) | undefined
  const waitForCallbackPromise = new Promise<AnthropicCallbackResult | null>((resolve) => {
    let settled = false
    settleWait = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
  })

  const createCallbackServer = (host: string) => createServer((request, response) => {
    try {
      const url = new URL(request.url || '', 'http://localhost')
      const queryKeys = Array.from(new Set(url.searchParams.keys())).sort()
      anthropicLog('callback request received', {
        host,
        method: request.method ?? 'UNKNOWN',
        pathname: url.pathname,
        queryKeys,
        remoteAddress: request.socket.remoteAddress ?? null,
      })
      if (url.pathname !== '/callback') {
        anthropicWarn('callback route not found', { host, pathname: url.pathname })
        sendOpenAICodexCallbackResponse(response, 404, anthropicErrorHtml('Callback route not found. Return to Radius and try connecting again.'))
        return
      }

      const error = url.searchParams.get('error')
      if (error) {
        anthropicWarn('callback rejected provider error', { host, error })
        sendOpenAICodexCallbackResponse(response, 400, anthropicErrorHtml('Claude Code authentication did not complete. Return to Radius and try connecting again.'))
        return
      }

      const code = url.searchParams.get('code')
      const callbackState = url.searchParams.get('state')
      if (!code || !callbackState) {
        anthropicWarn('callback rejected missing code or state', { host, pathname: url.pathname })
        sendOpenAICodexCallbackResponse(response, 400, anthropicErrorHtml('Missing Claude Code authorization code. Return to Radius and try connecting again.'))
        return
      }
      if (callbackState !== state) {
        anthropicWarn('callback rejected state mismatch', { host, pathname: url.pathname })
        sendOpenAICodexCallbackResponse(response, 400, anthropicErrorHtml('State mismatch. Return to Radius and try connecting again.'))
        return
      }

      anthropicLog('authorization-code callback accepted', {
        host,
        codeLength: code.length,
      })
      sendOpenAICodexCallbackResponse(response, 200, getOAuthSuccessHtml())
      settleWait?.({ code, state: callbackState })
    } catch (error) {
      anthropicWarn('callback request failed', { host, error: openAICodexErrorMessage(error) })
      sendOpenAICodexCallbackResponse(response, 500, anthropicErrorHtml('Internal error while processing the Claude Code callback.'))
    }
  })

  const preferred = await bindOpenAICodexPreferredCallback(createCallbackServer, hosts, preferredPort)
  let binding = preferred.binding
  let bindFailures = preferred.failures

  if (!binding) {
    anthropicWarn('preferred callback port unavailable; trying dynamic callback port', {
      preferredPort,
      hosts,
      fallbackToEphemeral: true,
      bindFailures: formatOpenAICodexBindFailures(bindFailures),
    })
    const dynamic = await bindOpenAICodexDynamicCallback(
      createCallbackServer,
      hosts,
      dynamicPortAttempts,
      bindFailures,
    )
    binding = dynamic.binding
    bindFailures = dynamic.failures
  }

  if (!binding) {
    anthropicWarn('callback server failed to bind on every localhost host', {
      preferredPort,
      hosts,
      bindFailures: formatOpenAICodexBindFailures(bindFailures),
    })
    settleWait?.(null)
    throw new Error(
      `Radius could not start the ${INFERENCE_ANTHROPIC_PROVIDER_NAME} OAuth callback server on a dual-loopback localhost port. Try again after closing the app using the callback port, or check Radius logs for the bind failure.`,
    )
  }

  const redirectUri = createAnthropicRedirectUri(binding.port)
  anthropicLog('callback server binding selected', {
    port: binding.port,
    redirectUri,
    boundHosts: binding.boundHosts,
    fallbackToEphemeral: binding.usedFallbackPort,
    bindFailures: formatOpenAICodexBindFailures(binding.bindFailures),
  })

  return {
    port: binding.port,
    redirectUri,
    boundHosts: binding.boundHosts,
    usedFallbackPort: binding.usedFallbackPort,
    bindFailures: binding.bindFailures,
    close: () => {
      for (const server of binding.servers) {
        server.close()
      }
      anthropicLog('callback server closed', {
        hosts: binding.boundHosts,
        port: binding.port,
      })
    },
    cancelWait: () => {
      anthropicLog('callback wait cancelled')
      settleWait?.(null)
    },
    waitForCallback: () => waitForCallbackPromise,
  }
}

async function exchangeOpenAICodexAuthorizationCode(
  code: string,
  verifier: string,
  redirectUri: string,
  options: { usedFallbackPort?: boolean } = {},
): Promise<OAuthCredentials> {
  openAICodexLog('token exchange starting')
  const response = await fetch(INFERENCE_OPENAI_CODEX_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: INFERENCE_OPENAI_CODEX_CLIENT_ID,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    }),
  })
  openAICodexLog('token exchange response received', {
    ok: response.ok,
    status: response.status,
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    openAICodexWarn('token exchange failed', {
      status: response.status,
    })
    if (options.usedFallbackPort && /redirect[_\s-]?uri|redirect/i.test(text)) {
      throw new Error(
        `OpenAI Codex rejected the dynamic localhost redirect URI (${response.status}). Radius used a dynamic callback port because localhost:${INFERENCE_OPENAI_CODEX_PREFERRED_CALLBACK_PORT} was unavailable on both loopback hosts. The OAuth client must allow the dynamic localhost redirect URI, or the preferred port must be freed manually.`,
      )
    }
    throw new Error(`OpenAI Codex token exchange failed (${response.status}): ${response.statusText || 'Unexpected response'}`)
  }

  const json = await response.json() as {
    access_token?: unknown
    refresh_token?: unknown
    expires_in?: unknown
  }
  if (
    typeof json.access_token !== 'string' ||
    typeof json.refresh_token !== 'string' ||
    typeof json.expires_in !== 'number'
  ) {
    throw new Error('OpenAI Codex token exchange response was missing required fields.')
  }

  const accountId = getOpenAICodexAccountId(json.access_token)
  if (!accountId) {
    throw new Error('Failed to extract accountId from OpenAI Codex token.')
  }

  return {
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + json.expires_in * 1000,
    accountId,
  }
}

interface AnthropicTokenResponse {
  access_token?: unknown
  refresh_token?: unknown
  expires_in?: unknown
}

async function requestAnthropicToken(
  code: string,
  state: string,
  verifier: string,
  redirectUri: string,
  expiresInSeconds?: number,
): Promise<AnthropicTokenResponse> {
  anthropicLog('token exchange starting')
  const response = await fetch(INFERENCE_ANTHROPIC_TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      client_id: INFERENCE_ANTHROPIC_CLIENT_ID,
      code,
      state,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      ...(expiresInSeconds !== undefined ? { expires_in: expiresInSeconds } : {}),
    }),
  })
  const responseBody = await response.text()
  anthropicLog('token exchange response received', {
    ok: response.ok,
    status: response.status,
  })
  if (!response.ok) {
    anthropicWarn('token exchange failed', { status: response.status })
    throw new Error(`Claude Code token exchange failed (${response.status}): ${response.statusText || 'Unexpected response'}`)
  }

  try {
    return JSON.parse(responseBody) as AnthropicTokenResponse
  } catch {
    throw new Error('Claude Code token exchange response was not valid JSON.')
  }
}

async function exchangeAnthropicAuthorizationCode(
  code: string,
  state: string,
  verifier: string,
  redirectUri: string,
): Promise<OAuthCredentials> {
  const json = await requestAnthropicToken(code, state, verifier, redirectUri)
  if (
    typeof json.access_token !== 'string' ||
    typeof json.refresh_token !== 'string' ||
    typeof json.expires_in !== 'number'
  ) {
    throw new Error('Claude Code token exchange response was missing required fields.')
  }

  return {
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + json.expires_in * 1000 - 5 * 60 * 1000,
  }
}

async function refreshOpenAICodexCredentials(refreshToken: string): Promise<OAuthCredentials> {
  openAICodexLog('token refresh starting')
  const response = await fetch(INFERENCE_OPENAI_CODEX_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: INFERENCE_OPENAI_CODEX_CLIENT_ID,
      refresh_token: refreshToken,
    }),
  })
  openAICodexLog('token refresh response received', {
    ok: response.ok,
    status: response.status,
  })
  if (!response.ok) {
    openAICodexWarn('token refresh failed', {
      status: response.status,
    })
    throw new Error(`OpenAI Codex token refresh failed (${response.status}): ${response.statusText || 'Unexpected response'}`)
  }

  const json = await response.json() as {
    access_token?: unknown
    refresh_token?: unknown
    expires_in?: unknown
  }
  if (
    typeof json.access_token !== 'string' ||
    typeof json.refresh_token !== 'string' ||
    typeof json.expires_in !== 'number'
  ) {
    throw new Error('OpenAI Codex token refresh response was missing required fields.')
  }

  const accountId = getOpenAICodexAccountId(json.access_token)
  if (!accountId) {
    throw new Error('Failed to extract accountId from refreshed OpenAI Codex token.')
  }

  return {
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + json.expires_in * 1000,
    accountId,
  }
}

async function refreshAnthropicCredentials(refreshToken: string): Promise<OAuthCredentials> {
  anthropicLog('token refresh starting')
  const response = await fetch(INFERENCE_ANTHROPIC_TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      client_id: INFERENCE_ANTHROPIC_CLIENT_ID,
      refresh_token: refreshToken,
    }),
  })
  const responseBody = await response.text()
  anthropicLog('token refresh response received', {
    ok: response.ok,
    status: response.status,
  })
  if (!response.ok) {
    anthropicWarn('token refresh failed', { status: response.status })
    throw new Error(`Claude Code token refresh failed (${response.status}): ${response.statusText || 'Unexpected response'}`)
  }

  let json: {
    access_token?: unknown
    refresh_token?: unknown
    expires_in?: unknown
  }
  try {
    json = JSON.parse(responseBody) as {
      access_token?: unknown
      refresh_token?: unknown
      expires_in?: unknown
    }
  } catch {
    throw new Error('Claude Code token refresh response was not valid JSON.')
  }

  if (
    typeof json.access_token !== 'string' ||
    typeof json.refresh_token !== 'string' ||
    typeof json.expires_in !== 'number'
  ) {
    throw new Error('Claude Code token refresh response was missing required fields.')
  }

  return {
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + json.expires_in * 1000 - 5 * 60 * 1000,
  }
}

export async function readAuthFile(authPath = getAuthPath()): Promise<AuthData> {
  migrateLegacyAgentConfigForPath(authPath)

  let raw: string
  try {
    raw = await readFile(authPath, 'utf8')
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return {}
    throw error
  }

  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as AuthData
  } catch (error) {
    throw new Error(`Could not parse provider auth file at ${authPath}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function writeAuthFile(auth: AuthData, authPath = getAuthPath()): Promise<void> {
  await mkdir(path.dirname(authPath), { recursive: true, mode: 0o700 })
  await writeUtf8File(authPath, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 })
  try {
    await chmod(authPath, 0o600)
  } catch {
    // Permissions are best-effort on non-POSIX filesystems.
  }
}

function prioritizeRecordEntry<T>(record: Record<string, T>, key: string, value: T): Record<string, T> {
  const prioritized: Record<string, T> = { [key]: value }
  for (const [entryKey, entryValue] of Object.entries(record)) {
    if (entryKey === key) continue
    prioritized[entryKey] = entryValue
  }
  return prioritized
}

export async function ensureProviderAuthConfig(
  providerId: InferenceProviderId,
  authPath = getAuthPath(),
): Promise<string> {
  const auth = await readAuthFile(authPath)
  if (auth[providerId]) {
    return authPath
  }

  await writeAuthFile(
    prioritizeRecordEntry<AuthCredential>(auth, providerId, {
      type: 'api_key',
      key: '',
    }),
    authPath,
  )
  return authPath
}

export async function saveProviderApiKey(
  providerId: InferenceProviderId,
  apiKey: string,
  authPath = getAuthPath(),
): Promise<string> {
  const trimmedApiKey = apiKey.trim()
  if (!trimmedApiKey) {
    throw new Error('Paste an API key to continue.')
  }

  const provider = getInferenceProviderDefinition(providerId)
  const acceptsPastedApiKey = provider.authKind === 'api-key' || providerId === INFERENCE_ANTHROPIC_PROVIDER_ID
  if (!acceptsPastedApiKey) {
    throw new Error(`${provider.shortLabel} does not accept a pasted API key.`)
  }

  const auth = await readAuthFile(authPath)
  await writeAuthFile(
    prioritizeRecordEntry<AuthCredential>(auth, providerId, {
      type: 'api_key',
      key: trimmedApiKey,
    }),
    authPath,
  )
  return authPath
}

export async function ensureAuthFile(authPath = getAuthPath()): Promise<string> {
  migrateLegacyAgentConfigForPath(authPath)

  try {
    await readFile(authPath, 'utf8')
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') throw error
    await writeAuthFile({}, authPath)
  }
  return authPath
}

export async function ensureModelsConfigFile(modelsPath = getModelsPath()): Promise<string> {
  migrateLegacyAgentConfigForPath(modelsPath)

  try {
    await readFile(modelsPath, 'utf8')
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') throw error
    await mkdir(path.dirname(modelsPath), { recursive: true, mode: 0o700 })
    await writeUtf8File(modelsPath, `${JSON.stringify({ providers: {} }, null, 2)}\n`, { mode: 0o600 })
    try {
      await chmod(modelsPath, 0o600)
    } catch {
      // Permissions are best-effort on non-POSIX filesystems.
    }
  }
  return modelsPath
}

function stripJsonComments(input: string): string {
  // String-aware so `//` or `/*` inside a JSON string value (e.g. a header
  // value or deployment name containing "a//b") is never mistaken for a
  // comment, which a regex pass would corrupt.
  let out = ''
  let inString = false
  let inLineComment = false
  let inBlockComment = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    const next = input[i + 1]
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false
        out += ch
      }
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i++
      }
      continue
    }
    if (inString) {
      out += ch
      if (ch === '\\' && i + 1 < input.length) {
        out += next
        i++
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      inLineComment = true
      i++
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }
    out += ch
  }
  return out
}

function addModelsConfigComments(json: string, config: ModelsConfig): string {
  if (!config.providers?.[INFERENCE_AZURE_OPENAI_PROVIDER_ID]) return json

  const lines = json.split('\n')
  const commented: string[] = []
  let inAzureProvider = false

  for (const line of lines) {
    const trimmed = line.trim()

    if (trimmed === `"${INFERENCE_AZURE_OPENAI_PROVIDER_ID}": {`) {
      commented.push(
        '    // Azure OpenAI Responses: replace these placeholders with your Azure resource endpoint and deployment names.',
        '    // The API key can stay as "AZURE_OPENAI_API_KEY" when that environment variable is set.',
      )
      inAzureProvider = true
    } else if (inAzureProvider) {
      if (trimmed.startsWith('"apiKey":')) {
        commented.push(
          '      // API key source. Use "AZURE_OPENAI_API_KEY" for an environment variable, or a literal key for local testing.',
        )
      } else if (trimmed.startsWith('"headers":')) {
        commented.push('      // Optional static request headers for gateways or enterprise routing.')
      } else if (trimmed.startsWith('"baseUrl":')) {
        commented.push(
          '      // Azure resource endpoint. Keep /openai/v1 here; deployment names are mapped below.',
          '      // If you paste a /openai/deployments/<name>/responses URL, Radius normalizes it and fills the map.',
        )
      } else if (trimmed.startsWith('"deploymentName":')) {
        commented.push('      // Default Azure deployment name used for the primary provider model.')
      } else if (trimmed.startsWith('"deploymentMap":')) {
        commented.push('      // Map Pi/OpenAI model IDs to Azure deployment names.')
      }
    }

    commented.push(line)

    if (inAzureProvider && /^ {4}},?$/.test(line)) {
      inAzureProvider = false
    }
  }

  return commented.join('\n')
}

function formatModelsConfig(config: ModelsConfig): string {
  return `${addModelsConfigComments(JSON.stringify(config, null, 2), config)}\n`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readModelsConfig(modelsPath = getModelsPath()): Promise<ModelsConfig> {
  migrateLegacyAgentConfigForPath(modelsPath)

  let raw: string
  try {
    raw = await readFile(modelsPath, 'utf8')
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') throw error
    return { providers: {} }
  }

  const parsed = JSON.parse(stripJsonComments(raw)) as ModelsConfig
  return typeof parsed === 'object' && parsed !== null ? parsed : { providers: {} }
}

function readModelsConfigSync(modelsPath = getModelsPath()): ModelsConfig {
  migrateLegacyAgentConfigForPath(modelsPath)

  let raw: string
  try {
    raw = readFileSync(modelsPath, 'utf8')
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') throw error
    return { providers: {} }
  }

  const parsed = JSON.parse(stripJsonComments(raw)) as ModelsConfig
  return typeof parsed === 'object' && parsed !== null ? parsed : { providers: {} }
}

async function writeModelsConfig(config: ModelsConfig, modelsPath = getModelsPath()): Promise<void> {
  await mkdir(path.dirname(modelsPath), { recursive: true, mode: 0o700 })
  await writeUtf8File(modelsPath, formatModelsConfig(config), { mode: 0o600 })
  try {
    await chmod(modelsPath, 0o600)
  } catch {
    // Permissions are best-effort on non-POSIX filesystems.
  }
}

function isAzureOpenAIDeploymentPlaceholder(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.length === 0 ||
    trimmed === INFERENCE_AZURE_OPENAI_DEPLOYMENT_PLACEHOLDER ||
    /^YOUR[_-]/i.test(trimmed)
}

function parseAzureOpenAIBaseUrl(value: string): { baseUrl: string; deploymentName?: string } {
  const trimmed = value.trim().replace(/\/+$/, '')
  if (!trimmed) return { baseUrl: value }

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return { baseUrl: value }
  }

  const pathParts = url.pathname.split('/').filter(Boolean)
  const openAiIndex = pathParts.findIndex((part) => part.toLowerCase() === 'openai')
  const deploymentsIndex = pathParts.findIndex((part, index) => (
    index > 0 &&
    part.toLowerCase() === 'deployments' &&
    pathParts[index - 1]?.toLowerCase() === 'openai'
  ))
  const rawDeploymentName = deploymentsIndex >= 0 ? pathParts[deploymentsIndex + 1] : undefined
  let deploymentName: string | undefined
  if (rawDeploymentName) {
    try {
      deploymentName = decodeURIComponent(rawDeploymentName)
    } catch {
      deploymentName = rawDeploymentName
    }
  }

  const isAzureHost =
    url.hostname.endsWith('.openai.azure.com') ||
    url.hostname.endsWith('.cognitiveservices.azure.com')
  const normalizedPath = url.pathname.replace(/\/+$/, '')

  if (deploymentName && (isAzureHost || openAiIndex >= 0)) {
    url.pathname = '/openai/v1'
    url.search = ''
    url.hash = ''
    return {
      baseUrl: url.toString().replace(/\/+$/, ''),
      deploymentName,
    }
  }

  if (isAzureHost && (normalizedPath === '' || normalizedPath === '/' || normalizedPath === '/openai')) {
    url.pathname = '/openai/v1'
    url.search = ''
    url.hash = ''
    return { baseUrl: url.toString().replace(/\/+$/, '') }
  }

  return { baseUrl: trimmed }
}

function azureDeploymentModelConfig(
  deploymentName: string,
  logicalModelId?: string,
): Record<string, unknown> {
  const catalog = logicalModelId
    ? getCatalogModel(INFERENCE_AZURE_OPENAI_PROVIDER_ID, logicalModelId)
    : undefined
  return {
    id: deploymentName,
    name: deploymentName,
    ...(catalog?.contextWindow ? { contextWindow: catalog.contextWindow } : {}),
    ...(catalog?.maxTokens ? { maxTokens: catalog.maxTokens } : {}),
  }
}

function modelConfigDeploymentName(model: unknown): string | null {
  if (!isRecord(model)) return null
  const rawId = typeof model.id === 'string' ? model.id.trim() : ''
  if (!rawId || isAzureOpenAIDeploymentPlaceholder(rawId)) return null
  return rawId
}

function azureDeploymentMapEntries(providerConfig: ModelsProviderConfig): Array<{
  modelId: string
  deploymentName: string
}> {
  if (!isRecord(providerConfig.deploymentMap)) return []

  const entries: Array<{ modelId: string; deploymentName: string }> = []
  for (const [rawModelId, rawDeploymentName] of Object.entries(providerConfig.deploymentMap)) {
    if (typeof rawDeploymentName !== 'string') continue
    const modelId = rawModelId.trim()
    const deploymentName = rawDeploymentName.trim()
    if (!modelId || isAzureOpenAIDeploymentPlaceholder(modelId)) continue
    if (!deploymentName || isAzureOpenAIDeploymentPlaceholder(deploymentName)) continue
    entries.push({ modelId, deploymentName })
  }
  return entries
}

function defaultProviderModelsConfig(providerId: InferenceProviderId): ModelsProviderConfig {
  const provider = getInferenceProviderDefinition(providerId)
  const envVar = provider.envVars?.find((name) => name.endsWith('_API_KEY')) ?? provider.envVars?.[0]
  const config: ModelsProviderConfig = {
    apiKey: envVar ?? 'API_KEY',
    headers: {},
  }
  if (providerId === INFERENCE_AZURE_OPENAI_PROVIDER_ID) {
    config.baseUrl = INFERENCE_AZURE_OPENAI_BASE_URL_PLACEHOLDER
    config.deploymentName = INFERENCE_AZURE_OPENAI_DEPLOYMENT_PLACEHOLDER
    config.deploymentMap = {
      [INFERENCE_AZURE_OPENAI_DEFAULT_MODEL_ID]: INFERENCE_AZURE_OPENAI_DEPLOYMENT_PLACEHOLDER,
    }
  }
  return config
}

function ensureAzureDeploymentMapConfig(
  providerConfig: ModelsProviderConfig,
  deploymentName: string,
): { config: ModelsProviderConfig; changed: boolean } {
  const trimmed = deploymentName.trim()
  if (!trimmed || isAzureOpenAIDeploymentPlaceholder(trimmed)) {
    return { config: providerConfig, changed: false }
  }

  const rawDeploymentMap = isRecord(providerConfig.deploymentMap) ? providerConfig.deploymentMap : {}
  if (rawDeploymentMap[INFERENCE_AZURE_OPENAI_DEFAULT_MODEL_ID] === trimmed) {
    return { config: providerConfig, changed: false }
  }

  return {
    config: {
      ...providerConfig,
      deploymentName: trimmed,
      deploymentMap: {
        ...rawDeploymentMap,
        [INFERENCE_AZURE_OPENAI_DEFAULT_MODEL_ID]: trimmed,
      },
    },
    changed: true,
  }
}

function ensureProviderModelsConfigFields(
  providerId: InferenceProviderId,
  providerConfig: ModelsProviderConfig,
): { config: ModelsProviderConfig; changed: boolean } {
  if (providerId !== INFERENCE_AZURE_OPENAI_PROVIDER_ID) {
    return { config: providerConfig, changed: false }
  }

  let changed = false
  let nextConfig = { ...providerConfig }
  let deploymentNameFromBaseUrl: string | undefined

  if (typeof providerConfig.baseUrl === 'string') {
    const parsed = parseAzureOpenAIBaseUrl(providerConfig.baseUrl)
    deploymentNameFromBaseUrl = parsed.deploymentName
    if (parsed.baseUrl !== providerConfig.baseUrl) {
      nextConfig = {
        ...nextConfig,
        baseUrl: parsed.baseUrl,
      }
      changed = true
    }
  } else {
    nextConfig = {
      ...nextConfig,
      baseUrl: INFERENCE_AZURE_OPENAI_BASE_URL_PLACEHOLDER,
    }
    changed = true
  }

  if (!Array.isArray(nextConfig.models) || nextConfig.models.length === 0) {
    if (nextConfig.models !== undefined) {
      nextConfig = {
        ...nextConfig,
        models: undefined,
      }
      changed = true
    }
  } else {
    // Map each deployment back to the logical model it serves so model entries
    // can carry the context window / max output the catalog provides.
    const deploymentToModelId = new Map<string, string>()
    for (const { modelId, deploymentName } of azureDeploymentMapEntries(nextConfig)) {
      deploymentToModelId.set(deploymentName, modelId)
    }

    const normalizedModels: Record<string, unknown>[] = []
    let modelsChanged = false
    for (const model of nextConfig.models) {
      const deploymentName = modelConfigDeploymentName(model)
      if (!deploymentName) {
        modelsChanged = true
        continue
      }
      const logicalModelId = deploymentToModelId.get(deploymentName)
      if (isRecord(model)) {
        const catalog = logicalModelId
          ? getCatalogModel(INFERENCE_AZURE_OPENAI_PROVIDER_ID, logicalModelId)
          : undefined
        const additions: Record<string, unknown> = {}
        if (model.contextWindow === undefined && catalog?.contextWindow) {
          additions.contextWindow = catalog.contextWindow
        }
        if (model.maxTokens === undefined && catalog?.maxTokens) {
          additions.maxTokens = catalog.maxTokens
        }
        if (Object.keys(additions).length > 0) {
          normalizedModels.push({ ...model, ...additions })
          modelsChanged = true
        } else {
          normalizedModels.push(model)
        }
      } else {
        normalizedModels.push(azureDeploymentModelConfig(deploymentName, logicalModelId))
        modelsChanged = true
      }
    }

    if (modelsChanged) {
      nextConfig = normalizedModels.length > 0
        ? { ...nextConfig, models: normalizedModels }
        : { ...nextConfig, models: undefined }
      changed = true
    }
  }

  if (typeof nextConfig.deploymentName !== 'string') {
    nextConfig = {
      ...nextConfig,
      deploymentName: INFERENCE_AZURE_OPENAI_DEPLOYMENT_PLACEHOLDER,
    }
    changed = true
  }

  if (!isRecord(nextConfig.deploymentMap)) {
    nextConfig = {
      ...nextConfig,
      deploymentMap: {
        [INFERENCE_AZURE_OPENAI_DEFAULT_MODEL_ID]: INFERENCE_AZURE_OPENAI_DEPLOYMENT_PLACEHOLDER,
      },
    }
    changed = true
  }

  const deploymentNames = [
    deploymentNameFromBaseUrl,
    typeof nextConfig.deploymentName === 'string' ? nextConfig.deploymentName : undefined,
  ].filter((value): value is string => Boolean(value))

  for (const deploymentName of deploymentNames) {
    const ensured = ensureAzureDeploymentMapConfig(nextConfig, deploymentName)
    nextConfig = ensured.config
    changed = changed || ensured.changed
  }

  return { config: nextConfig, changed }
}

export function getAzureOpenAIDeploymentNameMap(modelsPath = getModelsPath()): string | undefined {
  let config: ModelsConfig
  try {
    config = readModelsConfigSync(modelsPath)
  } catch {
    return undefined
  }

  const providerConfig = config.providers?.[INFERENCE_AZURE_OPENAI_PROVIDER_ID]
  if (!providerConfig) return undefined

  const entries: Array<{ modelId: string; deploymentName: string }> = []
  entries.push(...azureDeploymentMapEntries(providerConfig))

  if (typeof providerConfig.deploymentName === 'string') {
    const deploymentName = providerConfig.deploymentName.trim()
    if (deploymentName && !isAzureOpenAIDeploymentPlaceholder(deploymentName)) {
      entries.push({ modelId: INFERENCE_AZURE_OPENAI_DEFAULT_MODEL_ID, deploymentName })
    }
  }

  if (typeof providerConfig.baseUrl === 'string') {
    const parsed = parseAzureOpenAIBaseUrl(providerConfig.baseUrl)
    if (parsed.deploymentName && !isAzureOpenAIDeploymentPlaceholder(parsed.deploymentName)) {
      entries.push({
        modelId: INFERENCE_AZURE_OPENAI_DEFAULT_MODEL_ID,
        deploymentName: parsed.deploymentName,
      })
    }
  }

  const seen = new Set<string>()
  const serializedEntries: string[] = []
  for (const { modelId, deploymentName } of entries) {
    const key = `${modelId}=${deploymentName}`
    if (seen.has(key)) continue
    seen.add(key)
    serializedEntries.push(key)
  }
  return serializedEntries.length > 0 ? serializedEntries.join(',') : undefined
}

export async function ensureProviderModelsConfig(
  providerId: InferenceProviderId,
  modelsPath = getModelsPath(),
): Promise<string> {
  const config = await readModelsConfig(modelsPath)
  const providers = config.providers && typeof config.providers === 'object'
    ? config.providers
    : {}
  const providerConfig = providers[providerId]
  if (providerConfig) {
    const ensured = ensureProviderModelsConfigFields(providerId, providerConfig)
    if (!ensured.changed) {
      return modelsPath
    }
    await writeModelsConfig({
      ...config,
      providers: {
        ...providers,
        [providerId]: ensured.config,
      },
    }, modelsPath)
    return modelsPath
  }

  await writeModelsConfig({
    ...config,
    providers: prioritizeRecordEntry(providers, providerId, defaultProviderModelsConfig(providerId)),
  }, modelsPath)
  return modelsPath
}

export function isOAuthCredential(value: AuthCredential | undefined): value is OAuthCredential {
  return value?.type === 'oauth' &&
    typeof value.access === 'string' &&
    value.access.length > 0 &&
    typeof value.refresh === 'string' &&
    value.refresh.length > 0
}

export function isConfiguredCredential(value: AuthCredential | undefined): value is AuthCredential {
  if (isOAuthCredential(value)) return true
  return value?.type === 'api_key' &&
    typeof value.key === 'string' &&
    value.key.trim().length > 0
}

export async function hasOpenAICodexAuth(authPath = getAuthPath()): Promise<boolean> {
  return hasProviderAuth(INFERENCE_OPENAI_CODEX_PROVIDER_ID, authPath)
}

export async function hasOAuthProviderAuth(
  providerId: InferenceProviderId,
  authPath = getAuthPath(),
): Promise<boolean> {
  const auth = await readAuthFile(authPath)
  return isOAuthCredential(auth[providerId])
}

export async function hasProviderAuth(
  providerId: InferenceProviderId,
  authPath = getAuthPath(),
): Promise<boolean> {
  return (await getProviderAuthStatus(providerId, authPath)).connected
}

function hasProcessEnvValue(name: string): boolean {
  const value = process.env[name]
  return typeof value === 'string' && value.trim().length > 0
}

async function launchctlGetenv(name: string): Promise<string> {
  const { execFile } = await import('node:child_process')
  return new Promise((resolve) => {
    execFile('launchctl', ['getenv', name], { encoding: 'utf8' }, (_error, stdout) => {
      resolve(stdout.trim())
    })
  })
}

async function hasRuntimeEnvValue(name: string): Promise<boolean> {
  if (hasProcessEnvValue(name)) return true
  return (await launchctlGetenv(name)).length > 0
}

async function hasAnyRuntimeEnvValue(names: readonly string[] | undefined): Promise<boolean> {
  if (!names?.length) return false
  for (const name of names) {
    if (await hasRuntimeEnvValue(name)) return true
  }
  return false
}

async function hasAllRuntimeEnvValues(names: readonly string[] | undefined): Promise<boolean> {
  if (!names?.length) return true
  for (const name of names) {
    if (!await hasRuntimeEnvValue(name)) return false
  }
  return true
}

async function hasConfiguredProviderEnv(providerId: InferenceProviderId): Promise<boolean> {
  const provider = getInferenceProviderDefinition(providerId)
  if (!provider.envVars?.length && !provider.requiredAnyEnvVars?.length) return false

  const hasPrimaryCredential = provider.envVars?.length
    ? await hasAnyRuntimeEnvValue(provider.envVars)
    : true
  if (!hasPrimaryCredential) return false

  if (provider.requiredEnvVars?.length && !await hasAllRuntimeEnvValues(provider.requiredEnvVars)) {
    return false
  }

  if (provider.requiredAnyEnvVars?.length && !await hasAnyRuntimeEnvValue(provider.requiredAnyEnvVars)) {
    return false
  }

  if (providerId === 'amazon-bedrock') {
    const hasAccessKey = await hasRuntimeEnvValue('AWS_ACCESS_KEY_ID')
    const hasNonPairCredential = await hasAnyRuntimeEnvValue([
      'AWS_PROFILE',
      'AWS_BEARER_TOKEN_BEDROCK',
      'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
      'AWS_CONTAINER_CREDENTIALS_FULL_URI',
      'AWS_WEB_IDENTITY_TOKEN_FILE',
    ])
    return hasNonPairCredential || (hasAccessKey && await hasRuntimeEnvValue('AWS_SECRET_ACCESS_KEY'))
  }

  if (providerId === 'google-vertex' && await hasRuntimeEnvValue('GOOGLE_CLOUD_API_KEY')) {
    return hasAllRuntimeEnvValues(provider.requiredEnvVars)
  }

  return true
}

async function providerEnvCredentialType(providerId: InferenceProviderId): Promise<ProviderCredentialType> {
  if (providerId === 'anthropic' && await hasRuntimeEnvValue('ANTHROPIC_OAUTH_TOKEN')) {
    return 'oauth'
  }
  return 'api-key'
}

async function hasConfiguredProviderCredentialEnv(
  providerId: InferenceProviderId,
  credentialType: Exclude<ProviderCredentialType, 'ambient' | 'none'>,
): Promise<boolean> {
  if (providerId === 'anthropic') {
    return credentialType === 'oauth'
      ? hasRuntimeEnvValue('ANTHROPIC_OAUTH_TOKEN')
      : hasRuntimeEnvValue('ANTHROPIC_API_KEY')
  }

  if (credentialType !== 'api-key') return false
  if (!await hasConfiguredProviderEnv(providerId)) return false
  return (await providerEnvCredentialType(providerId)) === 'api-key'
}

async function hasGoogleVertexAmbientAuth(providerId: InferenceProviderId): Promise<boolean> {
  if (providerId !== 'google-vertex') return false

  const hasProject = await hasAnyRuntimeEnvValue(['GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT'])
  const hasLocation = await hasRuntimeEnvValue('GOOGLE_CLOUD_LOCATION')
  if (!hasProject || !hasLocation) return false

  const credentialsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim()
  if (credentialsPath) {
    try {
      await readFile(expandTildePath(credentialsPath))
      return true
    } catch {
      return false
    }
  }

  try {
    await readFile(path.join(homedir(), '.config', 'gcloud', 'application_default_credentials.json'))
    return true
  } catch {
    return false
  }
}

async function hasProviderModelsJsonConfig(
  providerId: InferenceProviderId,
  modelsPath = getModelsPath(),
): Promise<boolean> {
  try {
    const parsed = await readModelsConfig(modelsPath)
    const apiKey = parsed.providers?.[providerId]?.apiKey
    return typeof apiKey === 'string' && apiKey.trim().length > 0
  } catch {
    return false
  }
}

export async function getProviderAuthStatus(
  providerId: InferenceProviderId,
  authPath = getAuthPath(),
): Promise<ProviderAuthStatus> {
  const auth = await readAuthFile(authPath)
  const credential = auth[providerId]
  if (isConfiguredCredential(credential)) {
    return {
      connected: true,
      source: 'auth-file',
      credentialType: credential.type === 'oauth' ? 'oauth' : 'api-key',
    }
  }

  if (await hasProviderModelsJsonConfig(providerId, getModelsPath(path.dirname(authPath)))) {
    return { connected: true, source: 'models-json', credentialType: 'api-key' }
  }

  if (await hasConfiguredProviderEnv(providerId)) {
    return {
      connected: true,
      source: 'environment',
      credentialType: await providerEnvCredentialType(providerId),
    }
  }

  if (await hasGoogleVertexAmbientAuth(providerId)) {
    return { connected: true, source: 'ambient', credentialType: 'ambient' }
  }

  return { connected: false, source: 'none', credentialType: 'none' }
}

function isLikelyEnvVarReference(value: string): boolean {
  return /^[A-Z_][A-Z0-9_]*$/.test(value)
}

async function runtimeEnvValue(name: string): Promise<string | null> {
  const processValue = process.env[name]?.trim()
  if (processValue) return processValue
  const launchctlValue = (await launchctlGetenv(name)).trim()
  return launchctlValue || null
}

function providerApiKeyEnvVars(providerId: InferenceProviderId): readonly string[] {
  return getInferenceProviderDefinition(providerId).envVars ?? []
}

export async function readProviderModelsConfig(
  providerId: InferenceProviderId,
  modelsPath = getModelsPath(),
): Promise<ModelsProviderConfig | null> {
  const config = await readModelsConfig(modelsPath)
  const providerConfig = config.providers?.[providerId]
  return providerConfig && typeof providerConfig === 'object' ? providerConfig : null
}

export async function readProviderApiKey(
  providerId: InferenceProviderId,
  authPath = getAuthPath(),
): Promise<ProviderApiKeyResolution | null> {
  const auth = await readAuthFile(authPath)
  const credential = auth[providerId]
  if (credential?.type === 'api_key' && typeof credential.key === 'string') {
    const apiKey = credential.key.trim()
    if (apiKey) return { apiKey, source: 'auth-file' }
  }

  const modelsPath = getModelsPath(path.dirname(authPath))
  try {
    const providerConfig = await readProviderModelsConfig(providerId, modelsPath)
    const rawApiKey = typeof providerConfig?.apiKey === 'string' ? providerConfig.apiKey.trim() : ''
    if (rawApiKey) {
      const envValue = isLikelyEnvVarReference(rawApiKey) ? await runtimeEnvValue(rawApiKey) : null
      if (envValue) return { apiKey: envValue, source: 'models-json', envName: rawApiKey }
      if (!isLikelyEnvVarReference(rawApiKey)) return { apiKey: rawApiKey, source: 'models-json' }
    }
  } catch {
    // Fall through to environment-based credentials.
  }

  for (const envName of providerApiKeyEnvVars(providerId)) {
    const apiKey = await runtimeEnvValue(envName)
    if (apiKey) return { apiKey, source: 'environment', envName }
  }

  return null
}

export async function getProviderCredentialAuthStatus(
  providerId: InferenceProviderId,
  credentialType: Exclude<ProviderCredentialType, 'ambient' | 'none'>,
  authPath = getAuthPath(),
): Promise<ProviderAuthStatus> {
  const auth = await readAuthFile(authPath)
  const credential = auth[providerId]

  if (credentialType === 'oauth') {
    if (isOAuthCredential(credential)) {
      return { connected: true, source: 'auth-file', credentialType: 'oauth' }
    }

    if (await hasConfiguredProviderCredentialEnv(providerId, 'oauth')) {
      return { connected: true, source: 'environment', credentialType: 'oauth' }
    }

    return { connected: false, source: 'none', credentialType: 'none' }
  }

  if (credential?.type === 'api_key' && typeof credential.key === 'string' && credential.key.trim().length > 0) {
    return { connected: true, source: 'auth-file', credentialType: 'api-key' }
  }

  if (await hasProviderModelsJsonConfig(providerId, getModelsPath(path.dirname(authPath)))) {
    return { connected: true, source: 'models-json', credentialType: 'api-key' }
  }

  if (await hasConfiguredProviderCredentialEnv(providerId, 'api-key')) {
    return { connected: true, source: 'environment', credentialType: 'api-key' }
  }

  return { connected: false, source: 'none', credentialType: 'none' }
}

export async function saveOAuthProviderAuth(
  providerId: InferenceProviderId,
  credentials: OAuthCredentials,
  authPath = getAuthPath(),
): Promise<void> {
  if (providerId === INFERENCE_OPENAI_CODEX_PROVIDER_ID) {
    openAICodexLog('auth file save starting', {
      authPath,
      hasAccessToken: Boolean(credentials.access),
      hasRefreshToken: Boolean(credentials.refresh),
      hasAccountId: Boolean(credentials.accountId),
      expiresInMs: credentials.expires - Date.now(),
    })
  }
  const auth = await readAuthFile(authPath)
  auth[providerId] = {
    type: 'oauth',
    ...credentials,
  }
  await writeAuthFile(auth, authPath)
  if (providerId === INFERENCE_OPENAI_CODEX_PROVIDER_ID) {
    openAICodexLog('auth file save finished', {
      authPath,
      providerCount: Object.keys(auth).length,
      providerId,
    })
  }
}

export async function saveOpenAICodexAuth(
  credentials: OAuthCredentials,
  authPath = getAuthPath(),
): Promise<void> {
  await saveOAuthProviderAuth(INFERENCE_OPENAI_CODEX_PROVIDER_ID, credentials, authPath)
}

export async function refreshOAuthProviderAuth(
  providerId: InferenceProviderId,
  authPath = getAuthPath(),
): Promise<boolean> {
  if (
    providerId !== INFERENCE_OPENAI_CODEX_PROVIDER_ID &&
    providerId !== INFERENCE_ANTHROPIC_PROVIDER_ID
  ) {
    return false
  }

  const isAnthropic = providerId === INFERENCE_ANTHROPIC_PROVIDER_ID
  const warn = isAnthropic ? anthropicWarn : openAICodexWarn
  const log = isAnthropic ? anthropicLog : openAICodexLog

  const auth = await readAuthFile(authPath)
  const credential = auth[providerId]
  if (!isOAuthCredential(credential)) {
    warn('token refresh skipped because no oauth credential is stored', { providerId })
    return false
  }

  const refreshed = isAnthropic
    ? await refreshAnthropicCredentials(credential.refresh)
    : await refreshOpenAICodexCredentials(credential.refresh)
  await saveOAuthProviderAuth(providerId, refreshed, authPath)
  log('token refresh saved', {
    providerId,
    hasAccessToken: Boolean(refreshed.access),
    hasRefreshToken: Boolean(refreshed.refresh),
    hasAccountId: Boolean(refreshed.accountId),
    expiresInMs: refreshed.expires - Date.now(),
  })
  return true
}

export async function clearOAuthProviderAuth(
  providerId: InferenceProviderId,
  authPath = getAuthPath(),
): Promise<void> {
  const auth = await readAuthFile(authPath)
  delete auth[providerId]
  await writeAuthFile(auth, authPath)
}

export async function clearOpenAICodexAuth(authPath = getAuthPath()): Promise<void> {
  await clearOAuthProviderAuth(INFERENCE_OPENAI_CODEX_PROVIDER_ID, authPath)
}

function promptNotSupported(prompt: OAuthPrompt): Promise<string> {
  if (prompt.allowEmpty) return Promise.resolve('')

  return Promise.reject(new Error(
    `${prompt.message} Radius could not finish the browser callback automatically. Try connecting the inference provider again and complete the browser login window.`,
  ))
}

function createOAuthAbortError(providerName: string): Error {
  const error = new Error(`${providerName} login canceled.`)
  error.name = 'AbortError'
  return error
}

function throwIfOAuthAborted(signal: AbortSignal | undefined, providerName: string): void {
  if (signal?.aborted) {
    throw createOAuthAbortError(providerName)
  }
}

function addOAuthAbortListener(
  signal: AbortSignal | undefined,
  onAbort: () => void,
): () => void {
  if (!signal) return () => {}
  if (signal.aborted) {
    onAbort()
    return () => {}
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return () => signal.removeEventListener('abort', onAbort)
}

/**
 * The browser half of a Claude sign-in: opens the consent page, waits for the
 * loopback callback and hands the code to `exchange` while the callback server
 * is still up.
 */
async function runAnthropicAuthorization<T>(
  options: AnthropicOAuthLoginOptions,
  scope: string,
  exchange: (callback: AnthropicCallbackResult, verifier: string, redirectUri: string) => Promise<T>,
): Promise<T> {
  throwIfOAuthAborted(options.signal, INFERENCE_ANTHROPIC_PROVIDER_NAME)
  const state = createAnthropicState()
  const server = await startAnthropicLocalServer(state, options.callbackServerOptions)
  const { verifier, url } = await createAnthropicAuthorizationFlow(state, server.redirectUri, scope)
  anthropicLog('login flow created', {
    callbackHosts: server.boundHosts,
    callbackPort: server.port,
    redirectUri: server.redirectUri,
    fallbackToEphemeral: server.usedFallbackPort,
    ...describeOpenAICodexUrl(url),
  })

  let openError: Error | undefined
  anthropicLog('opening external browser', describeOpenAICodexUrl(url))
  void options.openExternal(url)
    .then(() => {
      anthropicLog('external browser open call completed')
    })
    .catch((error) => {
      openError = error instanceof Error ? error : new Error(String(error))
      anthropicWarn('opening external browser failed', { error: openError.message })
      server.cancelWait()
    })

  options.onAuth?.({
    url,
    instructions: 'A browser tab should open. Complete the Claude Code login and wait for the "Signed in" confirmation page.',
  })

  let timeout: NodeJS.Timeout | undefined
  let removeAbortListener: (() => void) | undefined
  const abortPromise = new Promise<never>((_resolve, reject) => {
    removeAbortListener = addOAuthAbortListener(options.signal, () => {
      server.cancelWait()
      reject(createOAuthAbortError(INFERENCE_ANTHROPIC_PROVIDER_NAME))
    })
  })
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    const timeoutMs = options.timeoutMs ?? INFERENCE_OAUTH_TIMEOUT_MS
    const startedAt = Date.now()
    timeout = setTimeout(() => {
      const seconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000))
      anthropicWarn('callback waiter timed out', { seconds })
      server.cancelWait()
      reject(new Error(`Timed out after ${seconds}s waiting for ${INFERENCE_ANTHROPIC_PROVIDER_NAME} OAuth to finish in the browser.`))
    }, timeoutMs)
  })

  try {
    anthropicLog('waiting for callback')
    const callbackResult = await Promise.race([
      server.waitForCallback(),
      timeoutPromise,
      abortPromise,
    ])
    if (timeout) clearTimeout(timeout)
    throwIfOAuthAborted(options.signal, INFERENCE_ANTHROPIC_PROVIDER_NAME)
    if (openError) {
      throw new Error(`Could not open ${INFERENCE_ANTHROPIC_PROVIDER_NAME} OAuth URL: ${openError.message}`)
    }
    if (!callbackResult) {
      throw new Error(`Missing ${INFERENCE_ANTHROPIC_PROVIDER_NAME} authorization callback.`)
    }
    anthropicLog('callback wait completed', {
      codeLength: callbackResult.code.length,
      hasState: callbackResult.state.length > 0,
    })
    return await exchange(callbackResult, verifier, server.redirectUri)
  } finally {
    removeAbortListener?.()
    if (timeout) clearTimeout(timeout)
    server.close()
  }
}

export async function loginToAnthropicOAuth(options: AnthropicOAuthLoginOptions): Promise<void> {
  await runAnthropicAuthorization(options, INFERENCE_ANTHROPIC_SCOPE, async (callback, verifier, redirectUri) => {
    const credentials = await exchangeAnthropicAuthorizationCode(callback.code, callback.state, verifier, redirectUri)
    anthropicLog('credentials created from callback', {
      hasAccessToken: Boolean(credentials.access),
      hasRefreshToken: Boolean(credentials.refresh),
      expiresInMs: credentials.expires - Date.now(),
    })
    await saveOAuthProviderAuth(INFERENCE_ANTHROPIC_PROVIDER_ID, credentials, options.authPath)
  })
}

/** What `claude setup-token` asks for: inference only, valid for a year. */
const CLAUDE_CODE_LONG_LIVED_TOKEN_SCOPE = 'user:inference'
const CLAUDE_CODE_LONG_LIVED_TOKEN_SECONDS = 365 * 24 * 60 * 60

export interface ClaudeCodeLongLivedToken {
  token: string
  /** Milliseconds since the epoch. */
  expiresAt: number
}

/**
 * Mints the token `claude setup-token` prints: a one-year Claude sign-in that
 * can only run inference. Nothing is saved here and no refresh token is kept;
 * the caller decides where the token lives.
 */
export async function requestClaudeCodeLongLivedToken(
  options: AnthropicOAuthLoginOptions,
): Promise<ClaudeCodeLongLivedToken> {
  return runAnthropicAuthorization(options, CLAUDE_CODE_LONG_LIVED_TOKEN_SCOPE, async (callback, verifier, redirectUri) => {
    const json = await requestAnthropicToken(
      callback.code,
      callback.state,
      verifier,
      redirectUri,
      CLAUDE_CODE_LONG_LIVED_TOKEN_SECONDS,
    )
    if (typeof json.access_token !== 'string' || !json.access_token || typeof json.expires_in !== 'number') {
      throw new Error('Claude Code token exchange response was missing required fields.')
    }
    anthropicLog('long-lived token created from callback', { expiresInSeconds: json.expires_in })
    return { token: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 }
  })
}

export async function loginToOpenAICodex(options: OpenAICodexLoginOptions): Promise<void> {
  throwIfOAuthAborted(options.signal, INFERENCE_OPENAI_CODEX_PROVIDER_NAME)
  const state = createOpenAICodexState()
  const server = await startOpenAICodexLocalServer(state, options.callbackServerOptions)
  const { verifier, url } = await createOpenAICodexAuthorizationFlow(state, server.redirectUri)
  openAICodexLog('login flow created', {
    callbackHosts: server.boundHosts,
    callbackPort: server.port,
    redirectUri: server.redirectUri,
    fallbackToEphemeral: server.usedFallbackPort,
    ...describeOpenAICodexUrl(url),
  })
  let openError: Error | undefined
  let openSettled = false
  let manualResult: OpenAICodexCallbackResult | null = null
  let manualError: Error | undefined
  let stopManualWaiter: (() => void) | undefined
  let removeAbortListener: (() => void) | undefined
  let loginAborted = false

  openAICodexLog('opening external browser', describeOpenAICodexUrl(url))
  void options.openExternal(url)
    .then(() => {
      openSettled = true
      openAICodexLog('external browser open call completed')
    })
    .catch((error) => {
      openSettled = true
      openError = error instanceof Error ? error : new Error(String(error))
      openAICodexWarn('opening external browser failed', { error: openError.message })
    })
  setTimeout(() => {
    if (!openSettled) {
      openAICodexWarn('external browser open call still pending', { seconds: 3 })
    }
  }, 3_000).unref()

  options.onAuth?.({
    url,
    instructions: 'A browser tab should open. If it opens in the background, switch to the "Sign into Codex" tab and complete login.',
  })

  const manualPromise = new Promise<void>((resolve, reject) => {
    const timeoutMs = options.timeoutMs ?? INFERENCE_OAUTH_TIMEOUT_MS
    const startedAt = Date.now()
    let settled = false
    let timeout: NodeJS.Timeout
    const finish = (settle: () => void) => {
      if (settled) return
      settled = true
      clearInterval(interval)
      clearTimeout(timeout)
      settle()
    }
    const interval = setInterval(() => {
      const currentOpenError = openError
      if (currentOpenError) {
        openAICodexWarn('manual waiter saw browser open error', { error: currentOpenError.message })
        finish(() => {
          reject(new Error(`Could not open ${INFERENCE_OPENAI_CODEX_PROVIDER_NAME} OAuth URL: ${currentOpenError.message}`))
        })
      }
    }, 250)
    timeout = setTimeout(() => {
      const seconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000))
      openAICodexWarn('manual waiter timed out', { seconds })
      finish(() => {
        const dynamicRedirectHint = server.usedFallbackPort
          ? ` Radius used a dynamic callback port because localhost:${INFERENCE_OPENAI_CODEX_PREFERRED_CALLBACK_PORT} was unavailable on both loopback hosts; if the browser showed an invalid redirect URI error, the OAuth client must allow dynamic localhost redirects.`
          : ''
        reject(new Error(`Timed out after ${seconds}s waiting for ${INFERENCE_OPENAI_CODEX_PROVIDER_NAME} OAuth to finish in the browser.${dynamicRedirectHint}`))
      })
    }, timeoutMs)
    stopManualWaiter = () => {
      openAICodexLog('manual waiter stopped')
      finish(resolve)
    }
  })
    .then(async () => {
      if (loginAborted || options.signal?.aborted) return
      const input = await (options.onPrompt ?? promptNotSupported)({
        message: 'Paste the authorization code or full redirect URL:',
        allowEmpty: true,
      })
      manualResult = parseOpenAICodexAuthorizationInput(input, state)
      openAICodexLog('manual prompt returned', {
        hasInput: input.trim().length > 0,
        resultType: manualResult?.type ?? null,
      })
      if (manualResult) server.cancelWait()
    })
    .catch((error) => {
      manualError = error instanceof Error ? error : new Error(String(error))
      openAICodexWarn('manual waiter failed', { error: manualError.message })
      server.cancelWait()
    })

  const abortPromise = new Promise<never>((_resolve, reject) => {
    removeAbortListener = addOAuthAbortListener(options.signal, () => {
      loginAborted = true
      stopManualWaiter?.()
      server.cancelWait()
      reject(createOAuthAbortError(INFERENCE_OPENAI_CODEX_PROVIDER_NAME))
    })
  })

  try {
    openAICodexLog('waiting for callback')
    const callbackResult = await Promise.race([
      server.waitForCallback(),
      abortPromise,
    ])
    openAICodexLog('callback wait completed', { resultType: callbackResult?.type ?? null })
    throwIfOAuthAborted(options.signal, INFERENCE_OPENAI_CODEX_PROVIDER_NAME)
    stopManualWaiter?.()
    await manualPromise
    throwIfOAuthAborted(options.signal, INFERENCE_OPENAI_CODEX_PROVIDER_NAME)
    if (manualError) throw manualError

    const result = callbackResult ?? manualResult
    if (!result) {
      throw new Error('Missing OpenAI Codex authorization callback.')
    }

    const credentials = result.type === 'code'
      ? await exchangeOpenAICodexAuthorizationCode(result.code, verifier, server.redirectUri, {
        usedFallbackPort: server.usedFallbackPort,
      })
      : createOpenAICodexCredentialsFromIdToken(result.idToken)
    openAICodexLog('credentials created from callback', {
      resultType: result.type,
      hasAccessToken: Boolean(credentials.access),
      hasRefreshToken: Boolean(credentials.refresh),
      hasAccountId: Boolean(credentials.accountId),
      expiresInMs: credentials.expires - Date.now(),
    })
    await saveOpenAICodexAuth(credentials, options.authPath)
  } finally {
    removeAbortListener?.()
    stopManualWaiter?.()
    server.close()
  }
}

export const __openAICodexAuthTest = {
  createOpenAICodexAuthorizationFlow,
  createOpenAICodexRedirectUri,
  setCallbackListenForTesting: (override: OpenAICodexCallbackListenFunction | null): void => {
    openAICodexCallbackListenForTesting = override
  },
  startOpenAICodexLocalServer,
}

export const __anthropicAuthTest = {
  createAnthropicAuthorizationFlow,
  createAnthropicRedirectUri,
  startAnthropicLocalServer,
}

export async function loginToOAuthProvider(
  providerId: InferenceProviderId,
  options: OAuthProviderLoginOptions,
): Promise<void> {
  if (providerId === INFERENCE_OPENAI_CODEX_PROVIDER_ID) {
    await loginToOpenAICodex(options)
    return
  }
  if (providerId === INFERENCE_ANTHROPIC_PROVIDER_ID) {
    await loginToAnthropicOAuth(options)
    return
  }

  throwIfOAuthAborted(options.signal, getInferenceProviderDefinition(providerId).label)
  const { getOAuthProvider } = await import('@earendil-works/pi-ai/oauth')
  throwIfOAuthAborted(options.signal, getInferenceProviderDefinition(providerId).label)
  const provider = getOAuthProvider(providerId)
  const providerLabel = getInferenceProviderDefinition(providerId).label
  if (!provider) {
    throw new Error(`The bundled inference runtime does not expose the ${providerLabel} OAuth provider in this build.`)
  }

  let authUrl: string | undefined
  let openError: Error | undefined
  let stopManualWaiter: (() => void) | undefined

  const handleAuthInfo = (info: OAuthAuthInfo): void => {
    authUrl = info.url
    void options.openExternal(info.url).catch((error) => {
      openError = error instanceof Error ? error : new Error(String(error))
    })
    options.onAuth?.(info)
  }

  const credentials = await provider.login({
    onAuth: handleAuthInfo,
    // Device-code providers (GitHub Copilot) report the verification URL and
    // user code here instead of onAuth.
    onDeviceCode: (info) => {
      options.onDeviceCode?.({
        userCode: info.userCode,
        verificationUri: info.verificationUri,
      })
      const shouldOpenInBrowser = options.shouldOpenDeviceCodeInBrowser?.()
        ?? options.openDeviceCodeInBrowser !== false
      if (shouldOpenInBrowser) {
        handleAuthInfo({
          url: info.verificationUri,
          instructions: `Enter code: ${info.userCode}`,
        })
      }
    },
    onSelect: async (prompt) => {
      const onPrompt = options.onPrompt
      if (!onPrompt) return undefined
      const labels = prompt.options.map((option) => option.label).join(', ')
      const input = (await onPrompt({ message: `${prompt.message} (${labels})` })).trim().toLowerCase()
      return prompt.options.find((option) => (
        option.id.toLowerCase() === input || option.label.toLowerCase() === input
      ))?.id
    },
    onPrompt: options.onPrompt ?? promptNotSupported,
    onProgress: options.onProgress,
    signal: options.signal,
    onManualCodeInput: () => new Promise<string>((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? INFERENCE_OAUTH_TIMEOUT_MS
      const startedAt = Date.now()
      let settled = false
      let timeout: NodeJS.Timeout
      let removeAbortListener: (() => void) | undefined
      const finish = (settle: () => void) => {
        if (settled) return
        settled = true
        clearInterval(interval)
        clearTimeout(timeout)
        removeAbortListener?.()
        settle()
      }
      const interval = setInterval(() => {
        const currentOpenError = openError
        if (currentOpenError) {
          finish(() => {
            reject(new Error(`Could not open ${providerLabel} OAuth URL${authUrl ? ` (${authUrl})` : ''}: ${currentOpenError.message}`))
          })
        }
      }, 250)
      timeout = setTimeout(() => {
        const seconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000))
        finish(() => {
          reject(new Error(`Timed out after ${seconds}s waiting for ${providerLabel} OAuth to finish in the browser.`))
        })
      }, timeoutMs)
      removeAbortListener = addOAuthAbortListener(options.signal, () => {
        finish(() => {
          reject(createOAuthAbortError(providerLabel))
        })
      })
      stopManualWaiter = () => finish(() => resolve(''))
    }),
  }).finally(() => {
    stopManualWaiter?.()
  })

  throwIfOAuthAborted(options.signal, providerLabel)
  await saveOAuthProviderAuth(providerId, credentials, options.authPath)
}
