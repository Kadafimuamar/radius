import { createHash } from 'node:crypto'

import {
  ensureAgentChatSchema,
  openAgentChatDatabase,
  type AgentChatDatabase,
  type StatementLike,
} from './chat-sqlite.ts'
import { SqliteChatConversationIndexStore } from './chat-conversation-index.ts'
import { restorationAssistantTextHash } from './chat-turn-restoration-layout.ts'
import { prepareChatTurnRestorationLayouts } from './chat-turn-restoration-preload.ts'
import { recoverChatHistoryReplies } from './chat-history-recovery.ts'

export interface SqliteChatHistoryState {
  updatedAt: number
}

export interface SqliteChatHistoryMessage {
  id?: unknown
  role?: unknown
  [key: string]: unknown
}

export interface SqlitePersistedChatSession {
  messages: SqliteChatHistoryMessage[]
  openingTail?: true
  persistence?: SqliteChatHistoryState
}

export interface SqliteChatHistoryLoadRequest {
  opening?: boolean
  scopeId: string
  sessionId: string
  persistenceRootPath?: string
}

export interface SqliteChatHistorySaveRequest extends SqliteChatHistoryLoadRequest {
  state: SqlitePersistedChatSession
}

const historySaveQueues = new Map<string, Promise<void>>()
const CHAT_HISTORY_MAX_DEPTH = 12
const CHAT_HISTORY_MAX_ARRAY_ITEMS = 500
const CHAT_HISTORY_MAX_OBJECT_KEYS = 200
const CHAT_HISTORY_MAX_STRING_CHARS = 200_000
const CHAT_HISTORY_MAX_MESSAGE_JSON_CHARS = 1_000_000

interface ChatHistoryKey {
  scopeId: string
  sessionId: string
  persistenceRootPath: string
  scopeHash: string
  sessionHash: string
}

type ChatHistoryJson =
  | string
  | number
  | boolean
  | null
  | ChatHistoryJson[]
  | { [key: string]: ChatHistoryJson }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function truncateHistoryString(value: string): string {
  if (value.length <= CHAT_HISTORY_MAX_STRING_CHARS) return value
  return `${value.slice(0, CHAT_HISTORY_MAX_STRING_CHARS)}\n... truncated ${value.length - CHAT_HISTORY_MAX_STRING_CHARS} chars for chat history ...`
}

function sanitizeHistoryJsonValue(
  value: unknown,
  seen: WeakSet<object>,
  depth = 0,
): ChatHistoryJson | undefined {
  if (value === null) return null
  if (typeof value === 'string') return truncateHistoryString(value)
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return undefined
  if (depth >= CHAT_HISTORY_MAX_DEPTH) return '[truncated: max chat history depth reached]'

  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    const output: ChatHistoryJson[] = []
    const limit = Math.min(value.length, CHAT_HISTORY_MAX_ARRAY_ITEMS)
    for (let index = 0; index < limit; index++) {
      output.push(sanitizeHistoryJsonValue(value[index], seen, depth + 1) ?? null)
    }
    if (value.length > limit) {
      output.push(`[truncated: ${value.length - limit} array items omitted from chat history]`)
    }
    seen.delete(value)
    return output
  }

  if (!isRecord(value)) return String(value)
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  const output: Record<string, ChatHistoryJson> = {}
  const entries = Object.entries(value)
  const limit = Math.min(entries.length, CHAT_HISTORY_MAX_OBJECT_KEYS)
  for (let index = 0; index < limit; index++) {
    const [key, current] = entries[index]
    const sanitized = sanitizeHistoryJsonValue(current, seen, depth + 1)
    if (sanitized !== undefined) output[key] = sanitized
  }
  if (entries.length > limit) {
    output.__chatHistoryTruncatedKeys = `${entries.length - limit} object keys omitted from chat history`
  }
  seen.delete(value)
  return output
}

function fallbackHistoryMessage(message: SqliteChatHistoryMessage, reason: string): SqliteChatHistoryMessage {
  return {
    ...(typeof message.id === 'string' ? { id: message.id } : {}),
    role: typeof message.role === 'string' ? message.role : 'assistant',
    parts: [{
      type: 'text',
      text: `A chat history message was too large or malformed to persist verbatim. ${reason}`,
    }],
  }
}

