import type {
  McpAppResourceContent,
  McpAppToolCallResult,
  McpUiPermissions,
  McpUiResourceCsp,
  McpUiResourceMeta,
} from './mcp-apps'

/** The wire format emitted by the bundled visualize skill, plus Radius UI primitives and MCP Apps. No DOM or Node dependencies. */
export const VISUALIZATION_START = 'visualize'
export const VISUALIZATION_END = ''
export const VISUALIZATION_SKILL_UI_FENCE_PREFIX = 'radius-ui:'
export const VISUALIZATION_MAX_BYTES = 1_000_000
export const VISUALIZATION_SKILL_DATA_MAX_BYTES = 256 * 1024
export const VISUALIZATION_STATE_MAX_BYTES = 16 * 1024
// Design feedback includes up to twenty 2,000-character notes plus target
// metadata. Give it a separate budget while keeping widget state compact.
export const VISUALIZATION_DESIGN_STATE_MAX_BYTES = 256 * 1024
const VISUALIZATION_CDNS = 'https://cdnjs.cloudflare.com https://esm.sh https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com https://fonts.gstatic.com https://fonts.bunny.net'
// Current visualize fragments import pinned chart/widget modules from this
// directory. Keep the grant path-scoped and resource-only: no API requests or
// arbitrary content elsewhere on the host. Charts also load their own styles.
const VISUALIZATION_COMPONENTS = 'https://persistent.oaistatic.com/plugins/visualize/'
export const VISUALIZATION_CSP = [
  "default-src 'none'", `script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' ${VISUALIZATION_CDNS} ${VISUALIZATION_COMPONENTS}`,
  `style-src 'unsafe-inline' ${VISUALIZATION_CDNS} ${VISUALIZATION_COMPONENTS}charts/`, `img-src data: blob: ${VISUALIZATION_CDNS}`, `font-src data: ${VISUALIZATION_CDNS}`,
  `media-src data: blob: ${VISUALIZATION_CDNS}`, "connect-src blob: data:", "frame-src 'none'", "worker-src blob:",
  "object-src 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ')

export type VisualizationKind = 'visualize' | 'skill-ui' | 'mcp-app'

export interface LegacyVisualizationReference {
  kind?: 'visualize'
  path: string
  mode?: 'wide'
  title?: string
}

export interface SkillUiVisualizationReference {
  kind: 'skill-ui'
  /** Canonical storage key (`skill-ui:<renderer>:<ordinal>`) unique within a message run. */
  path: string
  renderer: string
  data: unknown
  /** Original fenced markdown block so missing renderers fall back cleanly to readable code. */
  rawBlock: string
  mode?: 'wide'
  title?: string
}

export interface McpAppVisualizationReference {
  kind: 'mcp-app'
  /** Canonical storage key (`mcp-app:<serverId>:<toolName>:<callId>`). */
  path: string
  serverId: string
  toolName: string
  callId: string
  resourceUri: string
  toolInput?: Record<string, unknown>
  toolResult?: McpAppToolCallResult
  mode?: 'wide'
  title?: string
}

export type VisualizationReference =
  | LegacyVisualizationReference
  | SkillUiVisualizationReference
  | McpAppVisualizationReference

export type VisualizationMarkdownPart =
  | { kind: 'markdown'; text: string; key: string }
  | { kind: 'visualization'; reference: VisualizationReference; key: string }
  | { kind: 'pending'; key: string }

const SKILL_RENDERER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const SKILL_STORAGE_PATH_RE = /^skill-ui:([a-z0-9][a-z0-9._-]{0,63}):(\d+)$/i
const MCP_APP_STORAGE_PATH_RE = /^mcp-app:[a-z0-9._:@/-]{1,512}$/i

export function parseSkillUiRendererName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('..') || !SKILL_RENDERER_NAME_RE.test(trimmed)) return null
  return trimmed.toLowerCase()
}

export function isSkillUiStoragePath(path: string): boolean {
  return SKILL_STORAGE_PATH_RE.test(path)
}

export function isMcpAppStoragePath(path: string): boolean {
  return MCP_APP_STORAGE_PATH_RE.test(path)
}

export function parseVisualizationReference(value: unknown): LegacyVisualizationReference | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.path !== 'string' || record.path.length > 4096
    || !/^(?:\/|[A-Za-z]:[\\/])/.test(record.path) || /[\u0000-\u001f]/.test(record.path)
    || !/\.html?$/i.test(record.path)) return null
  if (record.mode !== undefined && record.mode !== 'wide') return null
  if (record.title !== undefined && (typeof record.title !== 'string' || record.title.length > 250)) return null
  return { path: record.path, ...(record.mode ? { mode: 'wide' as const } : {}),
    ...(typeof record.title === 'string' ? { title: record.title } : {}) }
}

