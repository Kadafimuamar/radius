import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import * as contracts from '../../src/shared/chat/history-contracts'
import type { registerChatStorageHistoryHandlers } from '../../src/main/lib/chat/chat-history-ipc'

function fixture() {
  let profile = 'a', destroyed = false, senderDestroyed = false
  const owner = { id: 1, isDestroyed: () => destroyed }
  let currentOwner: typeof owner | null = owner
  const event = { sender: { isDestroyed: () => senderDestroyed } }
  const handlers = new Map<string, (event: unknown, value: unknown) => Promise<unknown>>()
  const dependencies: Record<string, unknown> = {
    electron: { BrowserWindow: { fromWebContents: () => currentOwner }, ipcMain: {
      handle: (name: string, handler: (event: unknown, value: unknown) => Promise<unknown>) => handlers.set(name, handler),
    } },
    '@main/features/profiles/window-manager/profile-window-manager': { getProfileWindowManager: () => ({ getWindowProfileId: () => profile }) },
    '@shared/chat/history-contracts': contracts,
  }
  const exports: { registerChatStorageHistoryHandlers?: typeof registerChatStorageHistoryHandlers } = {}
  const code = ts.transpileModule(readFileSync(new URL('../../src/main/lib/chat/chat-history-ipc.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  runInNewContext(code, { exports, require: (name: string) => { assert.ok(name in dependencies, name); return dependencies[name] } })
  const requests: contracts.ChatConversationsLookupRequest[] = []
  const writes: contracts.ChatConversationsUpsertRequest[] = []
  let resolve!: (entries: contracts.BrowserShellChatConversationIndexEntry[]) => void
  assert(exports.registerChatStorageHistoryHandlers)
  exports.registerChatStorageHistoryHandlers({
    loadHistory: async () => ({ messages: [] }), saveHistory: async () => {}, upsertConversations: async request => { writes.push(request) }, lookupConversation: async () => null,
    lookupConversations: request => { requests.push(request); return new Promise(done => { resolve = done }) },
  })
  return {
    requests, complete: (entries: contracts.BrowserShellChatConversationIndexEntry[] = []) => resolve(entries),
    writes, write: (request: unknown) => handlers.get(contracts.CHAT_CONVERSATIONS_UPSERT_CHANNEL)!(event, request),
    read: (request: unknown) => handlers.get(contracts.CHAT_CONVERSATIONS_LOOKUP_CHANNEL)!(event, request),
    profile: (value: string) => { profile = value }, destroy: () => { destroyed = true },
    destroySender: () => { senderDestroyed = true }, replaceOwner: () => { currentOwner = { ...owner } },
  }
}

test('batch route validates before storage, scopes to the live profile and uses one request', async () => {
  const f = fixture()
  await assert.rejects(f.read({ profileId: 'a', conversationIds: Array(4097).fill('id') }), /Invalid/)
  assert.equal(await f.read({ profileId: 'b', conversationIds: ['secret'] }), null)
  assert.equal(f.requests.length, 0)
  const request = { profileId: 'a', conversationIds: Array.from({ length: 500 }, (_, i) => `chat-${i}`) }
  const pending = f.read(request)
  assert.equal(f.requests.length, 1)
  assert.deepEqual(f.requests[0], request)
  f.complete()
  assert.deepEqual(await pending, [])
})

test('cached metadata writes require the checkpoint profile to remain owned by the sender', async () => {
  const f = fixture()
  for (const cachedMetadataProfileId of [undefined, 'b']) {
    await assert.rejects(f.write({ conversations: [], cachedMetadata: true, cachedMetadataProfileId }), /ownership/)
  }
  assert.equal(f.writes.length, 0)
  await f.write({ conversations: [], cachedMetadata: true, cachedMetadataProfileId: 'a' })
  assert.equal(f.writes.length, 1)
  f.profile('b')
  await assert.rejects(f.write({ conversations: [], cachedMetadata: true, cachedMetadataProfileId: 'a' }), /ownership/)
  assert.equal(f.writes.length, 1)
})

for (const boundary of ['profile', 'destroy', 'destroySender', 'replaceOwner'] as const) {
  test(`batch route refuses late metadata after ${boundary} changes`, async () => {
    const f = fixture()
    const pending = f.read({ profileId: 'a', conversationIds: ['chat'] })
    if (boundary === 'profile') f.profile('b')
    else f[boundary]()
    f.complete()
    assert.equal(await pending, null, 'Do not conflate lost ownership with an empty valid snapshot')
  })
}
