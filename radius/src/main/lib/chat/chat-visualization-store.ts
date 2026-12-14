import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import * as mcpAppsModule from '@inspector/chat-core/mcp-apps'
import * as visualizationModule from '@inspector/chat-core/visualization'
import type { McpAppToolCallResult, McpUiResourceMeta } from '@inspector/chat-core/mcp-apps'
import type {
  VisualizationAssetDescriptor,
  VisualizationIdentity,
  VisualizationKind,
  VisualizationSnapshot,
} from '@inspector/chat-core/visualization'
const { extractMcpResourceUiMeta, MCP_APPS_RESOURCE_MIME_TYPE } = (
  Reflect.get(mcpAppsModule, 'default') ?? mcpAppsModule
) as typeof mcpAppsModule
const {
  boundedVisualizationJson,
  isMcpAppStoragePath,
  isSkillUiStoragePath,
  normalizeVisualizationWidgetState,
  parseSkillUiRendererName,
  parseVisualizationReference,
  splitVisualizationMarkdown,
  VISUALIZATION_DESIGN_STATE_MAX_BYTES,
  VISUALIZATION_MAX_BYTES,
  VISUALIZATION_SKILL_UI_FENCE_PREFIX,
  VISUALIZATION_START,
} = (Reflect.get(visualizationModule, 'default') ?? visualizationModule) as typeof visualizationModule
import { ensureAgentChatSchema, type AgentChatDatabase } from './chat-sqlite.ts'
import type { VisualizationStateRequest } from '../../../shared/chat/visualization-contracts.ts'
import {
  collectSkillUiLocalAssets,
  resolveSkillRenderer,
  type SkillRendererDiscoveryOptions,
} from '../skills/skill-renderers.ts'

interface ArtifactRow {
  id: string
  html: string
  widget_state: string | null
  design_state: string
  kind: string | null
  renderer_hash: string | null
  payload_json: string | null
  renderer_html: string | null
  renderer_meta_json: string | null
}

interface StoredSkillUiPayload {
  renderer: string
  data: unknown
  assets?: Record<string, VisualizationAssetDescriptor>
}

interface StoredMcpAppPayload {
  serverId: string
  toolName: string
  callId: string
  resourceUri: string
  toolInput?: Record<string, unknown>
  toolResult?: McpAppToolCallResult
}

export interface CaptureSkillUiInput {
  conversationId: string
  sourceId: string
  path: string
  renderer: string
  data: unknown
  workspacePath?: string
  extraRendererRoots?: string[]
}

export interface CaptureMcpAppInput {
  conversationId: string
  sourceId: string
  path: string
  serverId: string
  toolName: string
  callId: string
  resourceUri: string
  html: string
  mimeType?: string
  uiMeta?: McpUiResourceMeta
  toolInput?: Record<string, unknown>
  toolResult?: McpAppToolCallResult
}

function validateBaseIdentity(identity: VisualizationIdentity): void {
  if (!identity
    || ![identity.conversationId, identity.sourceId].every(value => typeof value === 'string' && value.length > 0 && value.length <= 1024)
    || typeof identity.path !== 'string' || identity.path.length === 0 || identity.path.length > 4096) {
    throw new Error('Invalid visualization reference.')
  }
}

function validateLegacyIdentity(identity: VisualizationIdentity): void {
  validateBaseIdentity(identity)
  if (!parseVisualizationReference({ path: identity.path })) {
    throw new Error('Invalid visualization reference.')
  }
}

export function readVisualizationFragment(path: string): string {
  if (!parseVisualizationReference({ path }) || lstatSync(path).isSymbolicLink()) {
    throw new Error('A visualization must reference a regular HTML file, not a symbolic link.')
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > VISUALIZATION_MAX_BYTES) throw new Error('Visualization files must be smaller than 1 MB.')
    const buffer = Buffer.alloc(VISUALIZATION_MAX_BYTES + 1)
    let size = 0
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null)
      if (!count) break
      size += count
    }
    if (size > VISUALIZATION_MAX_BYTES) throw new Error('Visualization files must be smaller than 1 MB.')
    const html = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size))
    if (!html.trim() || /<!doctype\b|<\/?(?:html|head|body)\b/i.test(html)) {
      throw new Error('A visualization must contain an HTML fragment, without document, head, or body tags.')
    }
    return html
  } finally { closeSync(fd) }
}

