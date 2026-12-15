import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openAgentChatDatabase } from '../../src/main/lib/chat/chat-sqlite'
import { SqliteChatConversationIndexStore } from '../../src/main/lib/chat/chat-conversation-index'
import { createEmptyChatConversationsState, loadInitialChatConversationsState, persistChatConversationsState } from '../../src/renderer/features/chat/context/chat-conversations-state'
import { conversationRuntimePersistence, type BrowserShellChatHostState } from '../../src/renderer/features/chat/host/browser-shell-chat-host-state'
import { encodeChatHostCheckpoint, decodeChatHostCheckpoint, prepareChatHostCheckpointRestore, type ChatHostCheckpointScope } from '../../src/renderer/features/chat/host/renderer-chat-host-checkpoint'
import { buildChatConversationIndexEntries } from '../../src/renderer/features/chat/host/chat-conversation-index-sync'
import { RendererChatHostStore, type RendererChatHostPersistenceHost } from '../../src/renderer/features/chat/host/renderer-chat-host-store'

const scope: ChatHostCheckpointScope = { windowId: 7, profileId: 'profile-a', spaceId: 'space-a', partition: 'profile-a', private: false }
const limit = 1024 * 1024
function state(): BrowserShellChatHostState {
  return { ...createEmptyChatConversationsState(), activeBrowserTabId: 51, activeBrowserViewContext: null,
    pendingSeedByBrowserTabId: { 51: 'Unsent 🌍', 52: 'Different surface' },
    pendingSeedMentionContextsByBrowserTabId: {}, pendingSeedHtmlContentByBrowserTabId: { 51: '<b>Unsent 🌍</b>' },
    pendingSeedImageAttachmentsByBrowserTabId: { 51: [{ originalName: 'unsent.png', dataUrl: 'data:image/png;base64,AA==' }] },
    browserTabs: [], runtimeSelectionRevision: 9, conversationFaviconStatusById: {}, conversationHoverPreviewTextById: {} }
}
type EncodedFixture = { version: unknown; state: Record<string, Record<string, unknown>>; runtimeOrigins: Record<string, unknown> }
function mutate(bytes: Uint8Array, edit: (value: EncodedFixture) => void): Uint8Array {
  const value = JSON.parse(new TextDecoder().decode(bytes))
  edit(value)
  return new TextEncoder().encode(JSON.stringify(value))
}

test('checkpoint roundtrip preserves complete pending product state and per-surface bindings, not native projection', () => {
  const original = state()
  original.conversationsByScopeId.project = [{ id: 'chat-a', label: 'draft', createdAt: 1, lastUsedAt: 2,
    inputState: { inputValue: 'not sent', inputHtmlValue: '<p>not sent</p>' } }]
  original.activeConversationIdByBrowserTabId[51] = 'chat-a'
  original.runtimeByConversationId['chat-a'] = { model: 'chosen-model' }
  original.runtimeByConversationId['chat-b'] = { model: 'cached-model' }
  conversationRuntimePersistence.set(original.runtimeByConversationId['chat-a'], 'saved')
  conversationRuntimePersistence.set(original.runtimeByConversationId['chat-b'], 'cached')
  const extras = { 51: { activeConversationId: 'chat-a', profileId: 'profile-a' } }
  const bytes = encodeChatHostCheckpoint(scope, original, extras, limit)
  assert(bytes)
  const current = state()
  current.activeBrowserTabId = 999
  current.browserTabs = [{ tabId: 999, url: 'about:blank', title: 'New authoritative state', active: true }]
  const restored = decodeChatHostCheckpoint(bytes, scope, current, limit)
  assert.deepEqual(restored.pendingSeedByBrowserTabId, original.pendingSeedByBrowserTabId)
  assert.deepEqual(restored.pendingSeedHtmlContentByBrowserTabId, original.pendingSeedHtmlContentByBrowserTabId)
  assert.deepEqual(restored.pendingSeedImageAttachmentsByBrowserTabId, original.pendingSeedImageAttachmentsByBrowserTabId)
  assert.deepEqual(restored.conversationsByScopeId, original.conversationsByScopeId)
  assert.deepEqual(restored.activeConversationIdByBrowserTabId, { 51: 'chat-a' })
  assert.deepEqual(restored.tabExtrasById, extras, 'use the separate live extras owner, not a stale host mirror')
  assert.equal(restored.activeBrowserTabId, 999)
  assert.equal(restored.browserTabs, current.browserTabs)
  assert.equal(restored.runtimeSelectionRevision, 10)
  assert.equal(conversationRuntimePersistence.get(restored.runtimeByConversationId['chat-a']), 'cached')
  assert.equal(conversationRuntimePersistence.get(restored.runtimeByConversationId['chat-b']), 'cached')
  assert.equal(current.runtimeSelectionRevision, 9, 'decode does not mutate the live owner')
})

