/**
 * MCP Apps (`io.modelcontextprotocol/ui`, 2026-01-26 / SEP-1865) protocol
 * primitives, types, and security-policy builders. Pure TypeScript with no
 * DOM or Node dependencies so it can be shared across main, preload, worker,
 * and renderer layers.
 */

export const MCP_APPS_EXTENSION_ID = 'io.modelcontextprotocol/ui'
export const MCP_APPS_PROTOCOL_VERSION = '2026-01-26'
export const MCP_APPS_RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app'

export type McpUiDisplayMode = 'inline' | 'fullscreen' | 'pip'
export type McpUiToolVisibility = 'model' | 'app'

export interface McpUiResourceCsp {
  connectDomains?: string[]
  resourceDomains?: string[]
  frameDomains?: string[]
  baseUriDomains?: string[]
}

export interface McpUiPermissions {
  camera?: Record<string, never>
  microphone?: Record<string, never>
  geolocation?: Record<string, never>
  clipboardWrite?: Record<string, never>
}

export interface McpUiToolMeta {
  resourceUri?: string
  visibility?: McpUiToolVisibility[]
}

export interface McpUiResourceMeta {
  csp?: McpUiResourceCsp
  permissions?: McpUiPermissions
  domain?: string
  prefersBorder?: boolean
}

export type McpUiStyleVariableKey =
  | '--color-background-primary'
  | '--color-background-secondary'
  | '--color-background-tertiary'
  | '--color-background-inverse'
  | '--color-background-ghost'
  | '--color-background-info'
  | '--color-background-danger'
  | '--color-background-success'
  | '--color-background-warning'
  | '--color-background-disabled'
  | '--color-text-primary'
  | '--color-text-secondary'
  | '--color-text-tertiary'
  | '--color-text-inverse'
  | '--color-text-info'
  | '--color-text-danger'
  | '--color-text-success'
  | '--color-text-warning'
  | '--color-text-disabled'
  | '--color-text-ghost'
  | '--color-border-primary'
  | '--color-border-secondary'
  | '--color-border-tertiary'
  | '--color-border-inverse'
  | '--color-border-ghost'
  | '--color-border-info'
  | '--color-border-danger'
  | '--color-border-success'
  | '--color-border-warning'
  | '--color-border-disabled'
  | '--color-ring-primary'
  | '--color-ring-secondary'
  | '--color-ring-inverse'
  | '--color-ring-info'
  | '--color-ring-danger'
  | '--color-ring-success'
  | '--color-ring-warning'
  | '--font-sans'
  | '--font-mono'
  | '--font-weight-normal'
  | '--font-weight-medium'
  | '--font-weight-semibold'
  | '--font-weight-bold'
  | '--font-text-xs-size'
  | '--font-text-xs-line-height'
  | '--font-text-sm-size'
  | '--font-text-sm-line-height'
  | '--font-text-md-size'
  | '--font-text-md-line-height'
  | '--font-text-lg-size'
  | '--font-text-lg-line-height'
  | '--font-heading-xs-size'
  | '--font-heading-sm-size'
  | '--font-heading-md-size'
  | '--font-heading-lg-size'
  | '--border-radius-xs'
  | '--border-radius-sm'
  | '--border-radius-md'
  | '--border-radius-lg'
  | '--border-radius-xl'
  | '--border-radius-full'
  | '--border-width-regular'
  | '--shadow-hairline'
  | '--shadow-sm'
  | '--shadow-md'
  | '--shadow-lg'

export interface McpUiHostStyles {
  variables?: Partial<Record<McpUiStyleVariableKey, string>>
  css?: { fonts?: string }
}

export interface McpUiHostContext {
  toolInfo?: { id?: string | number; tool: { name: string; description?: string; inputSchema?: Record<string, unknown> } }
  theme?: 'light' | 'dark'
  styles?: McpUiHostStyles
  displayMode?: McpUiDisplayMode
  availableDisplayModes?: McpUiDisplayMode[]
  containerDimensions?: {
    width?: number
    maxWidth?: number
    height?: number
    maxHeight?: number
  }
  locale?: string
  timeZone?: string
  platform?: 'web' | 'desktop' | 'mobile'
  deviceCapabilities?: { touch?: boolean; hover?: boolean }
  safeAreaInsets?: { top: number; right: number; bottom: number; left: number }
}

export interface McpUiHostCapabilities {
  openLinks?: Record<string, never>
  serverTools?: { listChanged?: boolean }
  serverResources?: Record<string, never>
  logging?: Record<string, never>
  sandbox?: {
    csp?: McpUiResourceCsp
    permissions?: McpUiPermissions
  }
}

export interface McpUiInitializeResult {
  protocolVersion: string
  hostInfo: { name: string; version: string }
  hostCapabilities: McpUiHostCapabilities
  hostContext: McpUiHostContext
}

export interface McpAppToolCallResult {
  content?: Array<Record<string, unknown>>
  structuredContent?: Record<string, unknown>
  isError?: boolean
  _meta?: Record<string, unknown>
}