function parseSkillUiFenceInfo(info: string): { renderer: string; mode?: 'wide'; title?: string } | null {
  const trimmed = info.trim()
  if (!trimmed.toLowerCase().startsWith(VISUALIZATION_SKILL_UI_FENCE_PREFIX)) return null
  const afterPrefix = trimmed.slice(VISUALIZATION_SKILL_UI_FENCE_PREFIX.length)
  const spaceIndex = afterPrefix.search(/\s/)
  const rawName = spaceIndex === -1 ? afterPrefix : afterPrefix.slice(0, spaceIndex)
  const renderer = parseSkillUiRendererName(rawName)
  if (!renderer) return null
  const rest = spaceIndex === -1 ? '' : afterPrefix.slice(spaceIndex + 1).trim()
  let mode: 'wide' | undefined
  let title: string | undefined
  if (rest) {
    const titleMatch = /(?:^|\s)title="([^"\u0000-\u001f]{1,250})"/.exec(rest)
    if (titleMatch) title = titleMatch[1]
    const withoutTitle = titleMatch ? `${rest.slice(0, titleMatch.index)} ${rest.slice(titleMatch.index + titleMatch[0].length)}` : rest
    if (/(?:^|\s)wide(?:\s|$)/.test(withoutTitle)) mode = 'wide'
  }
  return { renderer, ...(mode ? { mode } : {}), ...(title ? { title } : {}) }
}

function parseSkillUiJsonBody(body: string): unknown | undefined {
  const trimmed = body.trim()
  if (!trimmed) return undefined
  if (new TextEncoder().encode(trimmed).byteLength > VISUALIZATION_SKILL_DATA_MAX_BYTES) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object') return parsed
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Split assistant Markdown into plain Markdown segments and standalone
 * visualization / skill-UI blocks. Only top-level markers (never nested inside
 * another fence, blockquote, or indented code block) become executable blocks.
 */
export function splitVisualizationMarkdown(text: string, streaming = false): VisualizationMarkdownPart[] {
  const hasLegacy = text.includes(VISUALIZATION_START[0])
  const hasSkillUi = text.includes(VISUALIZATION_SKILL_UI_FENCE_PREFIX)
  if (!hasLegacy && !hasSkillUi) return text ? [{ kind: 'markdown', text, key: 'text-0' }] : []
  const parts: VisualizationMarkdownPart[] = []
  let markdown = ''
  let fence: { character: string; length: number } | null = null
  let skillFence: {
    character: string
    length: number
    renderer: string
    mode?: 'wide'
    title?: string
    openLine: string
    body: string
  } | null = null
  let ordinal = 0
  const flush = () => {
    if (markdown) parts.push({ kind: 'markdown', text: markdown, key: `text-${ordinal}` })
    markdown = ''
  }
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*?)(?:\r?\n)?$/.exec(line)
    if (skillFence) {
      if (fenceMatch && fenceMatch[1][0] === skillFence.character && fenceMatch[1].length >= skillFence.length && !fenceMatch[2].trim()) {
        const parsed = parseSkillUiJsonBody(skillFence.body)
        const rawBlock = `${skillFence.openLine}${skillFence.body}${line}`
        if (parsed !== undefined) {
          flush()
          const nextOrdinal = ordinal++
          const record = !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
          const inferredTitle = skillFence.title ?? (typeof record?.title === 'string' && record.title.length <= 250 ? record.title : undefined)
          const inferredMode = skillFence.mode ?? (record?.mode === 'wide' ? 'wide' : undefined)
          parts.push({
            kind: 'visualization',
            reference: {
              kind: 'skill-ui',
              path: `skill-ui:${skillFence.renderer}:${nextOrdinal}`,
              renderer: skillFence.renderer,
              data: parsed,
              rawBlock,
              ...(inferredMode ? { mode: inferredMode } : {}),
              ...(inferredTitle ? { title: inferredTitle } : {}),
            },
            key: `visualization-${nextOrdinal}`,
          })
        } else {
          markdown += rawBlock
        }
        skillFence = null
      } else {
        skillFence.body += line
      }
      continue
    }
    if (fenceMatch) {
      const token = fenceMatch[1]
      if (!fence) {
        const parsedSkill = parseSkillUiFenceInfo(fenceMatch[2])
        if (parsedSkill) {
          skillFence = {
            character: token[0],
            length: token.length,
            renderer: parsedSkill.renderer,
            mode: parsedSkill.mode,
            title: parsedSkill.title,
            openLine: line,
            body: '',
          }
          continue
        }
        fence = { character: token[0], length: token.length }
      } else if (token[0] === fence.character && token.length >= fence.length && !fenceMatch[2].trim()) {
        fence = null
      }
      markdown += line
      continue
    }
    const candidate = line.trim()
    const eligible = !fence && !/^(?: {4}|\t)/.test(line)
    if (eligible && candidate.startsWith(VISUALIZATION_START) && candidate.endsWith(VISUALIZATION_END)) {
      let reference: LegacyVisualizationReference | null = null
      try {
        if (candidate.length <= 8192) reference = parseVisualizationReference(JSON.parse(
          candidate.slice(VISUALIZATION_START.length, -VISUALIZATION_END.length),
        ))
      } catch { /* Malformed markers remain readable Markdown. */ }
      if (reference) {
        flush()
        parts.push({ kind: 'visualization', reference, key: `visualization-${ordinal++}` })
        continue
      }
    }
    if (eligible && streaming && index === lines.length - 1 && !line.endsWith('\n')
      && candidate.length > 0 && (VISUALIZATION_START.startsWith(candidate)
        || (candidate.startsWith(VISUALIZATION_START) && !candidate.includes(VISUALIZATION_END)))) {
      flush()
      parts.push({ kind: 'pending', key: `pending-${ordinal}` })
      continue
    }
    markdown += line
  }
  if (skillFence) {
    if (streaming) {
      flush()
      parts.push({ kind: 'pending', key: `pending-${ordinal}` })
    } else {
      markdown += `${skillFence.openLine}${skillFence.body}`
    }
  }
  flush()
  return parts
}