test('restoring an acknowledged old choice cannot overwrite newer durable runtime metadata', async () => {
  const original = state(), id = 'chat:checkpoint'
  original.conversationsByScopeId.scope = [{ id, label: 'Draft', createdAt: 1, lastUsedAt: 1 }]
  original.runtimeByConversationId[id] = { provider: 'codex-bridge', model: 'codex-bridge/old-choice' }
  conversationRuntimePersistence.set(original.runtimeByConversationId[id], 'saved')
  const bytes = encodeChatHostCheckpoint(scope, original, {}, limit)
  assert(bytes)
  const writes: Array<Parameters<RendererChatHostPersistenceHost['publishConversationIndex']>> = []
  let durableModel = 'codex-bridge/newer-choice'
  const store = new RendererChatHostStore(state(), undefined,
    { subscribe: () => () => {} },
    { getSnapshot: () => ({}), subscribe: () => () => {}, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => true, publishConversationIndex: async (...args) => {
      writes.push(args)
      const [entries, backfill] = args
      for (const entry of entries) if (entry.runtime && !backfill) durableModel = entry.runtime.selection.model
    } }, async () => ({ ids: [], persistedIds: [], windowCount: 0 }))
  try {
    // The renderer singleton already exists when native restoration arrives;
    // do not accidentally rely on its constructor to classify restored data.
    store.setState(decodeChatHostCheckpoint(bytes, scope, store.getSnapshot(), limit))
    store.start()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(writes[0]?.[1], true)
    assert.equal(durableModel, 'codex-bridge/newer-choice')
    assert.equal(store.getSnapshot().runtimeByConversationId[id].model, 'codex-bridge/old-choice', 'Checkpoint is lossless until fresh metadata is reconciled')
    store.dispatch({ kind: 'setRuntimeSelection', conversationId: id, patch: { model: 'codex-bridge/explicit-new-choice' } })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(writes.at(-1)?.[1], false, 'An actual user edit remains authoritative')
    assert.equal(durableModel, 'codex-bridge/explicit-new-choice')
  } finally { store.dispose() }
})

function restoreFixture(count = 1) {
  const original = state()
  original.conversationsByScopeId[`no-project:${scope.profileId}:source`] = Array.from({ length: count }, (_, i) => ({
    id: `chat-${i}`, label: `Old ${i}`, createdAt: 1, lastUsedAt: 2,
    inputState: { inputValue: `unsent ${i}`, inputHtmlValue: `<p>unsent ${i}</p>` },
  }))
  original.runtimeByConversationId['chat-0'] = { model: 'old-model' }
  const entries = buildChatConversationIndexEntries(original, original.tabExtrasById)
  const bytes = encodeChatHostCheckpoint(scope, original, original.tabExtrasById, limit)
  assert(bytes)
  return { original, entries, bytes }
}