/** Immutable source snapshots and mutable, bounded state belong to a conversation/run. */
export class ChatVisualizationStore {
  constructor(
    private readonly db: AgentChatDatabase,
    private readonly discoveryOptions?: Pick<SkillRendererDiscoveryOptions, 'extraRoots'>,
  ) {
    ensureAgentChatSchema(db)
  }

  private find(identity: Pick<VisualizationIdentity, 'conversationId' | 'sourceId' | 'path'>): ArtifactRow | undefined {
    return this.db.prepare(`SELECT v.id, v.html, v.widget_state, v.design_state, v.kind, v.renderer_hash, v.payload_json,
      r.html AS renderer_html, r.meta_json AS renderer_meta_json
      FROM chat_visualizations v
      LEFT JOIN chat_visualization_renderers r ON r.hash = v.renderer_hash
      WHERE v.conversation_id = ? AND v.source_id = ? AND v.path = ?`)
      .get(identity.conversationId, identity.sourceId, identity.path) as ArtifactRow | undefined
  }

  private findById(conversationId: string, artifactId: string): ArtifactRow | undefined {
    return this.db.prepare(`SELECT v.id, v.html, v.widget_state, v.design_state, v.kind, v.renderer_hash, v.payload_json,
      r.html AS renderer_html, r.meta_json AS renderer_meta_json
      FROM chat_visualizations v
      LEFT JOIN chat_visualization_renderers r ON r.hash = v.renderer_hash
      WHERE v.conversation_id = ? AND v.id = ?`)
      .get(conversationId, artifactId) as ArtifactRow | undefined
  }

  private lookupConversationWorkspace(conversationId: string): string | undefined {
    try {
      const row = this.db.prepare('SELECT project_path FROM chat_conversations WHERE conversation_id = ?')
        .get(conversationId) as { project_path?: string | null } | undefined
      return typeof row?.project_path === 'string' && row.project_path.trim() ? row.project_path.trim() : undefined
    } catch {
      return undefined
    }
  }

  private upsertRenderer(html: string, mimeType: string, uiMeta: McpUiResourceMeta): string {
    const safeMeta = extractMcpResourceUiMeta(uiMeta)
    const metaJson = JSON.stringify(safeMeta)
    const hash = createHash('sha256').update(mimeType).update('\0').update(metaJson).update('\0').update(html).digest('hex')
    this.db.prepare(`INSERT OR IGNORE INTO chat_visualization_renderers (hash, html, mime_type, meta_json, created_at)
      VALUES (?, ?, ?, ?, ?)`)
      .run(hash, html, mimeType, metaJson, Date.now())
    return hash
  }

  private upsertAsset(hash: string, mimeType: string, bytes: Buffer): void {
    this.db.prepare(`INSERT OR IGNORE INTO chat_visualization_assets (hash, mime_type, data, byte_length, created_at)
      VALUES (?, ?, ?, ?, ?)`)
      .run(hash, mimeType, bytes, bytes.byteLength, Date.now())
  }

  capture(identity: VisualizationIdentity, turnId: string | null = null): VisualizationSnapshot {
    validateLegacyIdentity(identity)
    let row = this.find(identity)
    if (!row) {
      const html = readVisualizationFragment(identity.path)
      const id = createHash('sha256').update(JSON.stringify({
        conversationId: identity.conversationId,
        sourceId: identity.sourceId,
        path: identity.path,
      })).digest('hex')
      this.db.prepare(`INSERT OR IGNORE INTO chat_visualizations
        (id, conversation_id, source_id, path, turn_id, html, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, 'visualize', ?)`)
        .run(id, identity.conversationId, identity.sourceId, identity.path, turnId, html, Date.now())
      row = this.find(identity)
    }
    if (!row) throw new Error('The visualization could not be saved.')
    return this.snapshot(row)
  }