export interface VisualizationIdentity {
  conversationId: string
  sourceId: string
  path: string
  kind?: VisualizationKind
  renderer?: string
  data?: unknown
  workspacePath?: string
  mcpApp?: {
    serverId: string
    toolName: string
    callId: string
    resourceUri: string
    toolInput?: Record<string, unknown>
    toolResult?: McpAppToolCallResult
  }
}

export interface VisualizationAssetDescriptor {
  assetId: string
  hash: string
  mimeType: string
  originalPath: string
}

export interface VisualizationWidgetState { modelContent: unknown; privateContent: unknown }

export interface VisualizationSnapshot {
  artifactId: string
  html: string
  widgetState: VisualizationWidgetState | null
  designState: Record<string, unknown>
  kind?: VisualizationKind
  /** True when a skill renderer was not installed; UI falls back to the raw fenced code block. */
  notFound?: boolean
  rendererName?: string
  data?: unknown
  toolInput?: Record<string, unknown>
  toolResult?: McpAppToolCallResult
  mcpServerId?: string
  mcpToolName?: string
  resourceUri?: string
  uiMeta?: McpUiResourceMeta
  assets?: Record<string, VisualizationAssetDescriptor>
}

export interface VisualizationPrepareFrameOptions {
  kind?: VisualizationKind
  csp?: McpUiResourceCsp
  permissions?: McpUiPermissions
  /** Authorized content-addressed assets (assetId -> sha256 hash) served from `/asset/<assetId>`. */
  assets?: Record<string, { hash: string; mimeType: string }>
}

export interface VisualizationHost {
  conversationId: string
  workspacePath?: string
  interactionDurationMs?: number
  /** Keep expansion inside a renderer-owned pane beside native browser views. */
  viewportSelector?: string
  load: (sourceId: string, reference: VisualizationReference) => Promise<VisualizationSnapshot>
  saveWidgetState: (artifactId: string, state: VisualizationWidgetState) => Promise<void>
  saveDesignState: (artifactId: string, state: Record<string, unknown>) => Promise<void>
  openExternal: (href: string) => void | Promise<unknown>
  sendFollowUp: (prompt: string) => void | Promise<unknown>
  /** Production hosts serve previews from an isolated origin, avoiding inherited extension CSP. */
  prepareFrame?: (artifactId: string, document: string, options?: VisualizationPrepareFrameOptions) => Promise<string>
  releaseFrame?: (url: string) => void | Promise<void>
  /** Live MCP Apps RPC proxy for interactive views backed by a running MCP server. */
  callMcpTool?: (request: {
    artifactId: string
    serverId: string
    name: string
    arguments?: Record<string, unknown>
  }) => Promise<McpAppToolCallResult>
  readMcpResource?: (request: {
    artifactId: string
    serverId?: string
    uri: string
  }) => Promise<{ contents: McpAppResourceContent[] }>
}

export function boundedVisualizationJson(value: unknown, maxBytes = VISUALIZATION_STATE_MAX_BYTES): string {
  const json = JSON.stringify(value, (_key, entry: unknown) => {
    if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol'
      || (typeof entry === 'number' && !Number.isFinite(entry))) throw new Error('State must contain only JSON values.')
    return entry
  })
  if (!json || new TextEncoder().encode(json).byteLength > maxBytes) {
    throw new Error(`Visualization state must be at most ${maxBytes / 1024} KiB.`)
  }
  return json
}

export function normalizeVisualizationWidgetState(value: unknown): VisualizationWidgetState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Widget state must be an object.')
  const input = value as Record<string, unknown>
  if (Object.keys(input).some(key => key !== 'modelContent' && key !== 'privateContent')) {
    throw new Error('Widget state supports modelContent and privateContent only.')
  }
  return JSON.parse(boundedVisualizationJson({ modelContent: input.modelContent ?? null, privateContent: input.privateContent ?? null }))
}

export function visualizationExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 4096) return null
  try {
    const url = new URL(value)
    return ['https:', 'http:', 'mailto:'].includes(url.protocol) && !url.username && !url.password ? url.href : null
  } catch { return null }
}
