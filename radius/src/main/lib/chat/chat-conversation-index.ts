import {
  ensureAgentChatSchema,
  openAgentChatDatabase,
  type AgentChatDatabase,
  type StatementLike,
} from './chat-sqlite.ts'

import { isPiCodexIntelligenceLevel, isPiCodexSpeed } from '@shared/pi/codex-runtime-settings'
import { parseChatConversationsLookupRequest, type ChatConversationsLookupRequest } from '@shared/chat/history-contracts'
import type {
  BrowserShellChatConversationIndexEntry,
  BrowserShellChatConversationRuntime,
  BrowserShellChatConversationWorkspaceKind,
  ChatConversationsUpsertRequest,
} from '@shared/chat/history-contracts'

const DEFAULT_CHAT_LABEL = 'New Chat'
const MAX_RECENT_CHAT_CONVERSATIONS = 80

function nonEmptyString(value: unknown): string | undefined {
  const normalized = typeof value === 'string' ? value.trim() : ''
  return normalized || undefined
}

function finiteTimestamp(value: unknown, fallback: number): number {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.round(number) : fallback
}

function normalizeWorkspaceKind(value: unknown): BrowserShellChatConversationWorkspaceKind {
  return value === 'project' || value === 'scratch' || value === 'no-project'
    ? value
    : 'unknown'
}

function workspaceKindForScope(scopeId: string): BrowserShellChatConversationWorkspaceKind {
  if (scopeId.startsWith('scope:project:')) return 'project'
  if (scopeId.startsWith('no-project:')) return 'no-project'
  return 'unknown'
}

function rowString(row: Record<string, unknown>, key: string): string | undefined {
  return nonEmptyString(row[key])
}

function rowTimestamp(row: Record<string, unknown>, key: string): number | undefined {
  const value = Number(row[key])
  return Number.isFinite(value) && value > 0 ? value : undefined
}

function rowBoolean(row: Record<string, unknown>, key: string): boolean {
  return Number(row[key]) === 1
}

// Renderer IPC and stored JSON use the same validation. Model IDs are kept
// verbatim so discovery can resolve them once the provider catalog is ready.
function normalizeRuntime(value: unknown): BrowserShellChatConversationRuntime | undefined {
  if (!value || typeof value !== 'object' || !('selection' in value) || !('status' in value)) return
  const { selection, status } = value
  if (status !== 'inheriting' && status !== 'conversation-scoped') return
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) return
  const input = selection as Record<string, unknown>
  const model = nonEmptyString(input.model)
  if (!model) return
  const provider = nonEmptyString(input.provider)
  const credentialSource = nonEmptyString(input.credentialSource)
  const intelligenceLevel = nonEmptyString(input.intelligenceLevel)
  const speed = nonEmptyString(input.speed)
  return {
    status,
    selection: {
      model,
      ...(provider ? { provider } : {}),
      ...(credentialSource ? { credentialSource } : {}),
      ...(isPiCodexIntelligenceLevel(intelligenceLevel) ? { intelligenceLevel } : {}),
      ...(isPiCodexSpeed(speed) ? { speed } : {}),
    },
  }
}

function readRuntime(json: unknown): BrowserShellChatConversationRuntime | undefined {
  if (typeof json !== 'string') return
  try {
    return normalizeRuntime(JSON.parse(json))
  } catch {
    return undefined
  }
}

// Older conversations have no composer snapshot. Their most recent recorded
// turn still identifies the model and provider they actually used.
const LAST_TURN_RUNTIME = `
  CASE WHEN runtime_json IS NULL THEN (
    SELECT events.payload_json
    FROM turns
    JOIN events ON events.turn_id = turns.id AND events.seq = 1
    WHERE turns.conversation_id = chat_conversations.conversation_id AND events.kind = 'turn.started'
    ORDER BY turns.active_turn_index DESC, turns.created_at DESC, turns.id DESC
    LIMIT 1
  ) END AS last_turn_runtime
`

