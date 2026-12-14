import assert from 'node:assert/strict'
import test from 'node:test'
import { createEmptyChatConversationsState } from '../../src/renderer/features/chat/context/chat-conversations-state'
import { conversationRuntimePersistence, type BrowserShellChatHostState } from '../../src/renderer/features/chat/host/browser-shell-chat-host-state'
import { encodeChatHostCheckpoint, decodeChatHostCheckpoint, type ChatHostCheckpointScope } from '../../src/renderer/features/chat/host/renderer-chat-host-checkpoint'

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
  assert.equal(conversationRuntimePersistence.get(restored.runtimeByConversationId['chat-a']), 'saved')
  assert.equal(conversationRuntimePersistence.get(restored.runtimeByConversationId['chat-b']), 'cached')
  assert.equal(current.runtimeSelectionRevision, 9, 'decode does not mutate the live owner')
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
    value => { value.version = 2 },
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
