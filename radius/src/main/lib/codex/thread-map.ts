import {
  ensureAgentChatSchema,
  openAgentChatDatabase,
  type AgentChatDatabase,
} from '@main/lib/chat/chat-sqlite.ts'

export interface CodexBridgeThreadRecord {
  conversationId: string
  codexThreadId: string
  createdAt: number
  updatedAt: number
}

export interface CodexThreadRecovery {
  sourceThreadId: string
  replacementThreadId: string | null
  seedMessageId: string | null
  reason: CodexContextRecoveryReason
}

export type CodexContextRecoveryReason = 'invalid-encrypted-content' | 'image-limit'

/**
 * Where a conversation's Codex thread runs when that is not this Mac, and the
 * history files a move needs. Harness bookkeeping, like the thread id: the
 * chat and its project know nothing about machines.
 */
export interface CodexThreadLocation {
  /** A name from `listRemoteHosts()`. */
  host: string
  /** The working directory on that Mac. */
  cwd: string
  /** The thread's history file on that Mac: what Codex there resumes from. */
  rolloutPath: string
  /** The thread's history file on this Mac, where it goes back to. */
  homeRolloutPath: string | null
}

export class CodexBridgeThreadStore {
  private readonly db: AgentChatDatabase

  constructor(db: AgentChatDatabase = openAgentChatDatabase()) {
    this.db = db
    ensureAgentChatSchema(this.db)
    // A missing row means the thread runs on this Mac.
    this.db.exec(`CREATE TABLE IF NOT EXISTS codex_bridge_thread_locations (
      conversation_id TEXT PRIMARY KEY, host TEXT NOT NULL, cwd TEXT NOT NULL,
      rollout_path TEXT NOT NULL, home_rollout_path TEXT, updated_at INTEGER NOT NULL
    )`)
  }

  getLocation(conversationId: string): CodexThreadLocation | null {
    const row = this.db.prepare(`
      SELECT host, cwd, rollout_path AS rolloutPath, home_rollout_path AS homeRolloutPath
      FROM codex_bridge_thread_locations WHERE conversation_id = ?
    `).get(conversationId) as { host?: unknown; cwd?: unknown; rolloutPath?: unknown; homeRolloutPath?: unknown } | undefined
    if (typeof row?.host !== 'string' || typeof row.cwd !== 'string' || typeof row.rolloutPath !== 'string') return null
    return {
      host: row.host,
      cwd: row.cwd,
      rolloutPath: row.rolloutPath,
      homeRolloutPath: typeof row.homeRolloutPath === 'string' && row.homeRolloutPath ? row.homeRolloutPath : null,
    }
  }

  setLocation(conversationId: string, location: CodexThreadLocation | null, now = Date.now()): void {
    if (location === null) {
      this.db.prepare('DELETE FROM codex_bridge_thread_locations WHERE conversation_id = ?').run(conversationId)
      return
    }
    this.db.prepare(`
      INSERT INTO codex_bridge_thread_locations (conversation_id, host, cwd, rollout_path, home_rollout_path, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET host = excluded.host, cwd = excluded.cwd,
        rollout_path = excluded.rollout_path, home_rollout_path = excluded.home_rollout_path, updated_at = excluded.updated_at
    `).run(conversationId, location.host, location.cwd, location.rolloutPath, location.homeRolloutPath, now)
  }

  getCodexThreadId(conversationId: string): string | null {
    const row = this.db.prepare(`
      SELECT codex_thread_id AS codexThreadId
      FROM codex_bridge_threads
      WHERE conversation_id = ?
    `).get(conversationId) as { codexThreadId?: unknown } | undefined
    return typeof row?.codexThreadId === 'string' && row.codexThreadId.trim()
      ? row.codexThreadId
      : null
  }

  setCodexThreadId(conversationId: string, codexThreadId: string, now = Date.now()): void {
    this.db.prepare(`
      INSERT INTO codex_bridge_threads (
        conversation_id,
        codex_thread_id,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        codex_thread_id = excluded.codex_thread_id,
        updated_at = excluded.updated_at
    `).run(conversationId, codexThreadId, now, now)
  }