function readLastTurnRuntime(json: unknown): BrowserShellChatConversationRuntime | undefined {
  if (typeof json !== 'string') return
  try {
    const payload = JSON.parse(json)?.payload
    if (!nonEmptyString(payload?.provider)) return
    return normalizeRuntime({ selection: payload, status: 'conversation-scoped' })
  } catch {
    return undefined
  }
}

function toIndexEntry(row: Record<string, unknown>): BrowserShellChatConversationIndexEntry {
  const createdAt = rowTimestamp(row, 'created_at') ?? Date.now()
  const updatedAt = rowTimestamp(row, 'updated_at') ?? createdAt
  const lastUsedAt = rowTimestamp(row, 'last_used_at') ?? updatedAt
  const lastMessageAt = rowTimestamp(row, 'last_message_at')
  const projectId = rowString(row, 'project_id')
  const projectPath = rowString(row, 'project_path')
  const projectLabel = rowString(row, 'project_label')
  const profileId = rowString(row, 'profile_id')
  const runtime = readRuntime(row.runtime_json)
  const lastTurnRuntime = readLastTurnRuntime(row.last_turn_runtime)
  return {
    conversationId: rowString(row, 'conversation_id') ?? '',
    sessionId: rowString(row, 'session_id') ?? rowString(row, 'conversation_id') ?? '',
    scopeId: rowString(row, 'scope_id') ?? '',
    persistenceRootPath: rowString(row, 'persistence_root_path') ?? '',
    label: rowString(row, 'label') ?? DEFAULT_CHAT_LABEL,
    preview: rowString(row, 'preview') ?? '',
    createdAt,
    updatedAt,
    lastUsedAt,
    ...(lastMessageAt ? { lastMessageAt } : {}),
    workspaceKind: normalizeWorkspaceKind(rowString(row, 'workspace_kind')),
    ...(projectId ? { projectId } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(projectLabel ? { projectLabel } : {}),
    ...(profileId ? { profileId } : {}),
    archived: rowBoolean(row, 'archived'),
    ...(runtime ? { runtime } : {}),
    ...(lastTurnRuntime ? { lastTurnRuntime } : {}),
  }
}

function normalizeIndexEntry(
  entry: BrowserShellChatConversationIndexEntry,
): BrowserShellChatConversationIndexEntry | null {
  const conversationId = nonEmptyString(entry.conversationId)
  if (!conversationId) return null
  const sessionId = nonEmptyString(entry.sessionId) ?? conversationId
  const scopeId = nonEmptyString(entry.scopeId)
  if (!scopeId) return null
  const persistenceRootPath = nonEmptyString(entry.persistenceRootPath) ?? scopeId
  const now = Date.now()
  const createdAt = finiteTimestamp(entry.createdAt, now)
  const lastUsedAt = finiteTimestamp(entry.lastUsedAt, createdAt)
  const lastMessageAt = entry.lastMessageAt === undefined
    ? undefined
    : finiteTimestamp(entry.lastMessageAt, lastUsedAt)
  const updatedAt = finiteTimestamp(entry.updatedAt, lastMessageAt ?? lastUsedAt)
  const workspaceKind = normalizeWorkspaceKind(entry.workspaceKind)
  const projectId = nonEmptyString(entry.projectId)
  const projectPath = nonEmptyString(entry.projectPath)
  const projectLabel = nonEmptyString(entry.projectLabel)
  const profileId = nonEmptyString(entry.profileId)
  const runtime = normalizeRuntime(entry.runtime)
  return {
    conversationId,
    sessionId,
    scopeId,
    persistenceRootPath,
    label: nonEmptyString(entry.label) ?? DEFAULT_CHAT_LABEL,
    preview: nonEmptyString(entry.preview) ?? '',
    createdAt,
    updatedAt: Math.max(updatedAt, lastUsedAt, lastMessageAt ?? 0),
    lastUsedAt,
    ...(lastMessageAt ? { lastMessageAt } : {}),
    workspaceKind,
    ...(projectId ? { projectId } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(projectLabel ? { projectLabel } : {}),
    ...(profileId ? { profileId } : {}),
    archived: entry.archived === true,
    ...(runtime ? { runtime } : {}),
  }
}

type HistorySaveTouch = {
  scopeId: string
  sessionId: string
  persistenceRootPath: string
  updatedAt: number
}

export class SqliteChatConversationIndexStore {
  private readonly db: AgentChatDatabase
  private readonly upsertConversation: StatementLike
  private readonly touchConversation: StatementLike
  private readonly selectRecent: StatementLike
  private readonly selectByConversationId: StatementLike
  private readonly selectByConversationIds: StatementLike
  private readonly refreshCachedConversation: StatementLike
  private readonly writeManyTransaction: (
    entries: BrowserShellChatConversationIndexEntry[], backfillRuntime: boolean, cachedProfileId: string | undefined,
  ) => void

  constructor(db: AgentChatDatabase = openAgentChatDatabase()) {
    this.db = db
    ensureAgentChatSchema(this.db)
    this.upsertConversation = this.db.prepare(`
      INSERT INTO chat_conversations (
        conversation_id,
        session_id,
        scope_id,
        persistence_root_path,
        label,
        preview,
        created_at,
        updated_at,
        last_used_at,
        last_message_at,
        workspace_kind,
        project_id,
        project_path,
        project_label,
        profile_id,
        runtime_json,
        archived
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        session_id = excluded.session_id,
        scope_id = excluded.scope_id,
        persistence_root_path = excluded.persistence_root_path,
        label = excluded.label,
        preview = CASE
          WHEN excluded.preview <> '' THEN excluded.preview
          ELSE chat_conversations.preview
        END,
        created_at = CASE
          WHEN chat_conversations.last_message_at IS NOT NULL AND excluded.last_message_at IS NULL
            THEN chat_conversations.created_at
          WHEN chat_conversations.last_message_at IS NULL AND excluded.last_message_at IS NOT NULL
            THEN excluded.created_at
          ELSE MIN(chat_conversations.created_at, excluded.created_at)
        END,
        updated_at = MAX(chat_conversations.updated_at, excluded.updated_at),
        last_used_at = MAX(chat_conversations.last_used_at, excluded.last_used_at),
        last_message_at = CASE
          WHEN excluded.last_message_at IS NULL THEN chat_conversations.last_message_at
          WHEN chat_conversations.last_message_at IS NULL THEN excluded.last_message_at
          ELSE MAX(chat_conversations.last_message_at, excluded.last_message_at)
        END,
        workspace_kind = CASE
          WHEN excluded.workspace_kind <> 'unknown' THEN excluded.workspace_kind
          ELSE chat_conversations.workspace_kind
        END,
        project_id = excluded.project_id,
        project_path = excluded.project_path,
        project_label = excluded.project_label,
        profile_id = COALESCE(excluded.profile_id, chat_conversations.profile_id),
        runtime_json = CASE
          WHEN ? = 1 THEN COALESCE(chat_conversations.runtime_json, excluded.runtime_json)
          ELSE COALESCE(excluded.runtime_json, chat_conversations.runtime_json)
        END,
        -- Only ever promote to archived; never demote. The renderer sync path
        -- always sends archived=0, so assigning excluded.archived directly
        -- would silently un-archive rows archived through any other path.
        archived = MAX(chat_conversations.archived, excluded.archived)
    `)
    this.touchConversation = this.db.prepare(`
      INSERT INTO chat_conversations (
        conversation_id,
        session_id,
        scope_id,
        persistence_root_path,
        label,
        preview,
        created_at,
        updated_at,
        last_used_at,
        last_message_at,
        workspace_kind,
        archived
      )
      VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, 0)
      ON CONFLICT(conversation_id) DO UPDATE SET
        session_id = excluded.session_id,
        scope_id = excluded.scope_id,
        persistence_root_path = excluded.persistence_root_path,
        created_at = CASE
          WHEN chat_conversations.last_message_at IS NULL THEN excluded.created_at
          ELSE MIN(chat_conversations.created_at, excluded.created_at)
        END,
        updated_at = MAX(chat_conversations.updated_at, excluded.updated_at),
        last_used_at = MAX(chat_conversations.last_used_at, excluded.last_used_at),
        last_message_at = CASE
          WHEN chat_conversations.last_message_at IS NULL THEN excluded.last_message_at
          ELSE MAX(chat_conversations.last_message_at, excluded.last_message_at)
        END,
        workspace_kind = CASE
          WHEN chat_conversations.workspace_kind = 'unknown' THEN excluded.workspace_kind
          ELSE chat_conversations.workspace_kind
        END
    `)
    this.selectRecent = this.db.prepare(`
      SELECT
        conversation_id,
        session_id,
        scope_id,
        persistence_root_path,
        label,
        preview,
        created_at,
        updated_at,
        last_used_at,
        last_message_at,
        workspace_kind,
        project_id,
        project_path,
        project_label,
        profile_id,
        runtime_json,
        ${LAST_TURN_RUNTIME},
        archived
      FROM chat_conversations
      WHERE archived = 0 AND last_message_at IS NOT NULL
      ORDER BY updated_at DESC, conversation_id DESC
      LIMIT ?
    `)
    this.selectByConversationId = this.db.prepare(`
      SELECT
        conversation_id,
        session_id,
        scope_id,
        persistence_root_path,
        label,
        preview,
        created_at,
        updated_at,
        last_used_at,
        last_message_at,
        workspace_kind,
        project_id,
        project_path,
        project_label,
        profile_id,
        runtime_json,
        ${LAST_TURN_RUNTIME},
        archived
      FROM chat_conversations
      WHERE conversation_id = ?
    `)
    this.selectByConversationIds = this.db.prepare(`
      SELECT conversation_id, session_id, scope_id, persistence_root_path,
        label, created_at, updated_at, last_used_at, last_message_at,
        workspace_kind, project_id, project_path, project_label, profile_id,
        runtime_json, ${LAST_TURN_RUNTIME}, archived
      FROM chat_conversations
      WHERE conversation_id IN (SELECT value FROM json_each(?))
        AND (profile_id = ? OR (profile_id IS NULL AND substr(scope_id, 1, length(?)) = ?))
    `)
    // A restored host may refresh activity/runtime, but cannot replay a rename,
    // ownership transfer, archive state or a deleted row from its checkpoint.
    // RETURNING distinguishes a refused identity from an acknowledged save.
    this.refreshCachedConversation = this.db.prepare(`
      UPDATE chat_conversations SET
        runtime_json = CASE WHEN ? = 1 THEN COALESCE(runtime_json, ?)
          ELSE COALESCE(?, runtime_json) END,
        last_used_at = MAX(last_used_at, ?),
        last_message_at = CASE WHEN ? IS NULL THEN last_message_at
          WHEN last_message_at IS NULL THEN ? ELSE MAX(last_message_at, ?) END,
        updated_at = MAX(updated_at, ?)
      WHERE conversation_id = ? AND scope_id = ? AND persistence_root_path = ?
        AND (profile_id = ? OR (profile_id IS NULL AND substr(scope_id, 1, length(?)) = ?))
      RETURNING conversation_id
    `)
    this.writeManyTransaction = this.db.transaction((entries: unknown, backfillRuntime: unknown, cachedProfileId: unknown) => {
      for (const entry of entries as BrowserShellChatConversationIndexEntry[]) {
        this.writeOne(entry, backfillRuntime === true, typeof cachedProfileId === 'string' ? cachedProfileId : undefined)
      }
    }) as typeof this.writeManyTransaction
  }

  upsertMany(request: ChatConversationsUpsertRequest): void {
    const cachedProfileId = request.cachedMetadata === true ? nonEmptyString(request.cachedMetadataProfileId) : undefined
    if (request.cachedMetadata === true && !cachedProfileId) throw new Error('Cached conversation metadata requires profile ownership')
    const entries = (Array.isArray(request.conversations) ? request.conversations : [])
      .map(normalizeIndexEntry)
      .filter((entry): entry is BrowserShellChatConversationIndexEntry => entry !== null)
    if (entries.length === 0) return
    this.writeManyTransaction(entries, request.backfillRuntime === true, cachedProfileId)
  }

  getByConversationId(conversationId: string): BrowserShellChatConversationIndexEntry | null {
    const normalized = nonEmptyString(conversationId)
    if (!normalized) return null
    const row = this.selectByConversationId.get(normalized) as Record<string, unknown> | undefined
    if (!row) return null
    const entry = toIndexEntry(row)
    return entry.conversationId && entry.scopeId ? entry : null
  }

  /** One SQLite statement gives one read snapshot, including archived and empty
   * conversations. Restore must not use the recent-menu limit or load transcript
   * previews. Legacy project rows without profile ownership are not recoverable
   * through this profile-scoped API. */
  getByConversationIds(request: ChatConversationsLookupRequest): BrowserShellChatConversationIndexEntry[] {
    const { profileId, conversationIds } = parseChatConversationsLookupRequest(request)
    if (!conversationIds.length) return []
    const prefix = `no-project:${profileId}:`
    const rows = this.selectByConversationIds.all(JSON.stringify(conversationIds), profileId, prefix, prefix)
    const byId = new Map(rows.map(row => {
      const entry = toIndexEntry(row as Record<string, unknown>)
      return [entry.conversationId, entry] as const
    }))
    return conversationIds.flatMap(id => {
      const entry = byId.get(id)
      return entry?.scopeId ? [entry] : []
    })
  }

  listRecent(limit = MAX_RECENT_CHAT_CONVERSATIONS): BrowserShellChatConversationIndexEntry[] {
    const normalizedLimit = Math.max(1, Math.min(MAX_RECENT_CHAT_CONVERSATIONS, Math.floor(limit)))
    return this.selectRecent
      .all(normalizedLimit)
      .map((row) => toIndexEntry(row as Record<string, unknown>))
      .filter((entry) => entry.conversationId && entry.scopeId && entry.persistenceRootPath)
  }

  touchFromHistorySave(touch: HistorySaveTouch): void {
    const sessionId = nonEmptyString(touch.sessionId)
    const scopeId = nonEmptyString(touch.scopeId)
    if (!sessionId || !scopeId) return
    const persistenceRootPath = nonEmptyString(touch.persistenceRootPath) ?? scopeId
    const updatedAt = finiteTimestamp(touch.updatedAt, Date.now())
    this.touchConversation.run(
      sessionId,
      sessionId,
      scopeId,
      persistenceRootPath,
      DEFAULT_CHAT_LABEL,
      updatedAt,
      updatedAt,
      updatedAt,
      updatedAt,
      workspaceKindForScope(scopeId),
    )
  }

  private writeOne(entry: BrowserShellChatConversationIndexEntry, backfillRuntime: boolean, cachedProfileId: string | undefined): void {
    if (cachedProfileId) {
      const runtime = entry.runtime ? JSON.stringify(entry.runtime) : null
      const prefix = `no-project:${cachedProfileId}:`
      const result = this.refreshCachedConversation.get(backfillRuntime ? 1 : 0, runtime, runtime,
        entry.lastUsedAt, entry.lastMessageAt ?? null, entry.lastMessageAt ?? null, entry.lastMessageAt ?? null,
        entry.updatedAt, entry.conversationId, entry.scopeId, entry.persistenceRootPath, cachedProfileId, prefix, prefix)
      if (!result) throw new Error('Cached conversation metadata ownership changed')
      return
    }
    this.upsertConversation.run(
      entry.conversationId,
      entry.sessionId,
      entry.scopeId,
      entry.persistenceRootPath,
      entry.label,
      entry.preview ?? '',
      entry.createdAt,
      entry.updatedAt,
      entry.lastUsedAt,
      entry.lastMessageAt ?? null,
      entry.workspaceKind,
      entry.projectId ?? null,
      entry.projectPath ?? null,
      entry.projectLabel ?? null,
      entry.profileId ?? null,
      entry.runtime ? JSON.stringify(entry.runtime) : null,
      entry.archived === true ? 1 : 0,
      backfillRuntime ? 1 : 0,
    )
  }
}

let defaultChatConversationIndexStore: SqliteChatConversationIndexStore | null = null

export function getChatConversationIndexStore(): SqliteChatConversationIndexStore {
  defaultChatConversationIndexStore ??= new SqliteChatConversationIndexStore()
  return defaultChatConversationIndexStore
}
