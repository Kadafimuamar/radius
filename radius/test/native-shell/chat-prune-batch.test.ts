import assert from 'node:assert/strict'
import test from 'node:test'
import { RendererChatHostStore } from '../../src/renderer/features/chat/host/renderer-chat-host-store'
import { browserShellTabExtrasStore as extras } from '../../src/renderer/features/tabs/state/tab-extras-store'
import { createEmptyChatConversationsState } from '../../src/renderer/features/chat/context/chat-conversations-state'
import type { BrowserShellChatHostState } from '../../src/renderer/features/chat/host/browser-shell-chat-host-state'
import { getPersistedTabStatePrunes, resetPersistedTabStatePrunes } from '../../src/renderer/features/chat/host/persisted-tab-state-prune'

const settle = () => new Promise<void>(resolve => setImmediate(resolve))
function fixture(count = 2, live: number[] = [], persisted: number[] = []) {
  extras.clear()
  resetPersistedTabStatePrunes()
  extras.updateMany(Array.from({ length: count }, (_, i) => ({ tabId: i + 1, patch: { profileId: 'profile' } })))
  const initial = { ...createEmptyChatConversationsState(), activeBrowserTabId: null,
    activeBrowserViewContext: null, browserTabs: [], runtimeSelectionRevision: 0,
    pendingSeedByBrowserTabId: {}, pendingSeedMentionContextsByBrowserTabId: {}, pendingSeedHtmlContentByBrowserTabId: {},
    pendingSeedImageAttachmentsByBrowserTabId: {}, conversationFaviconStatusById: {}, conversationHoverPreviewTextById: {},
    tabExtrasById: extras.getSnapshot(),
    activeConversationIdByBrowserTabId: Object.fromEntries(Array.from({ length: count }, (_, i) => [i + 1, `chat-${i + 1}`])),
  } as BrowserShellChatHostState
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  let storageWrites = 0, serializedBytes = 0, hostWrites = 0, notifications = 0
  let storageHook: (() => void) | undefined
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: {
    setItem(_key: string, value: string) { storageWrites++; serializedBytes += Buffer.byteLength(value); storageHook?.() },
  } } })
  let respond!: (value: { ids: number[]; persistedIds: number[]; windowCount: number }) => void
  const reply = new Promise<{ ids: number[]; persistedIds: number[]; windowCount: number }>(resolve => { respond = resolve })
  const store = new RendererChatHostStore(initial, undefined, { subscribe: () => () => {} }, extras,
    { persist: () => { hostWrites++; return true }, publishConversationIndex: async () => {} }, () => reply)
  const off = extras.subscribe(() => notifications++)
  return { store, initial, start() { store.start(); respond({ ids: live, persistedIds: persisted, windowCount: 2 }) },
    counts: () => ({ storageWrites, serializedBytes, hostWrites, notifications }),
    onStorage(callback: () => void) { storageHook = callback },
    cleanup() {
      off(); store.dispose()
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
      else Reflect.deleteProperty(globalThis, 'window')
      extras.clear()
    },
  }
}

for (const count of [1, 30, 70, 500]) {
  test(`pruning ${count} orphans writes and publishes each owner once after startup`, async () => {
    const f = fixture(count)
    let hostNotifications = 0
    const off = f.store.subscribe(() => hostNotifications++)
    try {
      f.start(); await settle()
      assert.deepEqual(f.counts(), { storageWrites: 1, serializedBytes: 2, hostWrites: 2, notifications: 1 })
      assert.equal(hostNotifications, 1)
      assert.deepEqual(extras.getSnapshot(), {})
      assert.deepEqual(f.store.getSnapshot().activeConversationIdByBrowserTabId, {})
      assert.equal(getPersistedTabStatePrunes()[0].drop.length, count)
    } finally { off(); f.cleanup() }
  })
}

test('storage and extras observers see the cleaned host maps, never a half-published pair', async () => {
  const f = fixture()
  const observations: string[][] = []
  const observe = () => observations.push([
    ...Object.keys(extras.getSnapshot()), ...Object.keys(f.store.getSnapshot().tabExtrasById),
    ...Object.keys(f.store.getSnapshot().activeConversationIdByBrowserTabId),
  ])
  f.onStorage(observe)
  const off = extras.subscribe(observe)
  try {
    f.start(); await settle()
    assert.deepEqual(observations, [[], []])
  } finally { off(); f.cleanup() }
})

