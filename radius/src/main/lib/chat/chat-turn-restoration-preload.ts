import { CHAT_TURN_VIEWPORT_MAX_EVENT_COUNT, CHAT_TURN_VIEWPORT_MAX_PAYLOAD_BYTES } from '../../../shared/chat/contracts.ts'
import { openChatTurnJournal } from './chat-turn-journal.ts'
import type { AgentChatDatabase } from './chat-sqlite.ts'
import { CHAT_TURN_VIEWPORT_PROJECTION_SCHEMA_VERSION, ChatTurnViewportProjector } from './chat-turn-viewport-projection.ts'
import { loadChatTurnRestorationLayouts, type RestoredTurnLayout } from './chat-turn-restoration-layout.ts'

interface DurableReplyLayout {
  turnId: string
  revision: string
  projectionUnavailable: true
}

type OversizedTurns = Map<number, DurableReplyLayout>
const pendingByDatabase = new WeakMap<AgentChatDatabase, Map<string, Promise<OversizedTurns>>>()

/** Upgrade disposable legacy projections before the first history snapshot.
 * Bound the entire restore, not each turn, and yield through the journal visitor.
 */
async function rebuildLegacyLayouts(db: AgentChatDatabase, conversationId: string): Promise<OversizedTurns> {
  // Keep payload_json out of the sorter. GROUP BY over a join to events
  // materializes entire tool outputs before octet_length runs. Correlated
  // aggregates use the turn/sequence index and read only record headers.
  const candidates = db.prepare(`
    WITH recent AS (SELECT t.id, t.active_turn_index
    FROM turns t
    WHERE t.conversation_id = ? AND t.status != 'running'
      AND NOT EXISTS (SELECT 1 FROM turns newer WHERE newer.conversation_id = t.conversation_id
        AND newer.active_turn_index = t.active_turn_index
        AND (newer.created_at > t.created_at OR (newer.created_at = t.created_at AND newer.id > t.id)))
    ORDER BY t.active_turn_index DESC LIMIT 24),
    candidates AS (SELECT t.* FROM recent t LEFT JOIN turn_viewport_projections p ON p.turn_id = t.id
      WHERE p.turn_id IS NULL OR p.schema_version != ?)
    SELECT t.id, t.active_turn_index,
      (SELECT COUNT(*) FROM events WHERE turn_id = t.id) AS event_count,
      (SELECT COALESCE(MAX(seq), 0) FROM events WHERE turn_id = t.id) AS last_seq,
      (SELECT COALESCE(SUM(octet_length(payload_json)), 0) FROM events WHERE turn_id = t.id) AS payload_bytes
    FROM candidates t ORDER BY t.active_turn_index DESC
  `).all(conversationId, CHAT_TURN_VIEWPORT_PROJECTION_SCHEMA_VERSION) as Array<{
    id: string; active_turn_index: number; event_count: number; last_seq: number; payload_bytes: number
  }>
  const oversized: OversizedTurns = new Map()
  let journal: ReturnType<typeof openChatTurnJournal> | undefined
  let remainingEvents = CHAT_TURN_VIEWPORT_MAX_EVENT_COUNT
  let remainingBytes = CHAT_TURN_VIEWPORT_MAX_PAYLOAD_BYTES
  for (const candidate of candidates) {
    // A turn over the individual viewport limit will never get a rich row.
    // Do not confuse it with a turn that only exceeded the remaining budget.
    if (candidate.event_count > CHAT_TURN_VIEWPORT_MAX_EVENT_COUNT
      || candidate.payload_bytes > CHAT_TURN_VIEWPORT_MAX_PAYLOAD_BYTES) {
      oversized.set(candidate.active_turn_index, {
        turnId: candidate.id, projectionUnavailable: true,
        revision: `${candidate.id}:${candidate.event_count}:${candidate.last_seq}:durable`,
      })
      continue
    }
    if (candidate.event_count > remainingEvents || candidate.payload_bytes > remainingBytes) continue
    remainingEvents -= candidate.event_count
    remainingBytes -= candidate.payload_bytes
    const projector = new ChatTurnViewportProjector(candidate.active_turn_index)
    journal ??= openChatTurnJournal({ db })
    const visit = await journal.visitConversationTurnEventBatches(conversationId, candidate.active_turn_index, {
      maxEventCount: candidate.event_count, maxPayloadBytes: candidate.payload_bytes,
    }, batch => projector.applyBatch(batch))
    if (!visit?.admitted || visit.parseFailed || visit.turn.id !== candidate.id || visit.turn.status === 'running') continue
    if (visit.eventCount !== candidate.event_count || visit.lastEventSeq !== candidate.last_seq) continue
    journal.storeViewportProjection(
      candidate.id, CHAT_TURN_VIEWPORT_PROJECTION_SCHEMA_VERSION, JSON.stringify(projector.finish()), visit,
    )
  }
  return oversized
}

export async function prepareChatTurnRestorationLayouts(db: AgentChatDatabase, conversationId: string) {
  let pending = pendingByDatabase.get(db)
  if (!pending) {
    pending = new Map()
    pendingByDatabase.set(db, pending)
  }
  let preparation = pending.get(conversationId)
  if (!preparation) {
    preparation = rebuildLegacyLayouts(db, conversationId)
    pending.set(conversationId, preparation)
  }
  try {
    const oversized = await preparation
    const layouts = new Map<number, RestoredTurnLayout | DurableReplyLayout>(loadChatTurnRestorationLayouts(db, conversationId))
    if (!oversized.size) return layouts
    // A retry can replace the current turn while the journal visitor yields.
    const latest = db.prepare(`SELECT id FROM turns WHERE conversation_id = ? AND active_turn_index = ?
      ORDER BY created_at DESC, id DESC LIMIT 1`)
    for (const [index, fallback] of oversized) {
      const current = latest.get(conversationId, index) as { id: string } | undefined
      if (current?.id === fallback.turnId && !layouts.has(index)) layouts.set(index, fallback)
    }
    return layouts
  } finally {
    if (pending.get(conversationId) === preparation) pending.delete(conversationId)
  }
}
