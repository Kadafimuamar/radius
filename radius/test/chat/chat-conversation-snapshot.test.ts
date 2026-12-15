import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openAgentChatDatabase, type AgentChatDatabase } from '../../src/main/lib/chat/chat-sqlite'
import { SqliteChatConversationIndexStore } from '../../src/main/lib/chat/chat-conversation-index'
import { parseChatConversationsLookupRequest, type BrowserShellChatConversationIndexEntry } from '../../src/shared/chat/history-contracts'

function entry(id: string, profileId?: string): BrowserShellChatConversationIndexEntry {
  return { conversationId: id, sessionId: id, scopeId: `no-project:${profileId ?? 'a'}:${id}`,
    persistenceRootPath: id, label: id, createdAt: 1, updatedAt: 2, lastUsedAt: 2,
    workspaceKind: 'no-project', ...(profileId ? { profileId } : {}) }
}

test('restore request bounds reject malformed and excessive work without truncating identities', () => {
  assert.deepEqual(parseChatConversationsLookupRequest({ profileId: 'a', conversationIds: ['b', 'a', 'b'] }),
    { profileId: 'a', conversationIds: ['b', 'a'] })
  for (const conversationIds of [null, [null], [''], [' padded '], new Array(2), Array(4097).fill('a'), ['a'.repeat(65537)]]) {
    assert.throws(() => parseChatConversationsLookupRequest({ profileId: 'a', conversationIds }))
  }
  for (const value of [null, {}, { profileId: '', conversationIds: [] }, { profileId: 1, conversationIds: [] }]) {
    assert.throws(() => parseChatConversationsLookupRequest(value))
  }
})

test('one SQLite snapshot returns 500 scoped conversations without previews, per-id queries or recent-menu truncation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'radius-chat-snapshot-'))
  try {
    const db = openAgentChatDatabase({ dbPath: join(dir, 'chat.sqlite') })
    let reads = 0
    const measured: AgentChatDatabase = {
      exec: sql => db.exec(sql), transaction: fn => db.transaction(fn),
      prepare: sql => {
        const statement = db.prepare(sql)
        return { run: (...args) => statement.run(...args), get: (...args) => { reads++; return statement.get(...args) },
          all: (...args) => { reads++; return statement.all(...args) } }
      },
    }
    const index = new SqliteChatConversationIndexStore(measured)
    const entries = Array.from({ length: 500 }, (_, i) => ({ ...entry(`chat-${i}`, 'a'),
      preview: 'transcript preview must not cross restore IPC', archived: i === 1,
      runtime: { status: 'conversation-scoped' as const, selection: { model: `model-${i}` } } }))
    index.upsertMany({ conversations: [...entries, entry('foreign', 'b'), entry('legacy'),
      { ...entry('legacy-project'), scopeId: 'scope:project:/repo', workspaceKind: 'project' },
      { ...entry('lookalike'), scopeId: 'no-project:ab:lookalike' }] })
    const ids = entries.map(e => e.conversationId).reverse()
    const before = reads
    const result = index.getByConversationIds({ profileId: 'a', conversationIds: [...ids, ids[0], 'foreign', 'legacy', 'legacy-project', 'lookalike', 'missing'] })
    assert.equal(reads - before, 1, 'One read snapshot, not N indexed queries')
    assert.deepEqual(result.map(e => e.conversationId), [...ids, 'legacy'])
    assert.equal(result.find(e => e.conversationId === 'chat-1')?.archived, true)
    assert.equal(result[0].runtime?.selection.model, 'model-499')
    assert.equal(result.every(e => e.preview === ''), true)
    const count = reads
    assert.deepEqual(index.getByConversationIds({ profileId: 'a', conversationIds: [] }), [])
    assert.equal(reads, count, 'An empty snapshot needs no SQLite read')
    assert.throws(() => index.getByConversationIds({ profileId: 'a', conversationIds: Array(4097).fill('chat') }))
    assert.equal(reads, count)
    index.upsertMany({ conversations: [{ ...entries[0], label: 'Changed while cold', runtime: {
      status: 'conversation-scoped', selection: { model: 'newest' },
    } }] })
    const latest = index.getByConversationIds({ profileId: 'a', conversationIds: ['chat-0'] })
    assert.equal(latest[0].label, 'Changed while cold')
    assert.equal(latest[0].runtime?.selection.model, 'newest')
    const cached = { cachedMetadata: true, cachedMetadataProfileId: 'a', backfillRuntime: true }
    index.upsertMany({ ...cached, conversations: [entries[0]] })
    assert.equal(index.getByConversationId('chat-0')?.label, 'Changed while cold')
    assert.throws(() => index.upsertMany({ ...cached, conversations: [entry('never-saved', 'a')] }), /ownership changed/)
    assert.equal(index.getByConversationId('never-saved'), null, 'A checkpoint must not resurrect a deleted row')
    assert.throws(() => index.upsertMany({ ...cached, conversations: [entry('foreign', 'b')] }), /ownership changed/)
    assert.throws(() => index.upsertMany({ ...cached, cachedMetadataProfileId: undefined, conversations: entries }), /requires profile/)
    assert.throws(() => index.upsertMany({ ...cached, conversations: [
      { ...entries[0], lastUsedAt: 999 }, entry('missing', 'a'),
    ] }), /ownership changed/)
    assert.notEqual(index.getByConversationId('chat-0')?.lastUsedAt, 999, 'Identity failure rolls back the whole batch')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