  captureSkillUi(input: CaptureSkillUiInput, turnId: string | null = null): VisualizationSnapshot | null {
    validateBaseIdentity(input)
    const rendererName = parseSkillUiRendererName(input.renderer)
    if (!rendererName || !isSkillUiStoragePath(input.path)) {
      throw new Error('Invalid skill UI reference.')
    }
    let row = this.find(input)
    if (row) return this.snapshot(row)

    const workspacePath = input.workspacePath ?? this.lookupConversationWorkspace(input.conversationId)
    const resolved = resolveSkillRenderer(rendererName, {
      workspacePath,
      extraRoots: input.extraRendererRoots ?? this.discoveryOptions?.extraRoots,
    })
    if (!resolved) return null

    const rendererHash = this.upsertRenderer(resolved.html, resolved.mimeType, resolved.uiMeta)
    const collectedAssets = collectSkillUiLocalAssets(input.data, {
      workspacePath,
      skillDir: resolved.skillDir,
    })
    const assets: Record<string, VisualizationAssetDescriptor> = {}
    for (const asset of collectedAssets) {
      this.upsertAsset(asset.hash, asset.mimeType, asset.bytes)
      assets[asset.assetId] = {
        assetId: asset.assetId,
        hash: asset.hash,
        mimeType: asset.mimeType,
        originalPath: asset.originalPath,
      }
    }

    const payload: StoredSkillUiPayload = {
      renderer: rendererName,
      data: input.data,
      ...(Object.keys(assets).length > 0 ? { assets } : {}),
    }
    const id = createHash('sha256').update(JSON.stringify({
      conversationId: input.conversationId,
      sourceId: input.sourceId,
      path: input.path,
    })).digest('hex')
    this.db.prepare(`INSERT OR IGNORE INTO chat_visualizations
      (id, conversation_id, source_id, path, turn_id, html, kind, renderer_hash, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, '', 'skill-ui', ?, ?, ?)`)
      .run(id, input.conversationId, input.sourceId, input.path, turnId, rendererHash, JSON.stringify(payload), Date.now())
    row = this.find(input)
    if (!row) throw new Error('The skill visualization could not be saved.')
    return this.snapshot(row)
  }

  captureMcpApp(input: CaptureMcpAppInput, turnId: string | null = null): VisualizationSnapshot {
    validateBaseIdentity(input)
    if (!isMcpAppStoragePath(input.path)) throw new Error('Invalid MCP App visualization path.')
    if (!input.html.trim() || Buffer.byteLength(input.html) > VISUALIZATION_MAX_BYTES) {
      throw new Error('MCP App HTML must be non-empty and smaller than 1 MB.')
    }
    let row = this.find(input)
    if (row) return this.snapshot(row)

    const rendererHash = this.upsertRenderer(
      input.html,
      input.mimeType ?? MCP_APPS_RESOURCE_MIME_TYPE,
      input.uiMeta ?? {},
    )
    const payload: StoredMcpAppPayload = {
      serverId: input.serverId,
      toolName: input.toolName,
      callId: input.callId,
      resourceUri: input.resourceUri,
      ...(input.toolInput ? { toolInput: input.toolInput } : {}),
      ...(input.toolResult ? { toolResult: input.toolResult } : {}),
    }
    const id = createHash('sha256').update(JSON.stringify({
      conversationId: input.conversationId,
      sourceId: input.sourceId,
      path: input.path,
    })).digest('hex')
    this.db.prepare(`INSERT OR IGNORE INTO chat_visualizations
      (id, conversation_id, source_id, path, turn_id, html, kind, renderer_hash, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, '', 'mcp-app', ?, ?, ?)`)
      .run(id, input.conversationId, input.sourceId, input.path, turnId, rendererHash, JSON.stringify(payload), Date.now())
    row = this.find(input)
    if (!row) throw new Error('The MCP App visualization could not be saved.')
    return this.snapshot(row)
  }

  captureMessage(
    conversationId: string,
    sourceId: string,
    text: string,
    turnId: string | null = null,
    options?: { workspacePath?: string },
  ): void {
    const hasLegacy = text.includes('visualize')
    const hasSkillUi = text.includes(VISUALIZATION_SKILL_UI_FENCE_PREFIX)
    if (!hasLegacy && !hasSkillUi) return
    for (const part of splitVisualizationMarkdown(text)) {
      if (part.kind !== 'visualization') continue
      try {
        if (part.reference.kind === 'skill-ui') {
          this.captureSkillUi({
            conversationId,
            sourceId,
            path: part.reference.path,
            renderer: part.reference.renderer,
            data: part.reference.data,
            workspacePath: options?.workspacePath,
          }, turnId)
        } else if (part.reference.kind !== 'mcp-app') {
          this.capture({ conversationId, sourceId, path: part.reference.path }, turnId)
        }
      } catch {
        /* Missing/invalid artifacts get a retryable error or code-block fallback in the UI, never break turn persistence. */
      }
    }
  }

