import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import type { Worker } from 'node:worker_threads'
import { createChatStorageClient } from '../../src/main/lib/chat/chat-storage-client-core'
import { createRecentChatMenuCache } from '../../src/main/lib/chat/recent-chat-menu-cache'
import type { ChatStorageRequest } from '../../src/main/lib/chat/chat-storage-contracts'
import type { BrowserShellChatConversationIndexEntry } from '../../src/shared/chat/history-contracts'

function fixture(timeout?: number) {
  const events = new EventEmitter()
  const requests: ChatStorageRequest[] = []
  let spawns = 0, terminations = 0
  const worker = Object.assign(events, {
    postMessage(request: ChatStorageRequest) { requests.push(request) },
    async terminate() { terminations++; return 0 },
  }) as unknown as Worker
  const client = createChatStorageClient(() => { spawns++; return worker }, timeout)
  return { ...client, events, requests, spawns: () => spawns, terminations: () => terminations,
    reply(index: number, value?: unknown) { events.emit('message', { id: requests[index].id, ok: true, value }) } }
}

test('storage is lazy, including shutdown without first use', async () => {
  const f = fixture()
  assert.equal(f.spawns(), 0)
  await f.close()
  await assert.rejects(f.service.listRecent(45), /closing/)
  assert.equal(f.spawns(), 0)
})

test('500 conversation snapshot identities use one worker RPC', async () => {
  const f = fixture()
  const request = { profileId: 'profile', conversationIds: Array.from({ length: 500 }, (_, i) => `chat-${i}`) }
  const result = f.service.lookupConversations(request)
  assert.equal(f.requests.length, 1)
  assert.deepEqual(f.requests[0].args, [request])
  assert.equal(f.requests[0].method, 'lookupConversations')
  f.reply(0, [])
  assert.deepEqual(await result, [])
  const closed = f.close(); f.reply(1); await closed
})

test('concurrent storage requests share one worker and shutdown drains accepted writes in order', async () => {
  const f = fixture()
  const first = f.service.listRecent(45)
  const second = f.service.upsertConversations({ conversations: [] })
  const close = f.close()
  assert.equal(f.close(), close)
  assert.equal(f.spawns(), 1)
  assert.deepEqual(f.requests.map(r => r.method), ['listRecent', 'upsertConversations', 'close'])
  await assert.rejects(f.service.listRecent(45), /closing/)
  f.reply(0, [])
  f.reply(1)
  f.reply(2)
  assert.deepEqual(await first, [])
  await second
  await close
})

test('operation errors stay explicit without poisoning later requests or retrying writes', async () => {
  const f = fixture()
  const first = f.service.upsertConversations({ conversations: [] })
  f.events.emit('message', { id: f.requests[0].id, ok: false, error: 'database locked' })
  await assert.rejects(first, /database locked/)
  const next = f.service.listRecent(45)
  f.reply(1, [])
  assert.deepEqual(await next, [])
  assert.equal(f.requests.length, 2)
})

for (const event of ['error', 'exit']) test(`worker ${event} rejects every pending command without replay`, async () => {
  const f = fixture()
  const first = f.service.listRecent(45), second = f.service.upsertConversations({ conversations: [] })
  f.events.emit(event, event === 'error' ? Error('worker crashed') : 1)
  await assert.rejects(first)
  await assert.rejects(second)
  await assert.rejects(f.service.listRecent(45))
  await assert.rejects(f.close())
  assert.equal(f.spawns(), 1)
  assert.equal(f.requests.length, 2)
})

test('a wedged worker times out, rejects pending writes, and is not restarted implicitly', async () => {
  const f = fixture(5)
  await assert.rejects(f.service.upsertConversations({ conversations: [] }), /may have committed.*not retried/)
  assert.equal(f.terminations(), 1)
  await assert.rejects(f.service.listRecent(45), /timed out/)
  assert.equal(f.spawns(), 1)
})

test('spawn failure is reported once and never falls back to blocking SQLite on main', async () => {
  let spawns = 0
  const client = createChatStorageClient(() => { spawns++; throw Error('missing worker') })
  await assert.rejects(client.service.listRecent(45), /missing worker/)
  await assert.rejects(client.service.listRecent(45), /missing worker/)
  assert.equal(spawns, 1)
})

test('recent-chat cache coalesces refreshes but does not lose writes during an in-flight read', async () => {
  const reads: Array<(entries: BrowserShellChatConversationIndexEntry[]) => void> = []
  let changes = 0
  const cache = createRecentChatMenuCache(() => new Promise(resolve => reads.push(resolve)), () => { changes++ }, error => assert.fail(String(error)))
  assert.deepEqual(cache.get(), [])
  const pending = cache.refresh()
  assert.equal(cache.refresh(), pending)
  reads[0]([])
  await new Promise(resolve => setImmediate(resolve))
  const latest = [{ conversationId: 'saved-during-query' }] as BrowserShellChatConversationIndexEntry[]
  reads[1](latest)
  await pending
  assert.equal(cache.get(), latest)
  assert.equal(reads.length, 2)
  assert.equal(changes, 2)
})

test('recent-chat cache retains its last good snapshot after failure and ignores late results after shutdown', async () => {
  let changes = 0, reject = false
  const errors: unknown[] = []
  const entries = [{ conversationId: 'existing' }] as BrowserShellChatConversationIndexEntry[]
  const cache = createRecentChatMenuCache(async () => { if (reject) throw Error('offline'); return entries },
    () => { changes++ }, error => errors.push(error))
  await cache.refresh()
  reject = true
  await cache.refresh()
  assert.equal(cache.get(), entries)
  assert.equal(errors.length, 1)
  reject = false
  const pending = cache.refresh()
  cache.stop()
  await pending
  await cache.refresh()
  assert.equal(changes, 1)
})