export interface McpAppResourceContent {
  uri: string
  mimeType?: string
  text?: string
  blob?: string
  _meta?: Record<string, unknown>
}

export type JsonRpcId = string | number

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: JsonRpcId
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

export const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  HOST_REJECTED: -32000,
} as const

export function isJsonRpcId(value: unknown): value is JsonRpcId {
  return (typeof value === 'string' && value.length > 0 && value.length <= 256)
    || (typeof value === 'number' && Number.isSafeInteger(value))
}

export function isJsonRpcMessage(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && (value as Record<string, unknown>).jsonrpc === '2.0')
}

export function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (!isJsonRpcMessage(value)) return false
  return typeof value.method === 'string' && isJsonRpcId(value.id)
}

export function isJsonRpcNotification(value: unknown): value is JsonRpcNotification {
  if (!isJsonRpcMessage(value)) return false
  return typeof value.method === 'string' && value.id === undefined
}

export function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  if (!isJsonRpcMessage(value)) return false
  return isJsonRpcId(value.id) && ('result' in value || 'error' in value)
}

export function jsonRpcResult(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result }
}

export function jsonRpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  }
}

export function isValidMcpUiUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 6 || value.length > 2048) return false
  if (/[\u0000- \u007f]/.test(value)) return false
  return value.startsWith('ui://')
}

export function isValidMcpAppMimeType(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const normalized = value.toLowerCase().replace(/\s+/g, '')
  return normalized === MCP_APPS_RESOURCE_MIME_TYPE || normalized === 'text/html'
}

export function extractMcpToolUiMeta(input: unknown): McpUiToolMeta | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const record = input as Record<string, unknown>
  const meta = (record._meta && typeof record._meta === 'object' && !Array.isArray(record._meta))
    ? record._meta as Record<string, unknown>
    : record
  const ui = (meta.ui && typeof meta.ui === 'object' && !Array.isArray(meta.ui))
    ? meta.ui as Record<string, unknown>
    : null
  const rawUri = ui?.resourceUri ?? meta['ui/resourceUri']
  const resourceUri = isValidMcpUiUri(rawUri) ? rawUri : undefined
  let visibility: McpUiToolVisibility[] | undefined
  if (Array.isArray(ui?.visibility)) {
    const filtered = ui.visibility.filter((entry): entry is McpUiToolVisibility => entry === 'model' || entry === 'app')
    if (filtered.length > 0) visibility = Array.from(new Set(filtered))
  }
  if (!resourceUri && !visibility) return null
  return {
    ...(resourceUri ? { resourceUri } : {}),
    ...(visibility ? { visibility } : {}),
  }
}

export function isMcpToolVisibleToModel(meta: McpUiToolMeta | null | undefined): boolean {
  if (!meta?.visibility) return true
  return meta.visibility.includes('model')
}

export function isMcpToolVisibleToApp(meta: McpUiToolMeta | null | undefined): boolean {
  if (!meta?.visibility) return true
  return meta.visibility.includes('app')
}

const VALID_CSP_DOMAIN_RE = /^https:\/\/(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d{1,5})?$/i