test('local persistence retains unavailable drafts without indexing them or restoring tab ownership', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  let saved = ''
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    localStorage: { setItem: (_key: string, value: string) => { saved = value }, getItem: () => saved },
  } })
  try {
    const original = state()
    original.unavailableConversationsById = { 'chat:unavailable': [{ scopeId: 'no-project:profile-a:source',
      location: 'open', conversation: { id: 'chat:unavailable', label: 'Old label', createdAt: 1, lastUsedAt: 2,
        inputState: { inputValue: 'local draft', inputHtmlValue: '<b>local draft</b>' } } }] }
    original.activeConversationIdByBrowserTabId[51] = 'chat:unavailable'
    assert.equal(persistChatConversationsState(original), true)
    const restored = loadInitialChatConversationsState()
    assert.deepEqual(restored.unavailableConversationsById, original.unavailableConversationsById)
    assert.deepEqual(restored.activeConversationIdByBrowserTabId, {})
    assert.deepEqual(buildChatConversationIndexEntries({ ...state(), ...restored }, restored.tabExtrasById), [])
    const stored = JSON.parse(saved)
    stored.unavailableConversationsById.bad = [{ scopeId: 'bad', location: 'open', conversation: { id: 'wrong' } }]
    saved = JSON.stringify(stored)
    assert.deepEqual(loadInitialChatConversationsState().unavailableConversationsById, original.unavailableConversationsById)
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('500 mixed available and missing records recover in one lookup and repeated recovery does not duplicate drafts', async () => {
  const f = restoreFixture(500)
  let reads = 0
  const lookup = async () => { reads++; return f.entries.filter((_entry, index) => index % 2 === 0) }
  const first = await prepareChatHostCheckpointRestore(f.bytes, scope, state(), limit, new AbortController().signal, lookup)
  assert.equal(reads, 1)
  assert.equal(Object.values(first.conversationsByScopeId).flat().length, 250)
  assert.equal(Object.keys(first.unavailableConversationsById ?? {}).length, 250)
  const bytes = encodeChatHostCheckpoint(scope, first, first.tabExtrasById, limit)
  assert(bytes)
  const second = await prepareChatHostCheckpointRestore(bytes, scope, state(), limit, new AbortController().signal, lookup)
  assert.equal(reads, 2)
  assert.deepEqual(second.unavailableConversationsById, first.unavailableConversationsById)
  assert.deepEqual(second.conversationsByScopeId, first.conversationsByScopeId)
})

test('restore preparation refreshes 500 durable labels and choices in one lookup without touching drafts or native state', async () => {
  const f = restoreFixture(500), current = state()
  current.activeBrowserTabId = 999
  let reads = 0
  const restored = await prepareChatHostCheckpointRestore(f.bytes, scope, current, limit, new AbortController().signal, async request => {
    reads++
    assert.equal(request.profileId, scope.profileId)
    assert.equal(request.conversationIds.length, 500)
    return f.entries.map(entry => ({ ...entry, label: `New ${entry.conversationId}`, lastUsedAt: 5,
      runtime: { status: 'conversation-scoped', selection: { model: 'fresh-model', provider: 'codex-bridge' } } }))
  })
  assert.equal(reads, 1)
  assert.equal(restored.activeBrowserTabId, 999)
  assert.equal(restored.browserTabs, current.browserTabs)
  assert.deepEqual(restored.pendingSeedImageAttachmentsByBrowserTabId, f.original.pendingSeedImageAttachmentsByBrowserTabId)
  const conversations = Object.values(restored.conversationsByScopeId).flat()
  assert.equal(conversations[0].label, 'New chat-0')
  assert.deepEqual(conversations.map(c => c.inputState), Object.values(f.original.conversationsByScopeId).flat().map(c => c.inputState))
  assert.equal(restored.runtimeByConversationId['chat-0'].model, 'fresh-model')
  assert.equal(conversationRuntimePersistence.get(restored.runtimeByConversationId['chat-0']), 'cached')
  assert.deepEqual(current.conversationsByScopeId, {}, 'Preparation does not publish partially restored state')
})

test('checkpoint preparation reads newer metadata from real SQLite while preserving unsent surface state', async () => {
  const f = restoreFixture(), dir = await mkdtemp(join(tmpdir(), 'radius-checkpoint-snapshot-'))
  try {
    const index = new SqliteChatConversationIndexStore(openAgentChatDatabase({ dbPath: join(dir, 'chat.sqlite') }))
    index.upsertMany({ conversations: f.entries })
    index.upsertMany({ conversations: f.entries.map(entry => ({ ...entry, label: 'Renamed while cold',
      runtime: { status: 'conversation-scoped', selection: { provider: 'codex-bridge', model: 'newer-model' } } })) })
    const restored = await prepareChatHostCheckpointRestore(f.bytes, scope, state(), limit,
      new AbortController().signal, async request => index.getByConversationIds(request))
    assert.equal(Object.values(restored.conversationsByScopeId)[0][0].label, 'Renamed while cold')
    assert.equal(Object.values(restored.conversationsByScopeId)[0][0].inputState?.inputValue, 'unsent 0')
    assert.equal(restored.runtimeByConversationId['chat-0'].model, 'newer-model')
    assert.deepEqual(restored.pendingSeedImageAttachmentsByBrowserTabId, f.original.pendingSeedImageAttachmentsByBrowserTabId)
    // A second window writes AFTER the restore read. Resuming this host must
    // not undo that newer save, including when draft/activity updates allocate
    // new conversation objects. Actual user runtime edits/renames still work.
    index.upsertMany({ conversations: f.entries.map(entry => ({ ...entry, profileId: scope.profileId, label: 'Even newer rename', runtime: {
      status: 'conversation-scoped', selection: { model: 'even-newer-model' },
    } })) })
    let extras = restored.tabExtrasById
    const store = new RendererChatHostStore(state(), undefined, { subscribe: () => () => {} },
      { getSnapshot: () => extras, subscribe: () => () => {}, pruneExtras: (_expected, _ids, commit) => commit() },
      { persist: () => true, publishConversationIndex: async (conversations, backfillRuntime, cachedMetadata, cachedMetadataProfileId) => {
        index.upsertMany({ conversations, backfillRuntime, cachedMetadata, cachedMetadataProfileId })
      } }, async () => ({ ids: [51, 52], persistedIds: [], windowCount: 1 }))
    try {
      store.setState(restored)
      store.start()
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(index.getByConversationId('chat-0')?.label, 'Even newer rename')
      assert.equal(index.getByConversationId('chat-0')?.runtime?.selection.model, 'even-newer-model')
      extras = { 51: { activeConversationId: 'chat-0', profileId: scope.profileId } }
      store.setState(previous => ({ ...previous, activeBrowserTabId: 51 }))
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(index.getByConversationId('chat-0')?.label, 'Even newer rename', 'Adopting the native profile is not a user rename')
      const bucket = Object.keys(restored.conversationsByScopeId)[0]
      store.setState(previous => ({ ...previous, conversationsByScopeId: { [bucket]: previous.conversationsByScopeId[bucket].map(c => ({
        ...c, lastUsedAt: 20, inputState: { inputValue: 'new unsent draft' },
      })) } }))
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(index.getByConversationId('chat-0')?.label, 'Even newer rename')
      assert.equal(index.getByConversationId('chat-0')?.lastUsedAt, 20)
      store.dispatch({ kind: 'setRuntimeSelection', conversationId: 'chat-0', patch: { model: 'explicit-user-model' } })
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(index.getByConversationId('chat-0')?.runtime?.selection.model, 'explicit-user-model')
      assert.equal(index.getByConversationId('chat-0')?.label, 'Even newer rename')
      // Isolate the durable-ownership failure below from the separate pending
      // submission admission guard. Passive conversation drafts stay intact.
      store.setState(previous => ({ ...previous, pendingSeedByBrowserTabId: {}, pendingSeedHtmlContentByBrowserTabId: {},
        pendingSeedMentionContextsByBrowserTabId: {}, pendingSeedImageAttachmentsByBrowserTabId: {} }))
      const durable = index.getByConversationId('chat-0')
      assert(durable)
      index.upsertMany({ conversations: [{ ...durable, profileId: 'foreign' }] })
      store.setState(previous => ({ ...previous, conversationsByScopeId: { [bucket]: previous.conversationsByScopeId[bucket].map(c => ({ ...c, lastUsedAt: 30 })) } }))
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(index.getByConversationId('chat-0')?.profileId, 'foreign')
      assert.equal(store.tryPauseForCheckpoint(), null, 'Refused metadata cannot be acknowledged as ready for retirement')
      index.upsertMany({ conversations: [durable] })
      store.setState(previous => ({ ...previous, conversationsByScopeId: { [bucket]: previous.conversationsByScopeId[bucket].map(c => ({ ...c, label: 'Explicit user rename' })) } }))
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(index.getByConversationId('chat-0')?.label, 'Explicit user rename')
    } finally { store.dispose() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('restored metadata signatures remain bounded when conversations leave the host', async () => {
  const f = restoreFixture(500)
  const restored = await prepareChatHostCheckpointRestore(f.bytes, scope, state(), limit, new AbortController().signal, async () => f.entries)
  const store = new RendererChatHostStore(restored, undefined, { subscribe: () => () => {} },
    { getSnapshot: () => restored.tabExtrasById, subscribe: () => () => {}, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => true, publishConversationIndex: async () => {} }, async () => ({ ids: [], persistedIds: [], windowCount: 0 }))
  const signatures = () => (Reflect.get(store, 'cachedMetadata') as { signatures: Map<string, string> }).signatures.size
  try {
    store.start(); await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(signatures(), 500)
    const bucket = Object.keys(restored.conversationsByScopeId)[0]
    store.setState(previous => ({ ...previous, conversationsByScopeId: { [bucket]: previous.conversationsByScopeId[bucket].slice(0, 1) } }))
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(signatures(), 1)
    store.setState(previous => ({ ...previous, conversationsByScopeId: {} }))
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(signatures(), 0)
  } finally { store.dispose() }
})

test('restore preparation refuses unauthorized, foreign, duplicate and unrepresentable durable identities', async () => {
  const f = restoreFixture()
  for (const entries of [null, [f.entries[0], f.entries[0]],
    [{ ...f.entries[0], profileId: 'foreign' }], [{ ...f.entries[0], scopeId: 'new-scope' }],
    [{ ...f.entries[0], persistenceRootPath: '/other' }], [{ ...f.entries[0], conversationId: 'other' }]]) {
    await assert.rejects(prepareChatHostCheckpointRestore(f.bytes, scope, state(), limit, new AbortController().signal, async () => entries), /metadata|ownership/)
  }
})

test('restore preparation never accepts a cancelled read or sends private checkpoint metadata to shared storage', async () => {
  const f = restoreFixture(), cancelled = new AbortController()
  let reads = 0
  cancelled.abort()
  await assert.rejects(prepareChatHostCheckpointRestore(f.bytes, scope, state(), limit, cancelled.signal, async () => { reads++; return f.entries }))
  assert.equal(reads, 0)
  const pending = new AbortController()
  await assert.rejects(prepareChatHostCheckpointRestore(f.bytes, scope, state(), limit, pending.signal, async () => {
    reads++; pending.abort(); return f.entries
  }))
  const privateScope = { ...scope, private: true }
  const privateBytes = encodeChatHostCheckpoint(privateScope, f.original, {}, limit)
  assert(privateBytes)
  await assert.rejects(prepareChatHostCheckpointRestore(privateBytes, privateScope, state(), limit, new AbortController().signal,
    async () => { reads++; return f.entries }), /isolated metadata owner/)
  assert.equal(reads, 1)
})

test('checkpoint rejects every cross-window, profile, Space, partition and privacy boundary', () => {
  const original = state(), bytes = encodeChatHostCheckpoint(scope, original, {}, limit)
  assert(bytes)
  for (const change of [{ windowId: 8 }, { profileId: 'other' }, { spaceId: 'other' }, { partition: 'other' }, { private: true }]) {
    assert.throws(() => decodeChatHostCheckpoint(bytes, { ...scope, ...change }, original, limit), /foreign/)
  }
})

test('unsupported versions, missing fields, native authority and malformed collections fail closed', () => {
  const current = state(), bytes = encodeChatHostCheckpoint(scope, current, {}, limit)
  assert(bytes)
  for (const edit of [
    value => { value.version = 3 },
    value => { delete value.state.unavailableConversationsById },
    value => { value.state.unavailableConversationsById['chat-a'] = {} },
    value => { value.state.unavailableConversationsById['chat-a'] = [{ scopeId: 'scope', location: 'open', conversation: { id: 'other' } }] },
    value => { delete value.state.pendingSeedImageAttachmentsByBrowserTabId },
    value => { Object.assign(value.state, { activeBrowserTabId: 777 }) },
    value => { value.state.conversationsByScopeId.bad = {} },
    value => { value.state.pendingSeedByBrowserTabId[51] = {} },
    value => { value.runtimeOrigins.unowned = 'saved' },
  ] satisfies Array<(value: EncodedFixture) => void>) {
    assert.throws(() => decodeChatHostCheckpoint(mutate(bytes, edit), scope, current, limit))
  }
  assert.equal(current.activeBrowserTabId, 51)
})

test('v1 checkpoints migrate to an empty unavailable cache without accepting a mixed v1/v2 schema', () => {
  const original = state(), bytes = encodeChatHostCheckpoint(scope, original, {}, limit)!
  const legacy = mutate(bytes, value => { value.version = 1; delete value.state.unavailableConversationsById })
  const restored = decodeChatHostCheckpoint(legacy, scope, original, limit)
  assert.deepEqual(restored.unavailableConversationsById, {})
  assert.deepEqual(restored.pendingSeedByBrowserTabId, original.pendingSeedByBrowserTabId)
  assert.throws(() => decodeChatHostCheckpoint(mutate(bytes, value => { value.version = 1 }), scope, original, limit), /version/)
})

test('oversized payloads are declined without trimming attachments, including UTF-8 and escaping expansion', () => {
  const original = state()
  const before = structuredClone(original)
  assert.equal(encodeChatHostCheckpoint(scope, original, {}, 20), null)
  assert.deepEqual(original, before)
  original.pendingSeedByBrowserTabId[51] = '\u0000'.repeat(2000)
  assert.equal(encodeChatHostCheckpoint(scope, original, {}, 5000), null)
  original.pendingSeedByBrowserTabId[51] = '🌍'.repeat(2000)
  assert.equal(encodeChatHostCheckpoint(scope, original, {}, 5000), null)
})

test('accessors, executable serialization, cycles and huge sparse arrays never run or allocate an oversized encoding', () => {
  const original = state()
  let called = false
  Object.defineProperty(original.pendingSeedByBrowserTabId, '53', { enumerable: true, get() { called = true; return 'bad' } })
  assert.equal(encodeChatHostCheckpoint(scope, original, {}, limit), null)
  assert.equal(called, false)
  const withSerialization = state()
  Object.defineProperty(withSerialization.pendingSeedByBrowserTabId, 'toJSON', { value: () => { called = true; return {} } })
  assert.equal(encodeChatHostCheckpoint(scope, withSerialization, {}, limit), null)
  assert.equal(called, false)
  const cyclic = state()
  Object.assign(cyclic.pendingSeedByBrowserTabId, { cycle: cyclic })
  assert.equal(encodeChatHostCheckpoint(scope, cyclic, {}, limit), null)
  const sparse = state()
  sparse.pendingSeedImageAttachmentsByBrowserTabId[51] = new Array(1_000_000_000)
  assert.equal(encodeChatHostCheckpoint(scope, sparse, {}, limit), null)
  const smallSparse = state()
  smallSparse.pendingSeedImageAttachmentsByBrowserTabId[51].length = 2
  assert.equal(encodeChatHostCheckpoint(scope, smallSparse, {}, limit), null)
  const decorated = state()
  Object.assign(decorated.pendingSeedImageAttachmentsByBrowserTabId[51], { extra: 'JSON would drop this' })
  assert.equal(encodeChatHostCheckpoint(scope, decorated, {}, limit), null)
  const runtimeAccessor = state()
  Object.defineProperty(runtimeAccessor.runtimeByConversationId, 'chat-a', { enumerable: true, get() { called = true; return {} } })
  assert.equal(encodeChatHostCheckpoint(scope, runtimeAccessor, {}, limit), null)
  assert.equal(called, false)
})

test('invalid limits, byte envelopes and UTF-8 are rejected before applying state', () => {
  const current = state()
  for (const invalid of [0, -1, 1.5, NaN, Infinity, 4 * 1024 * 1024 + 1]) {
    assert.equal(encodeChatHostCheckpoint(scope, current, {}, invalid), null)
    assert.throws(() => decodeChatHostCheckpoint(new Uint8Array(), scope, current, invalid))
  }
  assert.throws(() => decodeChatHostCheckpoint(new Uint8Array([0xff]), scope, current, limit))
  assert.throws(() => decodeChatHostCheckpoint(new Uint8Array(11), scope, current, 10))
})
