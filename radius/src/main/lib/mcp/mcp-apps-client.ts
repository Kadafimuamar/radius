import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface, type Interface as ReadlineInterface } from 'node:readline'

import * as mcpAppsModule from '@inspector/chat-core/mcp-apps'
import * as visualizationModule from '@inspector/chat-core/visualization'
import type {
  McpAppResourceContent,
  McpAppToolCallResult,
  McpUiResourceMeta,
  McpUiToolMeta,
} from '@inspector/chat-core/mcp-apps'

const {
  buildMcpAppsClientCapabilities,
  extractMcpResourceUiMeta,
  extractMcpToolUiMeta,
  isMcpToolVisibleToApp,
  isMcpToolVisibleToModel,
  isValidMcpAppMimeType,
  isValidMcpUiUri,
  MCP_APPS_RESOURCE_MIME_TYPE,
} = (Reflect.get(mcpAppsModule, 'default') ?? mcpAppsModule) as typeof mcpAppsModule
const { VISUALIZATION_MAX_BYTES } = (
  Reflect.get(visualizationModule, 'default') ?? visualizationModule
) as typeof visualizationModule

const MCP_CLIENT_PROTOCOL_VERSION = '2025-06-18'
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

export interface McpStdioServerConfig {
  id: string
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
}

export interface DiscoveredMcpTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  uiMeta: McpUiToolMeta | null
}

export interface FetchedMcpUiResource {
  uri: string
  html: string
  mimeType: string
  uiMeta: McpUiResourceMeta
}

interface PendingRpc {
  method: string
  timer: ReturnType<typeof setTimeout>
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

/**
 * Stdio MCP client with native MCP Apps (`io.modelcontextprotocol/ui`)
 * negotiation, `ui://` resource fetching, and tool visibility enforcement.
 */
export class McpAppsStdioClient {
  private child: ChildProcessWithoutNullStreams | null = null
  private lines: ReadlineInterface | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingRpc>()
  private readonly toolMetaByName = new Map<string, McpUiToolMeta | null>()
  private initialized = false
  private closed = false

  constructor(private readonly config: McpStdioServerConfig) {}

  get serverId(): string {
    return this.config.id
  }

  get isConnected(): boolean {
    return this.initialized && !this.closed && this.child !== null && this.child.exitCode === null
  }