  getRecovery(conversationId: string): CodexThreadRecovery | null {
    return this.db.prepare(`
      SELECT source_thread_id AS sourceThreadId, replacement_thread_id AS replacementThreadId,
        seed_message_id AS seedMessageId, reason FROM codex_bridge_thread_recoveries WHERE conversation_id = ?
    `).get(conversationId) as CodexThreadRecovery | undefined ?? null
  }

  getCodexHome(threadId: string): string | null {
    const row = this.db.prepare('SELECT home_path AS homePath FROM codex_bridge_thread_homes WHERE codex_thread_id = ?')
      .get(threadId) as { homePath: string } | undefined
    return row?.homePath ?? null
  }

  setCodexHome(threadId: string, homePath: string): void {
    this.db.prepare('INSERT INTO codex_bridge_thread_homes (codex_thread_id, home_path) VALUES (?, ?) ON CONFLICT(codex_thread_id) DO UPDATE SET home_path = excluded.home_path')
      .run(threadId, homePath)
  }

  markRejected(conversationId: string, threadId: string, reason: CodexContextRecoveryReason = 'invalid-encrypted-content'): void {
    // A late failure from an older run must not quarantine a newer mapping.
    this.db.prepare(`
      INSERT INTO codex_bridge_thread_recoveries (conversation_id, source_thread_id, reason)
      SELECT conversation_id, codex_thread_id, ? FROM codex_bridge_threads
      WHERE conversation_id = ? AND codex_thread_id = ?
      ON CONFLICT(conversation_id) DO UPDATE SET source_thread_id = excluded.source_thread_id,
        replacement_thread_id = NULL, seed_message_id = NULL, reason = excluded.reason
      WHERE codex_bridge_thread_recoveries.source_thread_id != excluded.source_thread_id
    `).run(reason, conversationId, threadId)
  }

  stageRecovery(conversationId: string, sourceThreadId: string, replacementThreadId: string, seedMessageId: string, expectedReplacementThreadId: string | null = null): boolean {
    const result = this.db.prepare(`
      UPDATE codex_bridge_thread_recoveries SET replacement_thread_id = ?, seed_message_id = ?
      WHERE conversation_id = ? AND source_thread_id = ? AND replacement_thread_id IS ?
      AND EXISTS (SELECT 1 FROM codex_bridge_threads WHERE conversation_id = ? AND codex_thread_id = ?)
    `).run(replacementThreadId, seedMessageId, conversationId, sourceThreadId, expectedReplacementThreadId, conversationId, sourceThreadId)
    return Number((result as { changes: number | bigint }).changes) === 1
  }

  commitRecovery(conversationId: string, replacementThreadId: string): boolean {
    if (this.getRecovery(conversationId)?.replacementThreadId !== replacementThreadId) return false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = this.db.prepare(`
        UPDATE codex_bridge_threads SET codex_thread_id = ?, updated_at = ?
        WHERE conversation_id = ? AND codex_thread_id = (
          SELECT source_thread_id FROM codex_bridge_thread_recoveries
          WHERE conversation_id = ? AND replacement_thread_id = ?
        )
      `).run(replacementThreadId, Date.now(), conversationId, conversationId, replacementThreadId)
      this.db.prepare(`
        DELETE FROM codex_bridge_thread_recoveries WHERE conversation_id = ? AND replacement_thread_id = ?
        AND EXISTS (SELECT 1 FROM codex_bridge_threads WHERE conversation_id = ? AND codex_thread_id = ?)
      `).run(conversationId, replacementThreadId, conversationId, replacementThreadId)
      this.db.exec('COMMIT')
      return Number((result as { changes: number | bigint }).changes) === 1
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}

let defaultStore: CodexBridgeThreadStore | null = null

export function getCodexBridgeThreadStore(): CodexBridgeThreadStore {
  defaultStore ??= new CodexBridgeThreadStore()
  return defaultStore
}

/** Harness bookkeeping, not execution. Selecting a fresh conversation's Mac
 * must not load the Codex runner or initialize an app-server. The store itself
 * is still opened only on demand. Existing threads retain their location. */
export function setInitialCodexLocation(conversationId: string, hostName: string | null, cwd?: string): boolean {
  const store = getCodexBridgeThreadStore()
  if (store.getCodexThreadId(conversationId)) return false
  store.setLocation(
    conversationId,
    hostName && cwd ? { host: hostName, cwd, rolloutPath: '', homeRolloutPath: null } : null,
  )
  return true
}
