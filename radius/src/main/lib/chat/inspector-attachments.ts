import type { InspectorAttachment, InspectorAttachmentKind } from '@shared/chat/inspector'
import type { AgentChatDatabase } from './chat-sqlite'

export type InspectorPreferences = { primary: string | null; dismissed: string[] }
export type InspectorOwedChange = { owe?: InspectorAttachment; cancel?: InspectorAttachment }
export type InspectorAttachmentState = {
  attachments: InspectorAttachment[]
  preferences: InspectorPreferences
  syncedThread: string | null
  owedRemovals: { kind: InspectorAttachmentKind; key: string }[]
}

/** Conversation-owned recovery copy, also staging references before a native thread exists. */
export class InspectorAttachmentStore {
  constructor(private readonly db: AgentChatDatabase) {
    db.exec(`CREATE TABLE IF NOT EXISTS chat_inspector_attachments (
      conversation_id TEXT NOT NULL, kind TEXT NOT NULL, identity_key TEXT NOT NULL,
      payload TEXT NOT NULL, PRIMARY KEY(conversation_id, kind, identity_key));
      CREATE TABLE IF NOT EXISTS chat_inspector_preferences (
      conversation_id TEXT PRIMARY KEY, primary_pr TEXT, dismissed TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE IF NOT EXISTS chat_inspector_attachment_threads (
      conversation_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_inspector_attachment_removals (
      conversation_id TEXT NOT NULL, kind TEXT NOT NULL, identity_key TEXT NOT NULL,
      PRIMARY KEY(conversation_id, kind, identity_key));`)
  }
  readState(conversationId: string): InspectorAttachmentState {
    return this.db.transaction(() => ({
      attachments: this.list(conversationId),
      preferences: this.preferences(conversationId),
      syncedThread: this.syncedThread(conversationId),
      owedRemovals: this.owedRemovals(conversationId),
    }))()
  }
  list(conversationId: string): InspectorAttachment[] {
    return (this.db.prepare('SELECT payload FROM chat_inspector_attachments WHERE conversation_id = ?').all(conversationId) as { payload: string }[])
      .flatMap(row => { try { return [JSON.parse(row.payload) as InspectorAttachment] } catch { return [] } })
  }
  add(conversationId: string, attachment: InspectorAttachment): void {
    this.db.prepare('INSERT OR IGNORE INTO chat_inspector_attachments VALUES (?, ?, ?, ?)')
      .run(conversationId, attachment.kind, attachment.key, JSON.stringify(attachment))
  }
  syncedThread(conversationId: string): string | null {
    const row = this.db.prepare('SELECT thread_id FROM chat_inspector_attachment_threads WHERE conversation_id = ?').get(conversationId) as { thread_id: string } | undefined
    return row?.thread_id ?? null
  }
  /** Removals made while the native thread was out of reach, still to be made there. */
  owedRemovals(conversationId: string): { kind: InspectorAttachmentKind; key: string }[] {
    return (this.db.prepare('SELECT kind, identity_key AS key FROM chat_inspector_attachment_removals WHERE conversation_id = ?').all(conversationId) as { kind: InspectorAttachmentKind; key: string }[])
      .map(row => ({ kind: row.kind, key: row.key }))
  }
  /**
   * The list, its thread marker and the owed removals change in one write, so
   * an interrupted save cannot leave a removal owed for an attachment that is
   * back, or an attachment gone with nothing owed. By default the owed
   * removals are cleared: they are settled, or void, once the copy matches a
   * native thread. While the thread is away, `owed` keeps them and records
   * the one removal (`owe`) or re-attachment (`cancel`) this save makes.
   */
  saveSnapshot(conversationId: string, attachments: InspectorAttachment[], threadId: string | null,
    owed?: InspectorOwedChange): void {
    this.db.transaction(() => {
      if (!owed) this.db.prepare('DELETE FROM chat_inspector_attachment_removals WHERE conversation_id = ?').run(conversationId)
      if (owed?.owe) this.db.prepare('INSERT OR IGNORE INTO chat_inspector_attachment_removals VALUES (?, ?, ?)').run(conversationId, owed.owe.kind, owed.owe.key)
      if (owed?.cancel) this.db.prepare('DELETE FROM chat_inspector_attachment_removals WHERE conversation_id = ? AND kind = ? AND identity_key = ?').run(conversationId, owed.cancel.kind, owed.cancel.key)
      this.db.prepare('DELETE FROM chat_inspector_attachments WHERE conversation_id = ?').run(conversationId)
      for (const attachment of attachments) this.add(conversationId, attachment)
      if (threadId) this.db.prepare('INSERT INTO chat_inspector_attachment_threads VALUES (?, ?) ON CONFLICT(conversation_id) DO UPDATE SET thread_id=excluded.thread_id').run(conversationId, threadId)
      else this.db.prepare('DELETE FROM chat_inspector_attachment_threads WHERE conversation_id = ?').run(conversationId)
    })()
  }
  preferences(conversationId: string): InspectorPreferences {
    const row = this.db.prepare('SELECT primary_pr, dismissed FROM chat_inspector_preferences WHERE conversation_id = ?').get(conversationId) as { primary_pr: string | null; dismissed: string } | undefined
    return row ? { primary: row.primary_pr, dismissed: JSON.parse(row.dismissed) } : { primary: null, dismissed: [] }
  }
  setPreferences(conversationId: string, primary: string | null, dismissed: string[]): void {
    this.db.prepare('INSERT INTO chat_inspector_preferences VALUES (?, ?, ?) ON CONFLICT(conversation_id) DO UPDATE SET primary_pr=excluded.primary_pr, dismissed=excluded.dismissed')
      .run(conversationId, primary, JSON.stringify(dismissed))
  }
  deleteConversation(conversationId: string): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM chat_inspector_attachment_threads WHERE conversation_id = ?').run(conversationId)
      this.db.prepare('DELETE FROM chat_inspector_attachment_removals WHERE conversation_id = ?').run(conversationId)
      this.db.prepare('DELETE FROM chat_inspector_attachments WHERE conversation_id = ?').run(conversationId)
      this.db.prepare('DELETE FROM chat_inspector_preferences WHERE conversation_id = ?').run(conversationId)
    })()
  }
}