  load(identity: VisualizationIdentity): VisualizationSnapshot {
    validateBaseIdentity(identity)
    const row = this.find(identity)
    if (row) return this.snapshot(row)

    const isSkillUi = identity.kind === 'skill-ui' || isSkillUiStoragePath(identity.path)
    const isMcpApp = identity.kind === 'mcp-app' || isMcpAppStoragePath(identity.path)

    if (isMcpApp) {
      throw new Error('This MCP App view is not available yet. Wait for the tool call to complete, then retry.')
    }

    if (!isSkillUi) {
      validateLegacyIdentity(identity)
    }

    // Older durable replies did not persist metadata.runId. Recover their
    // snapshot via the exact request/turn, never by path alone or another chat.
    const legacyRequestId = identity.sourceId.startsWith('message-run-assistant-')
      ? identity.sourceId.slice('message-run-assistant-'.length) : null
    if (legacyRequestId) {
      const rows = this.db.prepare(`SELECT v.id, v.html, v.widget_state, v.design_state, v.kind, v.renderer_hash, v.payload_json,
        r.html AS renderer_html, r.meta_json AS renderer_meta_json
        FROM chat_visualizations v
        LEFT JOIN chat_visualization_renderers r ON r.hash = v.renderer_hash
        JOIN turns ON turns.id = v.turn_id WHERE v.conversation_id = ? AND turns.conversation_id = ?
        AND turns.request_id = ? AND v.path = ? LIMIT 2`)
        .all(identity.conversationId, identity.conversationId, legacyRequestId, identity.path) as ArtifactRow[]
      if (rows.length === 1) return this.snapshot(rows[0])
      if (rows.length > 1) throw new Error('This historical visualization has multiple sources. Open the full turn to load its preview.')
    }
    // The renderer cannot turn this API into an arbitrary file reader. Only an
    // actual completed assistant message in this conversation can authorize a read.
    const filterNeedle = isSkillUi ? VISUALIZATION_SKILL_UI_FENCE_PREFIX : VISUALIZATION_START
    const events = this.db.prepare(`SELECT payload_json, turn_id, request_id FROM (
      SELECT events.payload_json, events.created_at, turns.id AS turn_id, turns.request_id FROM events
      JOIN turns ON turns.id = events.turn_id WHERE turns.conversation_id = ? AND events.kind = 'message.completed'
      AND (? IS NULL OR turns.request_id = ?)
      ORDER BY events.created_at DESC LIMIT 500
    ) WHERE instr(payload_json, ?) > 0 ORDER BY created_at DESC`)
      .all(identity.conversationId, legacyRequestId, legacyRequestId, filterNeedle) as Array<{ payload_json: string; turn_id: string; request_id: string }>
    for (const eventRow of events) {
      const event = JSON.parse(eventRow.payload_json)
      if (event.runId !== identity.sourceId && eventRow.request_id !== legacyRequestId) continue
      if (typeof event.payload?.text !== 'string') continue
      for (const part of splitVisualizationMarkdown(event.payload.text)) {
        if (part.kind !== 'visualization' || part.reference.path !== identity.path) continue
        if (part.reference.kind === 'skill-ui') {
          const captured = this.captureSkillUi({
            conversationId: identity.conversationId,
            sourceId: event.runId,
            path: part.reference.path,
            renderer: part.reference.renderer,
            data: part.reference.data,
            workspacePath: identity.workspacePath,
          }, eventRow.turn_id)
          if (captured) return captured
          return {
            artifactId: '',
            html: '',
            widgetState: null,
            designState: {},
            kind: 'skill-ui',
            notFound: true,
            rendererName: part.reference.renderer,
            data: part.reference.data,
          }
        }
        return this.capture({ ...identity, sourceId: event.runId }, eventRow.turn_id)
      }
    }
    if (isSkillUi && identity.renderer) {
      const parsedRenderer = parseSkillUiRendererName(identity.renderer)
      if (parsedRenderer) {
        const resolved = resolveSkillRenderer(parsedRenderer, {
          workspacePath: identity.workspacePath ?? this.lookupConversationWorkspace(identity.conversationId),
          extraRoots: this.discoveryOptions?.extraRoots,
        })
        if (!resolved) {
          return {
            artifactId: '',
            html: '',
            widgetState: null,
            designState: {},
            kind: 'skill-ui',
            notFound: true,
            rendererName: parsedRenderer,
            data: identity.data,
          }
        }
      }
    }
    throw new Error('This visualization is not available yet. Wait for the response to finish, then retry.')
  }

