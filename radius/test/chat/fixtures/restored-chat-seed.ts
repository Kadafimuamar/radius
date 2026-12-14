import { join } from 'node:path'
import { openAgentChatDatabase } from '../../../src/main/lib/chat/chat-sqlite.ts'
import { SqliteChatHistoryStore } from '../../../src/main/lib/chat/chat-history-store.ts'
import { SqliteChatConversationIndexStore } from '../../../src/main/lib/chat/chat-conversation-index.ts'
import { openChatTurnJournal } from '../../../src/main/lib/chat/chat-turn-journal.ts'

export const RESTORE_CHAT_ID = 'chat-restore-regression'
export const FIRST_ANSWER = 'Recovered first answer: the saved reply is intact.'
export const FINAL_ANSWER = 'Final answer after all four follow-ups.'
export const FOLLOW_UPS = ['Follow-up one', 'Follow-up two', 'Follow-up three', 'Follow-up four']

export async function seedRestoredChat(home: string) {
  const db = openAgentChatDatabase({ dbPath: join(home, 'state', 'agent-chat.sqlite') })
  const index = new SqliteChatConversationIndexStore(db)
  const journal = openChatTurnJournal({ db, blobDir: join(home, 'state', 'chat-blobs') })
  const scopeId = 'no-project:default:99'
  const now = Date.now() - 120_000
  const user = (turn: number) => ({ id: `user-${turn}`, role: 'user',
    parts: [{ type: 'text', text: `Restore question ${turn + 1}` }],
    metadata: { turnId: `restore-turn-${turn}`, activeTurnIndex: turn, createdAt: now + turn * 1000 } })
  await new SqliteChatHistoryStore(db, index).save({ scopeId, sessionId: RESTORE_CHAT_ID,
    persistenceRootPath: home, state: { messages: [user(0), user(1),
      { id: 'last-answer', role: 'assistant', parts: [{ type: 'text', text: FINAL_ANSWER }],
        metadata: { createdAt: now + 9000, turnId: 'restore-turn-1', runId: 'restore-run-1' } },
      ...FOLLOW_UPS.map((text, ordinal) => ({ id: `steer-${ordinal}`, role: 'user',
        parts: [{ type: 'text', text }], metadata: { delivery: 'steer', turnId: 'restore-turn-1', createdAt: now + 2000 + ordinal } })),
    ] } })
  index.upsertMany({ conversations: [{ conversationId: RESTORE_CHAT_ID, sessionId: RESTORE_CHAT_ID,
    scopeId, persistenceRootPath: home, label: 'Restored chat regression', profileId: 'default',
    createdAt: now, updatedAt: now + 10_000, lastUsedAt: now + 10_000, lastMessageAt: now + 10_000, workspaceKind: 'scratch',
    runtime: {
      status: 'conversation-scoped',
      selection: { provider: 'codex-bridge', model: 'codex-bridge/gpt-5.4', credentialSource: 'codex-config' },
    },
  }] })
  const insert = db.prepare('INSERT INTO events (turn_id, seq, event_id, kind, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)')
  for (let turn = 0; turn < 2; turn++) {
    const turnId = `restore-turn-${turn}`
    journal.createTurn({ id: turnId, conversationId: RESTORE_CHAT_ID, requestId: `restore-request-${turn}`,
      status: 'completed', model: 'fixture', activeTurnIndex: turn, createdAt: now + turn * 1000 })
    for (let seq = 1; seq <= 66; seq++) {
      const kind = seq === 66 ? 'message.completed' : 'tool.completed'
      const event = { protocol: 'radius.agent.event', version: 1, eventId: `${turnId}:${seq}`,
        conversationId: RESTORE_CHAT_ID, turnId, runId: `restore-run-${turn}`, source: 'codex', seq,
        createdAt: now + seq, kind, payload: seq === 66
          ? { itemId: `answer-${turn}`, phase: 'final_answer', text: turn === 0 ? FIRST_ANSWER : FINAL_ANSWER }
          : { toolId: `tool-${seq}`, toolName: 'exec_command', result: { output: 'x'.repeat(1024 * 1024) } } }
      insert.run(turnId, seq, event.eventId, kind, event.createdAt, JSON.stringify(event))
    }
  }
}

if (process.argv[2]) await seedRestoredChat(process.argv[2])