function stringifyHistoryMessage(message: SqliteChatHistoryMessage): string {
  try {
    const sanitized = sanitizeHistoryJsonValue(withoutRestorationLayout(message), new WeakSet<object>())
    const json = JSON.stringify(isRecord(sanitized) ? sanitized : fallbackHistoryMessage(message, 'The message was not an object.'))
    if (typeof json === 'string' && json.length <= CHAT_HISTORY_MAX_MESSAGE_JSON_CHARS) return json
    return JSON.stringify(fallbackHistoryMessage(message, `Serialized length exceeded ${CHAT_HISTORY_MAX_MESSAGE_JSON_CHARS} chars.`))
  } catch (error) {
    return JSON.stringify(fallbackHistoryMessage(message, error instanceof Error ? error.message : String(error)))
  }
}

function withoutRestorationLayout(message: SqliteChatHistoryMessage): SqliteChatHistoryMessage {
  if (!isRecord(message.metadata) || !('restoredTurnLayout' in message.metadata)) return message
  const metadata = { ...message.metadata }
  delete metadata.restoredTurnLayout
  return { ...message, metadata }
}

function emptyChatHistory(): SqlitePersistedChatSession {
  return {
    messages: [],
    persistence: { updatedAt: 0 },
  }
}

function hashPart(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24)
}

function historyKey(request: SqliteChatHistoryLoadRequest): ChatHistoryKey {
  const persistenceRootPath = request.persistenceRootPath?.trim() || request.scopeId
  return {
    scopeId: request.scopeId,
    sessionId: request.sessionId,
    persistenceRootPath,
    scopeHash: hashPart(persistenceRootPath),
    sessionHash: hashPart(request.sessionId),
  }
}

function normalizeChatHistory(value: unknown, fallbackUpdatedAt = 0): SqlitePersistedChatSession {
  const parsed = value as Partial<SqlitePersistedChatSession> | undefined
  const updatedAt = typeof parsed?.persistence?.updatedAt === 'number' && parsed.persistence.updatedAt > 0
    ? parsed.persistence.updatedAt
    : fallbackUpdatedAt
  return {
    messages: Array.isArray(parsed?.messages) ? parsed.messages : [],
    persistence: { updatedAt },
  }
}

function hasSentUserMessage(messages: readonly SqliteChatHistoryMessage[]): boolean {
  return messages.some((message) => message.role === 'user')
}

function parsePersistedMessage(raw: string, source: string): SqliteChatHistoryMessage {
  try {
    return JSON.parse(raw) as SqliteChatHistoryMessage
  } catch (error) {
    throw new Error(`Invalid chat message JSON in ${source}`, { cause: error })
  }
}

function queueKey(key: ChatHistoryKey): string {
  return `${key.scopeHash}:${key.sessionHash}`
}

function enqueueHistorySave(key: ChatHistoryKey, task: () => Promise<void>): Promise<void> {
  const id = queueKey(key)
  const previous = historySaveQueues.get(id) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(task)
  historySaveQueues.set(id, next)
  next.then(
    () => {
      if (historySaveQueues.get(id) === next) historySaveQueues.delete(id)
    },
    () => {
      if (historySaveQueues.get(id) === next) historySaveQueues.delete(id)
    },
  )
  return next
}

export class SqliteChatHistoryStore {
  private readonly db: AgentChatDatabase
  private readonly conversationIndex: SqliteChatConversationIndexStore
  private readonly selectSession: StatementLike
  private readonly selectMessages: StatementLike
  private readonly selectMessagesJsonSize: StatementLike
  private readonly upsertSession: StatementLike
  private readonly deleteMessages: StatementLike
  private readonly insertMessage: StatementLike
  private readonly writeTransaction: (key: ChatHistoryKey, state: SqlitePersistedChatSession) => void