  /**
   * Read all authorized content-addressed assets belonging to a saved artifact,
   * strictly verifying ownership by `(conversationId, artifactId)`.
   */
  readArtifactAssets(conversationId: string, artifactId: string): Record<string, { mimeType: string; data: Buffer }> {
    if (!conversationId || !/^[a-f0-9]{64}$/.test(artifactId)) {
      throw new Error('Invalid visualization asset request.')
    }
    const row = this.findById(conversationId, artifactId)
    if (!row) throw new Error('This visualization does not belong to the conversation.')
    if (!row.payload_json) return {}
    const payload = JSON.parse(row.payload_json) as StoredSkillUiPayload
    const descriptors = payload.assets
    if (!descriptors || typeof descriptors !== 'object') return {}
    const result: Record<string, { mimeType: string; data: Buffer }> = {}
    const stmt = this.db.prepare('SELECT mime_type, data FROM chat_visualization_assets WHERE hash = ?')
    for (const [assetId, desc] of Object.entries(descriptors)) {
      if (!desc?.hash || !/^[a-f0-9]{64}$/.test(desc.hash)) continue
      const assetRow = stmt.get(desc.hash) as { mime_type: string; data: Uint8Array } | undefined
      if (assetRow) {
        result[assetId] = { mimeType: assetRow.mime_type, data: Buffer.from(assetRow.data) }
      }
    }
    return result
  }

  /** Look up the authoritative MCP server id bound to a persisted MCP App artifact. */
  getArtifactMcpServerId(conversationId: string, artifactId: string): string | null {
    if (!conversationId || !/^[a-f0-9]{64}$/.test(artifactId)) return null
    const row = this.findById(conversationId, artifactId)
    if (!row || row.kind !== 'mcp-app' || !row.payload_json) return null
    const payload = JSON.parse(row.payload_json) as Partial<StoredMcpAppPayload>
    return typeof payload.serverId === 'string' && payload.serverId ? payload.serverId : null
  }

  saveState(request: VisualizationStateRequest): void {
    if (!request || typeof request.conversationId !== 'string' || !/^[a-f0-9]{64}$/.test(request.artifactId)) {
      throw new Error('Invalid visualization state request.')
    }
    const row = this.db.prepare('SELECT id FROM chat_visualizations WHERE id = ? AND conversation_id = ?')
      .get(request.artifactId, request.conversationId)
    if (!row) throw new Error('This visualization does not belong to the conversation.')
    if (request.widgetState !== undefined) {
      this.db.prepare('UPDATE chat_visualizations SET widget_state = ? WHERE id = ?')
        .run(JSON.stringify(normalizeVisualizationWidgetState(request.widgetState)), request.artifactId)
    }
    if (request.designState !== undefined) {
      if (!request.designState || typeof request.designState !== 'object' || Array.isArray(request.designState)) {
        throw new Error('Design state must be an object.')
      }
      this.db.prepare('UPDATE chat_visualizations SET design_state = ? WHERE id = ?')
        .run(boundedVisualizationJson(request.designState, VISUALIZATION_DESIGN_STATE_MAX_BYTES), request.artifactId)
    }
  }

  private snapshot(row: ArtifactRow): VisualizationSnapshot {
    const kind: VisualizationKind = row.kind === 'skill-ui' || row.kind === 'mcp-app' ? row.kind : 'visualize'
    const html = row.renderer_html ?? row.html
    const uiMeta: McpUiResourceMeta | undefined = row.renderer_meta_json
      ? extractMcpResourceUiMeta(JSON.parse(row.renderer_meta_json))
      : undefined
    const base: VisualizationSnapshot = {
      artifactId: row.id,
      html,
      widgetState: row.widget_state ? JSON.parse(row.widget_state) : null,
      designState: JSON.parse(row.design_state),
      ...(kind !== 'visualize' ? { kind } : {}),
      ...(uiMeta && Object.keys(uiMeta).length > 0 ? { uiMeta } : {}),
    }
    if (kind === 'skill-ui' && row.payload_json) {
      const payload = JSON.parse(row.payload_json) as StoredSkillUiPayload
      base.rendererName = payload.renderer
      base.data = payload.data
      if (payload.assets && Object.keys(payload.assets).length > 0) base.assets = payload.assets
    } else if (kind === 'mcp-app' && row.payload_json) {
      const payload = JSON.parse(row.payload_json) as StoredMcpAppPayload
      base.mcpServerId = payload.serverId
      base.mcpToolName = payload.toolName
      base.resourceUri = payload.resourceUri
      if (payload.toolInput) base.toolInput = payload.toolInput
      if (payload.toolResult) base.toolResult = payload.toolResult
    }
    return base
  }
}