  async connect(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<void> {
    if (this.isConnected) return
    if (this.closed) throw new Error(`MCP server "${this.config.id}" client is closed.`)

    const child = spawn(this.config.command, this.config.args ?? [], {
      cwd: this.config.cwd,
      env: { ...process.env, ...(this.config.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child

    child.on('error', (error) => {
      this.failAllPending(new Error(`MCP server "${this.config.id}" failed to start: ${error.message}`))
    })
    child.on('exit', (code, signal) => {
      this.initialized = false
      this.child = null
      this.lines?.close()
      this.lines = null
      this.failAllPending(new Error(`MCP server "${this.config.id}" exited (${signal ?? code ?? 'unknown'}).`))
    })
    // Drain stderr without logging potentially sensitive server diagnostics.
    child.stderr.resume()

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    this.lines = lines
    lines.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let message: Record<string, unknown>
      try {
        message = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        return
      }
      if (typeof message.id === 'number') {
        const entry = this.pending.get(message.id)
        if (!entry) return
        this.pending.delete(message.id)
        clearTimeout(entry.timer)
        if (message.error && typeof message.error === 'object') {
          const err = message.error as { code?: number; message?: string }
          entry.reject(new Error(err.message || `MCP error ${err.code ?? -32603} on ${entry.method}`))
        } else {
          entry.resolve(message.result)
        }
      }
    })

    await this.request('initialize', {
      protocolVersion: MCP_CLIENT_PROTOCOL_VERSION,
      clientInfo: { name: 'radius', version: '1.0.0' },
      capabilities: buildMcpAppsClientCapabilities(),
    }, timeoutMs)
    this.notify('notifications/initialized', {})
    this.initialized = true
  }

  async listTools(options?: { caller?: 'model' | 'app'; timeoutMs?: number }): Promise<DiscoveredMcpTool[]> {
    await this.connect(options?.timeoutMs)
    const response = await this.request('tools/list', {}, options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS) as {
      tools?: Array<Record<string, unknown>>
    }
    const rawTools = Array.isArray(response?.tools) ? response.tools : []
    const discovered: DiscoveredMcpTool[] = []
    this.toolMetaByName.clear()
    for (const raw of rawTools) {
      if (typeof raw?.name !== 'string' || !raw.name) continue
      const uiMeta = extractMcpToolUiMeta(raw)
      this.toolMetaByName.set(raw.name, uiMeta)
      if (options?.caller === 'model' && !isMcpToolVisibleToModel(uiMeta)) continue
      if (options?.caller === 'app' && !isMcpToolVisibleToApp(uiMeta)) continue
      discovered.push({
        name: raw.name,
        ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
        ...(raw.inputSchema && typeof raw.inputSchema === 'object' ? { inputSchema: raw.inputSchema as Record<string, unknown> } : {}),
        uiMeta,
      })
    }
    return discovered
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    options?: { caller?: 'model' | 'app'; timeoutMs?: number },
  ): Promise<McpAppToolCallResult> {
    await this.connect(options?.timeoutMs)
    if (this.toolMetaByName.size === 0) {
      await this.listTools({ timeoutMs: options?.timeoutMs })
    }
    const uiMeta = this.toolMetaByName.get(name)
    if (options?.caller === 'app' && !isMcpToolVisibleToApp(uiMeta)) {
      throw new Error(`Tool "${name}" on MCP server "${this.config.id}" is not visible to app views.`)
    }
    if (options?.caller === 'model' && !isMcpToolVisibleToModel(uiMeta)) {
      throw new Error(`Tool "${name}" on MCP server "${this.config.id}" is not visible to models.`)
    }
    const result = await this.request('tools/call', { name, arguments: args }, options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return { content: [] }
    }
    return result as McpAppToolCallResult
  }

  async readResource(uri: string, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<{ contents: McpAppResourceContent[] }> {
    await this.connect(timeoutMs)
    const result = await this.request('resources/read', { uri }, timeoutMs) as { contents?: unknown }
    const contents = Array.isArray(result?.contents)
      ? result.contents.filter((entry): entry is McpAppResourceContent =>
        Boolean(entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).uri === 'string'))
      : []
    return { contents }
  }

  async readUiResource(uri: string, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<FetchedMcpUiResource> {
    if (!isValidMcpUiUri(uri)) {
      throw new Error(`Invalid MCP App UI resource URI: ${uri}`)
    }
    const { contents } = await this.readResource(uri, timeoutMs)
    const item = contents.find(entry => entry.uri === uri) ?? contents[0]
    if (!item) throw new Error(`MCP server "${this.config.id}" returned no content for ${uri}.`)
    const mimeType = item.mimeType ?? MCP_APPS_RESOURCE_MIME_TYPE
    if (!isValidMcpAppMimeType(mimeType)) {
      throw new Error(`Unsupported MCP App resource MIME type: ${mimeType}`)
    }
    let html: string
    if (typeof item.text === 'string') {
      html = item.text
    } else if (typeof item.blob === 'string') {
      const bytes = Buffer.from(item.blob, 'base64')
      if (bytes.byteLength > VISUALIZATION_MAX_BYTES) {
        throw new Error('MCP App UI resource exceeds maximum size of 1 MB.')
      }
      html = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } else {
      throw new Error(`MCP App resource ${uri} has neither text nor blob content.`)
    }
    if (!html.trim() || Buffer.byteLength(html) > VISUALIZATION_MAX_BYTES) {
      throw new Error('MCP App UI resource must be non-empty and smaller than 1 MB.')
    }
    return {
      uri,
      html,
      mimeType,
      uiMeta: extractMcpResourceUiMeta(item._meta),
    }
  }

  close(): void {
    this.closed = true
    this.initialized = false
    this.lines?.close()
    this.lines = null
    if (this.child && this.child.exitCode === null) {
      this.child.kill()
    }
    this.child = null
    this.failAllPending(new Error(`MCP server "${this.config.id}" client closed.`))
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.child?.stdin.writable) return
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const child = this.child
    if (!child?.stdin.writable) {
      return Promise.reject(new Error(`MCP server "${this.config.id}" is not connected.`))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP server "${this.config.id}" timed out on ${method}.`))
      }, timeoutMs)
      this.pending.set(id, { method, timer, resolve, reject })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  private failAllPending(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }
}