test('disposal during extras publication prevents later host notifications and persistence', async () => {
  const f = fixture()
  const offExtras = extras.subscribe(() => f.store.dispose())
  let hostNotifications = 0
  const offHost = f.store.subscribe(() => hostNotifications++)
  try {
    f.start(); await settle()
    assert.equal(hostNotifications, 0)
    assert.equal(f.counts().hostWrites, 1, 'Only the startup write precedes disposal')
    assert.deepEqual(extras.getSnapshot(), {})
    assert.deepEqual(f.store.getSnapshot().tabExtrasById, {})
    assert.deepEqual(getPersistedTabStatePrunes(), [])
  } finally { offExtras(); offHost(); f.cleanup() }
})

test('a newer binding published during extras notification survives the old prune', async () => {
  const f = fixture()
  let replaced = false
  const off = extras.subscribe(() => {
    if (replaced) return
    replaced = true
    extras.updateExtras(2, { profileId: 'new-owner' })
    f.store.setState(previous => ({ ...previous,
      tabExtrasById: { ...previous.tabExtrasById, 2: extras.getExtras(2)! },
      activeConversationIdByBrowserTabId: { ...previous.activeConversationIdByBrowserTabId, 2: 'new-chat' },
    }))
  })
  try {
    f.start(); await settle()
    assert.equal(extras.getExtras(2)?.profileId, 'new-owner')
    assert.equal(f.store.getSnapshot().tabExtrasById[2]?.profileId, 'new-owner')
    assert.equal(f.store.getSnapshot().activeConversationIdByBrowserTabId[2], 'new-chat')
  } finally { off(); f.cleanup() }
})

test('a throwing extras observer does not strand the already committed host update', async t => {
  const f = fixture()
  const off = extras.subscribe(() => { throw new Error('observer failed') })
  const warning = t.mock.method(console, 'warn', () => {})
  let hostNotifications = 0
  const offHost = f.store.subscribe(() => hostNotifications++)
  try {
    f.start(); await settle()
    assert.deepEqual(extras.getSnapshot(), {})
    assert.deepEqual(f.store.getSnapshot().tabExtrasById, {})
    assert.equal(hostNotifications, 1)
    assert.equal(f.counts().hostWrites, 2)
    assert.equal(warning.mock.callCount(), 1)
  } finally { off(); offHost(); f.cleanup() }
})

test('live tabs in other windows and persisted cold Space tabs retain their product state', async () => {
  const f = fixture(4, [1, 2], [3])
  try {
    f.start(); await settle()
    assert.deepEqual(Object.keys(extras.getSnapshot()), ['1', '2', '3'])
    assert.deepEqual(Object.keys(f.store.getSnapshot().activeConversationIdByBrowserTabId), ['1', '2', '3'])
    assert.equal(f.counts().storageWrites, 1)
  } finally { f.cleanup() }
})

test('no orphan means no extras write, notification, or host publication', async () => {
  const f = fixture(2, [1], [2])
  try {
    f.start(); await settle()
    assert.deepEqual(f.counts(), { storageWrites: 0, serializedBytes: 0, hostWrites: 1, notifications: 0 })
    assert.equal(f.store.getSnapshot(), f.initial)
  } finally { f.cleanup() }
})

test('stale extras compare-and-swap declines without calling the host commit or publishing', () => {
  const f = fixture()
  const old = extras.getSnapshot()
  extras.updateExtras(2, { profileId: 'newer' })
  const before = f.counts(), current = extras.getSnapshot()
  try {
    assert.equal(extras.pruneExtras(old, [1, 2], () => assert.fail('Stale batch must not commit host state')), false)
    assert.equal(extras.getSnapshot(), current)
    assert.deepEqual(f.counts(), before)
  } finally { f.cleanup() }
})