export function sanitizeMcpCspDomains(domains: unknown, maxCount = 16): string[] {
  if (!Array.isArray(domains)) return []
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of domains) {
    if (result.length >= maxCount) break
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim().replace(/\/+$/, '')
    if (!trimmed || trimmed.length > 253 || !VALID_CSP_DOMAIN_RE.test(trimmed)) continue
    const normalized = trimmed.toLowerCase()
    if (seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

export function extractMcpResourceUiMeta(meta: unknown): McpUiResourceMeta {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {}
  const record = meta as Record<string, unknown>
  const ui = (record.ui && typeof record.ui === 'object' && !Array.isArray(record.ui))
    ? record.ui as Record<string, unknown>
    : record
  const result: McpUiResourceMeta = {}
  if (ui.csp && typeof ui.csp === 'object' && !Array.isArray(ui.csp)) {
    const rawCsp = ui.csp as Record<string, unknown>
    const csp: McpUiResourceCsp = {}
    const connectDomains = sanitizeMcpCspDomains(rawCsp.connectDomains)
    const resourceDomains = sanitizeMcpCspDomains(rawCsp.resourceDomains)
    const frameDomains = sanitizeMcpCspDomains(rawCsp.frameDomains)
    const baseUriDomains = sanitizeMcpCspDomains(rawCsp.baseUriDomains)
    if (connectDomains.length > 0) csp.connectDomains = connectDomains
    if (resourceDomains.length > 0) csp.resourceDomains = resourceDomains
    if (frameDomains.length > 0) csp.frameDomains = frameDomains
    if (baseUriDomains.length > 0) csp.baseUriDomains = baseUriDomains
    if (Object.keys(csp).length > 0) result.csp = csp
  }
  if (ui.permissions && typeof ui.permissions === 'object' && !Array.isArray(ui.permissions)) {
    const rawPerms = ui.permissions as Record<string, unknown>
    const permissions: McpUiPermissions = {}
    if (rawPerms.camera && typeof rawPerms.camera === 'object') permissions.camera = {}
    if (rawPerms.microphone && typeof rawPerms.microphone === 'object') permissions.microphone = {}
    if (rawPerms.geolocation && typeof rawPerms.geolocation === 'object') permissions.geolocation = {}
    if (rawPerms.clipboardWrite && typeof rawPerms.clipboardWrite === 'object') permissions.clipboardWrite = {}
    if (Object.keys(permissions).length > 0) result.permissions = permissions
  }
  if (typeof ui.prefersBorder === 'boolean') result.prefersBorder = ui.prefersBorder
  if (typeof ui.domain === 'string' && ui.domain.length > 0 && ui.domain.length <= 253) {
    result.domain = ui.domain
  }
  return result
}

/**
 * Build a strict Content-Security-Policy for an MCP App or local skill UI View.
 * Defaults to zero network egress (`connect-src 'none'`, no external origins),
 * permitting only inline scripts/styles and same-origin/data/blob assets unless
 * explicit HTTPS origins are declared in `_meta.ui.csp`.
 */
export function buildMcpAppCsp(csp?: McpUiResourceCsp, options?: { allowSelf?: boolean }): string {
  const selfToken = options?.allowSelf === false ? '' : "'self'"
  const resource = sanitizeMcpCspDomains(csp?.resourceDomains)
  const connect = sanitizeMcpCspDomains(csp?.connectDomains)
  const frame = sanitizeMcpCspDomains(csp?.frameDomains)
  const baseUri = sanitizeMcpCspDomains(csp?.baseUriDomains)

  const joinSources = (...parts: Array<string | string[]>): string => {
    const tokens = parts.flat().filter(Boolean)
    return tokens.length > 0 ? tokens.join(' ') : "'none'"
  }

  return [
    "default-src 'none'",
    `script-src ${joinSources("'unsafe-inline'", "'wasm-unsafe-eval'", selfToken, resource)}`,
    `style-src ${joinSources("'unsafe-inline'", selfToken, resource)}`,
    `img-src ${joinSources('data:', 'blob:', selfToken, resource)}`,
    `font-src ${joinSources('data:', selfToken, resource)}`,
    `media-src ${joinSources('data:', 'blob:', selfToken, resource)}`,
    `connect-src ${joinSources(connect.length > 0 ? ['blob:', 'data:', ...connect] : [])}`,
    `frame-src ${joinSources(frame)}`,
    'worker-src blob:',
    "object-src 'none'",
    `base-uri ${joinSources(baseUri)}`,
    "form-action 'none'",
  ].join('; ')
}

export const MCP_APP_ZERO_NETWORK_CSP = buildMcpAppCsp()

export function buildMcpAppPermissionsPolicy(permissions?: McpUiPermissions): string {
  const entry = (name: string, granted: boolean) => `${name}=(${granted ? 'self' : ''})`
  return [
    entry('camera', Boolean(permissions?.camera)),
    entry('microphone', Boolean(permissions?.microphone)),
    entry('geolocation', Boolean(permissions?.geolocation)),
    'payment=()',
    'usb=()',
    'serial=()',
    'bluetooth=()',
    'clipboard-read=()',
    entry('clipboard-write', Boolean(permissions?.clipboardWrite)),
  ].join(', ')
}

export function buildMcpAppIframeAllow(permissions?: McpUiPermissions): string {
  const entry = (name: string, granted: boolean) => `${name} ${granted ? "'self'" : "'none'"}`
  return [
    entry('camera', Boolean(permissions?.camera)),
    entry('microphone', Boolean(permissions?.microphone)),
    entry('geolocation', Boolean(permissions?.geolocation)),
    "clipboard-read 'none'",
    entry('clipboard-write', Boolean(permissions?.clipboardWrite)),
    "payment 'none'",
  ].join('; ')
}

export function buildMcpAppsClientCapabilities(): {
  extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: string[] } }
} {
  return {
    extensions: {
      [MCP_APPS_EXTENSION_ID]: {
        mimeTypes: [MCP_APPS_RESOURCE_MIME_TYPE],
      },
    },
  }
}

export function clientSupportsMcpApps(clientCapabilities: unknown): boolean {
  if (!clientCapabilities || typeof clientCapabilities !== 'object' || Array.isArray(clientCapabilities)) {
    return false
  }
  const caps = clientCapabilities as Record<string, unknown>
  const extensions = caps.extensions && typeof caps.extensions === 'object' && !Array.isArray(caps.extensions)
    ? caps.extensions as Record<string, unknown>
    : null
  const ui = extensions?.[MCP_APPS_EXTENSION_ID]
  if (!ui || typeof ui !== 'object' || Array.isArray(ui)) return false
  const mimeTypes = (ui as Record<string, unknown>).mimeTypes
  return Array.isArray(mimeTypes) && mimeTypes.some(isValidMcpAppMimeType)
}