  constructor(
    db: AgentChatDatabase = openAgentChatDatabase(),
    conversationIndex = new SqliteChatConversationIndexStore(db),
  ) {
    this.db = db
    this.conversationIndex = conversationIndex
    ensureAgentChatSchema(this.db)
    this.selectSession = this.db.prepare(`
      SELECT updated_at FROM chat_sessions
      WHERE scope_hash = ? AND session_hash = ?
    `)
    this.selectMessages = this.db.prepare(`
      SELECT message_json FROM chat_messages
      WHERE scope_hash = ? AND session_hash = ?
      ORDER BY ordinal ASC
    `)
    this.selectMessagesJsonSize = this.db.prepare(`
      SELECT SUM(octet_length(message_json)) AS total_chars FROM chat_messages
      WHERE scope_hash = ? AND session_hash = ?
    `)
    this.upsertSession = this.db.prepare(`
      INSERT INTO chat_sessions (
        scope_hash,
        session_hash,
        scope_id,
        session_id,
        persistence_root_path,
        updated_at,
        created_at,
        memory_mode
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, 'enabled')
      ON CONFLICT(scope_hash, session_hash) DO UPDATE SET
        scope_id = excluded.scope_id,
        session_id = excluded.session_id,
        persistence_root_path = excluded.persistence_root_path,
        updated_at = excluded.updated_at
    `)
    this.deleteMessages = this.db.prepare(`
      DELETE FROM chat_messages
      WHERE scope_hash = ? AND session_hash = ?
    `)
    this.insertMessage = this.db.prepare(`
      INSERT INTO chat_messages (
        scope_hash,
        session_hash,
        ordinal,
        message_id,
        role,
        message_json
      )
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    this.writeTransaction = this.db.transaction((key: unknown, state: unknown) => {
      this.writeHistory(key as ChatHistoryKey, state as SqlitePersistedChatSession)
    }) as (key: ChatHistoryKey, state: SqlitePersistedChatSession) => void
  }

  /**
   * Total serialized size (UTF-8 bytes) of a session's persisted messages,
   * without reading them: octet_length() is answered from each record header.
   * Used as a cheap token estimate (size/4) by the stale-resume advisor.
   */
  estimateSessionJsonChars(request: SqliteChatHistoryLoadRequest): number {
    const key = historyKey(request)
    const row = this.selectMessagesJsonSize.get(key.scopeHash, key.sessionHash) as
      | { total_chars: number | null }
      | undefined
    const total = Number(row?.total_chars)
    return Number.isFinite(total) && total > 0 ? total : 0
  }

  async load(request: SqliteChatHistoryLoadRequest): Promise<SqlitePersistedChatSession> {
    const key = historyKey(request)
    const session = this.selectSession.get(key.scopeHash, key.sessionHash) as { updated_at: number } | undefined
    if (!session) return emptyChatHistory()

    // Seek backwards through the ordinal index. Never start midway through
    // a turn or infer a reply when a journal may own its current projection.
    if (request.opening && !this.db.prepare('SELECT 1 FROM turns WHERE conversation_id = ? LIMIT 1').get(request.sessionId)) {
      const rows = this.db.prepare(`SELECT message_json FROM chat_messages
        WHERE scope_hash = ? AND session_hash = ? ORDER BY ordinal DESC LIMIT 65`)
        .all(key.scopeHash, key.sessionHash)
      if (rows.length === 65) {
        const tail = rows.slice(0, 64).reverse().map((row, index) =>
          withoutRestorationLayout(parsePersistedMessage(String((row as { message_json: string }).message_json), `opening row ${index}`)))
        const start = tail.findIndex(message => message.role === 'user' && isRecord(message.metadata)
          && message.metadata.delivery !== 'steer' && Number.isSafeInteger(message.metadata.activeTurnIndex))
        if (start >= 0 && start < tail.length / 2) {
          return { openingTail: true, messages: tail.slice(start), persistence: { updatedAt: session.updated_at } }
        }
      }
    }
    const savedMessages = this.selectMessages
      .all(key.scopeHash, key.sessionHash)
      .map((row, index) => {
        const messageJson = String((row as { message_json: string }).message_json)
        return withoutRestorationLayout(parsePersistedMessage(messageJson, `SQLite chat_messages row ${index}`))
      })
    const messages = recoverChatHistoryReplies(this.db, request.sessionId, savedMessages)
    const layouts = await prepareChatTurnRestorationLayouts(this.db, request.sessionId)
    let turnIndex = -1
    let nextTurnIndex = 0
    const finalAssistantByTurn = new Map<number, SqliteChatHistoryMessage>()
    for (const message of messages) {
      const metadata = isRecord(message.metadata) ? message.metadata : {}
      if (message.role === 'user' && metadata.delivery !== 'steer') {
        const stampedIndex = metadata.activeTurnIndex
        turnIndex = typeof stampedIndex === 'number' && Number.isInteger(stampedIndex) && stampedIndex >= 0
          ? stampedIndex : nextTurnIndex
        nextTurnIndex = Math.max(nextTurnIndex, turnIndex + 1)
      }
      if (message.role === 'assistant' && turnIndex >= 0) finalAssistantByTurn.set(turnIndex, message)
    }
    // A history-only import has no journal to project. Its saved answers
    // are authoritative, just like answers over the projection limit.
    // An absent layout alone could instead mean a retry or a running turn.
    const historyOnly = layouts.size === 0 && finalAssistantByTurn.size > 0 &&
      !this.db.prepare('SELECT 1 FROM turns WHERE conversation_id = ? LIMIT 1').get(request.sessionId)
    for (const [index, message] of finalAssistantByTurn) {
      const savedId = isRecord(message.metadata) ? message.metadata.turnId : undefined
      const layout = layouts.get(index) ?? (historyOnly && typeof savedId === 'string' && savedId
        ? { turnId: savedId, revision: `${savedId}:history`, projectionUnavailable: true }
        : undefined)
      if (!layout) continue
      if ('projectionUnavailable' in layout) {
        if (isRecord(message.metadata) && message.metadata.turnId === layout.turnId) {
          message.metadata = { ...message.metadata, restoredTurnLayout: layout }
        }
        continue
      }
      const parts = Array.isArray(message.parts) ? message.parts : []
      const finalText = [...parts].reverse().find((part) => isRecord(part)
        && part.type === 'text' && typeof part.text === 'string' && part.text.trim())?.text
      // A replaced/retried turn must never lend geometry to an older durable reply.
      if (typeof finalText !== 'string') continue
      const matchesAssistant = layout.assistantTextHash
        ? restorationAssistantTextHash(finalText) === layout.assistantTextHash
        : finalText.trim() === layout.source.finalAssistantBlocks.at(-1)?.trim()
      if (!matchesAssistant) continue
      message.metadata = {
        ...(isRecord(message.metadata) ? message.metadata : {}), restoredTurnLayout: layout,
      }
    }
    return {
      messages,
      persistence: { updatedAt: session.updated_at },
    }
  }

  async save(request: SqliteChatHistorySaveRequest): Promise<void> {
    const key = historyKey(request)
    const normalized = normalizeChatHistory({
      messages: request.state.messages,
      persistence: request.state.persistence ?? { updatedAt: Date.now() },
    }, Date.now())
    if (normalized.messages.length === 0) return
    await enqueueHistorySave(key, async () => {
      this.writeTransaction(key, normalized)
    })
  }

  private writeHistory(
    key: ChatHistoryKey,
    state: SqlitePersistedChatSession,
  ): void {
    this.upsertSession.run(
      key.scopeHash,
      key.sessionHash,
      key.scopeId,
      key.sessionId,
      key.persistenceRootPath,
      state.persistence?.updatedAt ?? Date.now(),
      Date.now(),
    )
    this.deleteMessages.run(key.scopeHash, key.sessionHash)
    state.messages.forEach((message, index) => {
      this.insertMessage.run(
        key.scopeHash,
        key.sessionHash,
        index,
        typeof message.id === 'string' ? message.id : null,
        typeof message.role === 'string' ? message.role : null,
        stringifyHistoryMessage(message),
      )
    })
    if (hasSentUserMessage(state.messages)) {
      this.conversationIndex.touchFromHistorySave({
        scopeId: key.scopeId,
        sessionId: key.sessionId,
        persistenceRootPath: key.persistenceRootPath,
        updatedAt: state.persistence?.updatedAt ?? Date.now(),
      })
    }
  }
}