test('a declined host commit leaves the entire extras batch untouched', () => {
  const f = fixture(), original = extras.getSnapshot()
  try {
    assert.equal(extras.pruneExtras(original, [1, 2], () => false), false)
    assert.equal(extras.getSnapshot(), original)
    assert.equal(f.counts().storageWrites, 0)
    assert.equal(f.counts().notifications, 0)
  } finally { f.cleanup() }
})

test('pruning during a normal extras updater cannot overtake its in-progress write', () => {
  const f = fixture()
  try {
    extras.updateExtras(1, { get profileId() {
      assert.equal(extras.pruneExtras(extras.getSnapshot(), [1, 2], () => assert.fail('Nested commit')), false)
      return 'newer'
    } })
    assert.equal(extras.getExtras(1)?.profileId, 'newer')
    assert.ok(extras.getExtras(2))
    assert.equal(f.counts().storageWrites, 1)
  } finally { f.cleanup() }
})

test('host-only orphan bindings commit without inventing an extras write', async () => {
  const f = fixture()
  extras.clear()
  const before = f.counts()
  try {
    f.start(); await settle()
    assert.deepEqual(f.store.getSnapshot().activeConversationIdByBrowserTabId, {})
    assert.deepEqual(f.store.getSnapshot().tabExtrasById, {})
    assert.equal(f.counts().storageWrites, before.storageWrites)
    assert.equal(f.counts().notifications, before.notifications)
    assert.equal(f.counts().hostWrites, 2)
  } finally { f.cleanup() }
})

test('a throwing host observer still allows later host observers and persistence', async t => {
  const f = fixture()
  const warning = t.mock.method(console, 'warn', () => {})
  const offFirst = f.store.subscribe(() => { throw new Error('first host observer') })
  let later = 0
  const offLast = f.store.subscribe(() => later++)
  try {
    f.start(); await settle()
    assert.equal(later, 1)
    assert.equal(f.counts().hostWrites, 2)
    assert.equal(warning.mock.callCount(), 1)
  } finally { offFirst(); offLast(); f.cleanup() }
})

test('disposal during host notification stops remaining old-owner work', async () => {
  const f = fixture()
  const offFirst = f.store.subscribe(() => f.store.dispose())
  let later = 0
  const offLast = f.store.subscribe(() => later++)
  try {
    f.start(); await settle()
    assert.equal(later, 0)
    assert.deepEqual(getPersistedTabStatePrunes(), [])
  } finally { offFirst(); offLast(); f.cleanup() }
})

test('a 500-entry mixed batch retains live state with one serialization', async () => {
  const retained = Array.from({ length: 250 }, (_, index) => index + 1)
  const f = fixture(500, retained)
  try {
    f.start(); await settle()
    assert.equal(Object.keys(extras.getSnapshot()).length, 250)
    assert.equal(Object.keys(f.store.getSnapshot().activeConversationIdByBrowserTabId).length, 250)
    assert.equal(f.counts().storageWrites, 1)
    assert.equal(f.counts().notifications, 1)
    assert.equal(f.counts().serializedBytes, Buffer.byteLength(JSON.stringify(extras.getSnapshot())))
    assert.equal(f.counts().hostWrites, 2)
  } finally { f.cleanup() }
})

test('checkpoint publication cannot be overtaken by a normal prune', () => {
  const f = fixture(), expected = extras.getSnapshot(), next = { 1: expected[1] }
  try {
    assert.equal(extras.installCheckpoint(expected, next, () => {
      assert.equal(extras.pruneExtras(next, [1], () => assert.fail('Checkpoint was overtaken')), false)
    }), true)
    assert.equal(extras.getSnapshot(), next)
  } finally { f.cleanup() }
})

test('a failing pre-publication host commit leaves extras and observers untouched', () => {
  const f = fixture(), expected = extras.getSnapshot(), error = new Error('commit refused')
  try {
    assert.throws(() => extras.pruneExtras(expected, [1, 2], () => { throw error }), value => value === error)
    assert.equal(extras.getSnapshot(), expected)
    assert.equal(f.counts().storageWrites, 0)
    assert.equal(f.counts().notifications, 0)
    extras.updateExtras(1, { profileId: 'still-writable' })
    assert.equal(extras.getExtras(1)?.profileId, 'still-writable')
  } finally { f.cleanup() }
})
