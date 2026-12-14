import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import type { McpAppResourceContent, McpAppToolCallResult } from '@inspector/chat-core/mcp-apps'
import { radiusBrowserHome } from '../persistence/radius-browser-state.ts'
import {
  McpAppsStdioClient,
  type DiscoveredMcpTool,
  type FetchedMcpUiResource,
  type McpStdioServerConfig,
} from './mcp-apps-client.ts'

export interface McpAppsClientLike {
  readonly serverId: string
  readonly isConnected: boolean
  connect(timeoutMs?: number): Promise<void>
  listTools(options?: { caller?: 'model' | 'app'; timeoutMs?: number }): Promise<DiscoveredMcpTool[]>
  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: { caller?: 'model' | 'app'; timeoutMs?: number },
  ): Promise<McpAppToolCallResult>
  readResource(uri: string, timeoutMs?: number): Promise<{ contents: McpAppResourceContent[] }>
  readUiResource(uri: string, timeoutMs?: number): Promise<FetchedMcpUiResource>
  close(): void
}

function parseServerMapFromFile(filePath: string, defaultCwd?: string): McpStdioServerConfig[] {
  if (!existsSync(filePath)) return []
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as {
      mcpServers?: Record<string, { command?: unknown; args?: unknown; env?: unknown; cwd?: unknown }>
    }
    if (!raw?.mcpServers || typeof raw.mcpServers !== 'object' || Array.isArray(raw.mcpServers)) return []
    const servers: McpStdioServerConfig[] = []
    for (const [id, entry] of Object.entries(raw.mcpServers)) {
      if (!id || !entry || typeof entry !== 'object') continue
      if (typeof entry.command !== 'string' || !entry.command.trim()) continue
      const args = Array.isArray(entry.args)
        ? entry.args.filter((item): item is string => typeof item === 'string')
        : []
      const env: Record<string, string> = {}
      if (entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)) {
        for (const [key, val] of Object.entries(entry.env as Record<string, unknown>)) {
          if (typeof val === 'string') env[key] = val
        }
      }
      const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd.trim() : defaultCwd
      servers.push({ id, command: entry.command.trim(), args, env, ...(cwd ? { cwd } : {}) })
    }
    return servers
  } catch {
    return []
  }
}

/**
 * Load configured stdio MCP servers in precedence order:
 * workspace `.radius/mcp.json` > workspace `.mcp.json` > user `~/.radius/mcp.json`.
 */
export function discoverConfiguredMcpServers(
  workspacePath?: string,
  extraConfigPaths?: string[],
): McpStdioServerConfig[] {
  const candidates: Array<{ path: string; cwd?: string }> = []
  for (const extra of extraConfigPaths ?? []) {
    candidates.push({ path: resolve(extra), cwd: workspacePath })
  }
  const trimmedWorkspace = workspacePath?.trim()
  if (trimmedWorkspace && existsSync(trimmedWorkspace)) {
    candidates.push({ path: join(trimmedWorkspace, '.radius', 'mcp.json'), cwd: trimmedWorkspace })
    candidates.push({ path: join(trimmedWorkspace, '.mcp.json'), cwd: trimmedWorkspace })
  }
  candidates.push({ path: join(radiusBrowserHome(), 'mcp.json'), cwd: trimmedWorkspace || undefined })

  const seen = new Set<string>()
  const result: McpStdioServerConfig[] = []
  for (const candidate of candidates) {
    for (const server of parseServerMapFromFile(candidate.path, candidate.cwd)) {
      if (seen.has(server.id)) continue
      seen.add(server.id)
      result.push(server)
    }
  }
  return result
}

/**
 * Manages live MCP Apps server connections for Radius chat views,
 * lazily connecting to configured servers and cleaning them up on shutdown.
 */
export class McpAppsManager {
  private readonly clients = new Map<string, McpAppsClientLike>()
  private readonly extraConfigPaths: string[]

  constructor(options?: {
    extraConfigPaths?: string[]
    clientFactory?: (config: McpStdioServerConfig) => McpAppsClientLike
  }) {
    this.extraConfigPaths = options?.extraConfigPaths ?? []
    this.clientFactory = options?.clientFactory ?? ((config) => new McpAppsStdioClient(config))
  }

  private readonly clientFactory: (config: McpStdioServerConfig) => McpAppsClientLike

  listConfiguredServers(workspacePath?: string): McpStdioServerConfig[] {
    return discoverConfiguredMcpServers(workspacePath, this.extraConfigPaths)
  }

  registerClient(client: McpAppsClientLike, workspacePath?: string): void {
    const key = this.cacheKey(client.serverId, workspacePath)
    this.clients.get(key)?.close()
    this.clients.set(key, client)
  }

  private cacheKey(serverId: string, workspacePath?: string): string {
    return `${workspacePath ? resolve(workspacePath) : ''}\0${serverId}`
  }

  private async ensureClient(serverId: string, workspacePath?: string): Promise<McpAppsClientLike> {
    const exactKey = this.cacheKey(serverId, workspacePath)
    const fallbackKey = this.cacheKey(serverId, undefined)
    const existing = this.clients.get(exactKey) ?? this.clients.get(fallbackKey)
    if (existing) {
      if (!existing.isConnected) await existing.connect()
      return existing
    }
    const config = this.listConfiguredServers(workspacePath).find(entry => entry.id === serverId)
    if (!config) {
      throw new Error(`MCP server "${serverId}" is not configured in Radius.`)
    }
    const client = this.clientFactory(config)
    await client.connect()
    this.clients.set(exactKey, client)
    return client
  }

  async fetchUiResource(input: {
    serverId: string
    resourceUri: string
    workspacePath?: string
  }): Promise<FetchedMcpUiResource> {
    const client = await this.ensureClient(input.serverId, input.workspacePath)
    return client.readUiResource(input.resourceUri)
  }

  async callAppTool(input: {
    serverId: string
    name: string
    arguments?: Record<string, unknown>
    workspacePath?: string
  }): Promise<McpAppToolCallResult> {
    const client = await this.ensureClient(input.serverId, input.workspacePath)
    return client.callTool(input.name, input.arguments ?? {}, { caller: 'app' })
  }

  async readAppResource(input: {
    serverId: string
    uri: string
    workspacePath?: string
  }): Promise<{ contents: McpAppResourceContent[] }> {
    const client = await this.ensureClient(input.serverId, input.workspacePath)
    return client.readResource(input.uri)
  }

  closeAll(): void {
    for (const client of this.clients.values()) {
      try {
        client.close()
      } catch {
        // Ignore teardown errors on quit.
      }
    }
    this.clients.clear()
  }
}

export const mcpAppsManager = new McpAppsManager()
