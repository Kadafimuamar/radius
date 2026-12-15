import assert from 'node:assert/strict'
import test from 'node:test'
import { browserShellTabExtrasStore as extras } from '../../src/renderer/features/tabs/state/tab-extras-store'
import { createEmptyChatConversationsState } from '../../src/renderer/features/chat/context/chat-conversations-state'
import type { BrowserShellChatHostState } from '../../src/renderer/features/chat/host/browser-shell-chat-host-state'
import { RendererChatHostStore } from '../../src/renderer/features/chat/host/renderer-chat-host-store'
import { buildChatConversationIndexEntries } from '../../src/renderer/features/chat/host/chat-conversation-index-sync'
import { decodeChatHostCheckpoint, encodeChatHostCheckpoint, prepareChatHostCheckpointRestore, restoreChatHostCheckpoint } from '../../src/renderer/features/chat/host/renderer-chat-host-checkpoint'

const scope = { windowId: 7, profileId: 'profile-a', spaceId: 'space-a', partition: 'profile-a', private: false }
const limit = 1024 * 1024
function state(): BrowserShellChatHostState {
  return { ...createEmptyChatConversationsState(), activeBrowserTabId: 51, activeBrowserViewContext: null,
    pendingSeedByBrowserTabId: {}, pendingSeedMentionContextsByBrowserTabId: {}, pendingSeedHtmlContentByBrowserTabId: {},
    pendingSeedImageAttachmentsByBrowserTabId: {}, browserTabs: [], runtimeSelectionRevision: 4,
    conversationFaviconStatusById: {}, conversationHoverPreviewTextById: {} }
}
async function fixture() {
  extras.clear()
  extras.updateExtras(51, { profileId: 'profile-a', activeConversationId: 'previous' })
  const original = state()
  original.conversationsByScopeId['no-project:profile-a:source'] = [{ id: 'chat', label: 'Old label', createdAt: 1, lastUsedAt: 1,
    inputState: { inputValue: 'unsent conversation draft' } }]
  original.pendingSeedByBrowserTabId = { 51: 'first surface', 52: 'second surface' }
  original.pendingSeedImageAttachmentsByBrowserTabId = { 51: [{ originalName: 'draft.png', dataUrl: 'data:image/png;base64,AA==' }] }
  original.activeConversationIdByBrowserTabId = { 51: 'chat' }
  original.tabExtrasById = { 51: { profileId: 'profile-a', activeConversationId: 'chat' } }
  const bytes = encodeChatHostCheckpoint(scope, original, original.tabExtrasById, limit)!
  assert(bytes)
  const initial = state(), writes: unknown[][] = []
  const store = new RendererChatHostStore(initial, undefined, { subscribe: () => () => {} }, extras,
    { persist: value => { writes.push(['persist', value]); return true },
      publishConversationIndex: async (...args) => { writes.push(['index', ...args]) } },
    async () => ({ ids: [51, 52], persistedIds: [], windowCount: 1 }))
  const prepared = await prepareChatHostCheckpointRestore(bytes, scope, initial, limit, new AbortController().signal,
    async () => buildChatConversationIndexEntries(original, original.tabExtrasById).map(entry => ({ ...entry, label: 'Fresh label' })))
  return { store, initial, original, bytes, prepared, writes, initialExtras: extras.getSnapshot() }
}

test('checkpoint installs both product owners before any persistence or notification and starts no writers', async () => {
  const f = await fixture(), seen: string[] = []
  const current = { ...f.initial, activeBrowserTabId: 999,
    browserTabs: [{ tabId: 999, title: 'Native current', url: 'about:blank', active: true }] }
  f.store.setState(current)
  const verifyPair = (kind: string) => {
    assert.equal(f.store.getSnapshot().tabExtrasById, extras.getSnapshot())
    assert.equal(extras.getExtras(51)?.activeConversationId, 'chat')
    assert.equal(f.store.getSnapshot().activeConversationIdByBrowserTabId[51], 'chat')
    seen.push(kind)
  }
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: { setItem: () => verifyPair('persistence') } } })
  const offExtras = extras.subscribe(() => verifyPair('extras')), offHost = f.store.subscribe(() => verifyPair('host'))
  try {
    assert.equal(f.store.installPreparedCheckpoint(f.prepared, current, f.initialExtras), true)
    assert.deepEqual(seen, ['persistence', 'extras', 'host'])
    assert.equal(f.store.getSnapshot().activeBrowserTabId, 999)
    assert.equal(f.store.getSnapshot().browserTabs, current.browserTabs)
    assert.equal(f.store.getSnapshot().runtimeSelectionRevision, current.runtimeSelectionRevision + 1)
    assert.deepEqual(f.store.getSnapshot().pendingSeedByBrowserTabId, f.original.pendingSeedByBrowserTabId)
    assert.deepEqual(f.store.getSnapshot().pendingSeedImageAttachmentsByBrowserTabId, f.original.pendingSeedImageAttachmentsByBrowserTabId)
    assert.equal(Object.values(f.store.getSnapshot().conversationsByScopeId)[0][0].label, 'Fresh label')
    assert.deepEqual(f.writes, [])
  } finally {
    offExtras(); offHost(); f.store.dispose()
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('cold installation publishes fresh native context with surface-local checkpoint drafts atomically', async () => {
  const f = await fixture()
  const cold = { ...f.initial, activeBrowserTabId: null, activeBrowserViewContext: null, browserTabs: [] }
  f.store.setState(cold)
  const projection = { activeBrowserTabId: 52,
    activeBrowserViewContext: { id: 'tab-slot:current', slotId: 'current', focusedBrowserTabId: 52, visibleBrowserTabIds: [51, 52] },
    browserTabs: [{ tabId: 52, title: 'Current native page', url: 'https://example.test/current', active: true }] }
  let notifications = 0
  const verify = () => {
    notifications++
    const current = f.store.getSnapshot()
    assert.equal(current.activeBrowserTabId, 52)
    assert.equal(current.activeBrowserViewContext, projection.activeBrowserViewContext)
    assert.equal(current.browserTabs, projection.browserTabs)
    assert.equal(current.tabExtrasById, extras.getSnapshot())
    assert.equal(current.pendingSeedByBrowserTabId[51], 'first surface')
    assert.equal(current.pendingSeedByBrowserTabId[52], 'second surface')
    assert.deepEqual(current.pendingSeedImageAttachmentsByBrowserTabId, f.original.pendingSeedImageAttachmentsByBrowserTabId)
  }
  const offHost = f.store.subscribe(verify), offExtras = extras.subscribe(verify)
  try {
    assert.equal(f.store.installPreparedCheckpoint(f.prepared, cold, f.initialExtras, projection), true)
    assert.equal(notifications, 2)
    assert.deepEqual(f.writes, [])
  } finally { offHost(); offExtras(); f.store.dispose() }
})

test('newer extras or host state rejects the entire stale checkpoint without publication', async () => {
  for (const changed of ['extras', 'host']) {
    const f = await fixture()
    if (changed === 'extras') extras.updateExtras(51, { activeConversationId: 'newer' })
    else f.store.setState(previous => ({ ...previous, pendingSeedByBrowserTabId: { 51: 'newer draft' } }))
    const expectedHost = f.store.getSnapshot(), expectedExtras = extras.getSnapshot()
    let notifications = 0
    const off = f.store.subscribe(() => notifications++)
    try {
      assert.equal(f.store.installPreparedCheckpoint(f.prepared, f.initial, f.initialExtras), false)
      assert.equal(f.store.getSnapshot(), expectedHost)
      assert.equal(extras.getSnapshot(), expectedExtras)
      assert.equal(notifications, 0)
      assert.deepEqual(f.writes, [])
    } finally { off(); f.store.dispose() }
  }
})

test('decoding without fresh metadata cannot authorize checkpoint installation', async () => {
  const f = await fixture()
  try {
    const decoded = decodeChatHostCheckpoint(f.bytes, scope, f.initial, limit)
    assert.throws(() => f.store.installPreparedCheckpoint(decoded, f.initial, f.initialExtras), /metadata must be prepared/)
    assert.equal(f.store.getSnapshot(), f.initial)
    assert.equal(extras.getSnapshot(), f.initialExtras)
  } finally { f.store.dispose() }
})

test('throwing extras observers still publish the committed host pair and preserve the first failure', async () => {
  const f = await fixture(), error = new Error('extras observer failed'), seen: string[] = []
  const offExtras = extras.subscribe(() => { throw error })
  const offHost = f.store.subscribe(() => { seen.push('host-one'); throw new Error('later host error') })
  const offHostTwo = f.store.subscribe(() => { seen.push('host-two') })
  try {
    assert.throws(() => f.store.installPreparedCheckpoint(f.prepared, f.initial, f.initialExtras), value => value === error)
    assert.equal(f.store.getSnapshot().tabExtrasById, extras.getSnapshot())
    assert.deepEqual(seen, ['host-one', 'host-two'])
    assert.deepEqual(f.writes, [])
  } finally { offExtras(); offHost(); offHostTwo(); f.store.dispose() }
})

test('both owners reject reentrant writes and service starts until all restore notifications finish', async () => {
  const f = await fixture(), seen: string[] = []
  const probe = (kind: string) => {
    seen.push(kind)
    assert.equal(f.store.getSnapshot().tabExtrasById, extras.getSnapshot())
    assert.throws(() => f.store.setState(f.initial), /paused/)
    assert.throws(() => extras.updateExtras(51, { activeConversationId: 'stale' }), /installing a checkpoint/)
    assert.throws(() => extras.clear(), /installing a checkpoint/)
    assert.equal(f.store.start(), false)
    assert.equal(f.store.resumeFromCheckpoint(), false)
    assert.equal(f.store.installPreparedCheckpoint(f.prepared, f.store.getSnapshot(), extras.getSnapshot()), false)
  }
  const offExtras = extras.subscribe(() => probe('extras')), offHost = f.store.subscribe(() => probe('host'))
  try {
    assert.equal(f.store.installPreparedCheckpoint(f.prepared, f.initial, f.initialExtras), true)
    assert.deepEqual(seen, ['extras', 'host'])
  } finally { offExtras(); offHost(); f.store.dispose() }
})

test('disposal during restore prevents an acknowledgement and cannot restart the retired owner by reinstalling', async () => {
  const f = await fixture(), off = extras.subscribe(() => { f.store.dispose() })
  try {
    assert.throws(() => f.store.installPreparedCheckpoint(f.prepared, f.initial, f.initialExtras), /revoked/)
    assert.equal(f.store.getSnapshot().tabExtrasById, extras.getSnapshot())
    assert.equal(f.store.installPreparedCheckpoint(f.prepared, f.store.getSnapshot(), extras.getSnapshot()), false)
    assert.equal(f.store.resumeFromCheckpoint(), false)
  } finally { off(); f.store.dispose() }
})

test('starting after installation uses cached metadata authority, not a replayed user write', async () => {
  const f = await fixture()
  try {
    assert.equal(f.store.installPreparedCheckpoint(f.prepared, f.initial, f.initialExtras), true)
    assert.equal(f.store.start(), true)
    await new Promise<void>(resolve => setImmediate(resolve))
    const indexWrite = f.writes.find(write => write[0] === 'index')!
    assert(indexWrite)
    assert.equal(indexWrite[3], true, 'Fresh metadata remains cached after the pair was installed')
    assert.equal(indexWrite[4], scope.profileId)
    assert.equal(f.store.installPreparedCheckpoint(f.prepared, f.store.getSnapshot(), extras.getSnapshot()), false)
  } finally { f.store.dispose() }
})

test('a reentrant installation cannot overtake an in-progress host or extras update', async () => {
  for (const owner of ['host', 'extras']) {
    const f = await fixture()
    let attempts = 0
    const install = () => {
      attempts++
      assert.equal(f.store.installPreparedCheckpoint(f.prepared, f.store.getSnapshot(), extras.getSnapshot()), false)
      return 'newer binding'
    }
    try {
      if (owner === 'host') f.store.setState(previous => ({ ...previous, pendingSeedByBrowserTabId: { 51: install() } }))
      else extras.updateExtras(51, { get activeConversationId() { return install() } })
      assert.equal(attempts, 1)
      assert.equal(f.store.getSnapshot().activeConversationIdByBrowserTabId[51], undefined)
      assert.deepEqual(f.writes, [])
    } finally { f.store.dispose() }
  }
})

test('500 tab bindings install as one snapshot publication per owner, not per-tab writes', async () => {
  const f = await fixture(), original = { ...f.original, tabExtrasById: Object.fromEntries(
    Array.from({ length: 500 }, (_, i) => [i + 1, { profileId: scope.profileId }]),
  ) }
  const bytes = encodeChatHostCheckpoint(scope, original, original.tabExtrasById, limit)!
  const prepared = await prepareChatHostCheckpointRestore(bytes, scope, f.initial, limit, new AbortController().signal,
    async () => buildChatConversationIndexEntries(original, original.tabExtrasById))
  let hostPublications = 0, extrasPublications = 0
  const offHost = f.store.subscribe(() => { hostPublications++ })
  const offExtras = extras.subscribe(() => { extrasPublications++ })
  try {
    assert.equal(f.store.installPreparedCheckpoint(prepared, f.initial, f.initialExtras), true)
    assert.equal(Object.keys(extras.getSnapshot()).length, 500)
    assert.equal(hostPublications, 1)
    assert.equal(extrasPublications, 1)
    assert.deepEqual(f.writes, [])
  } finally { offHost(); offExtras(); f.store.dispose() }
})

test('an empty checkpoint needs no durable metadata query but still installs an atomic pair', async () => {
  const f = await fixture(), original = state()
  const bytes = encodeChatHostCheckpoint(scope, original, {}, limit)!
  const prepared = await prepareChatHostCheckpointRestore(bytes, scope, f.initial, limit, new AbortController().signal,
    async () => { assert.fail('Empty checkpoint must not query durable storage') })
  try {
    assert.equal(f.store.installPreparedCheckpoint(prepared, f.initial, f.initialExtras), true)
    assert.deepEqual(f.store.getSnapshot().tabExtrasById, {})
    assert.equal(f.store.getSnapshot().tabExtrasById, extras.getSnapshot())
  } finally { f.store.dispose() }
})

test('the product restore boundary installs the real owners only after complete metadata preparation', async () => {
  const f = await fixture()
  try {
    await restoreChatHostCheckpoint(f.bytes, scope, limit, new AbortController().signal, f.store, extras, async () => {
      assert.equal(f.store.getSnapshot(), f.initial)
      assert.equal(extras.getSnapshot(), f.initialExtras)
      return buildChatConversationIndexEntries(f.original, f.original.tabExtrasById)
    })
    assert.equal(f.store.getSnapshot().tabExtrasById, extras.getSnapshot())
    assert.equal(extras.getExtras(51)?.activeConversationId, 'chat')
    assert.deepEqual(f.writes, [])
  } finally { f.store.dispose() }
})

test('the product restore boundary cannot overwrite owners changed during an awaited lookup', async () => {
  for (const changed of ['extras', 'host', 'cancellation', 'dispose']) {
    const f = await fixture(), abort = new AbortController()
    let expectedHost = f.initial, expectedExtras = f.initialExtras
    try {
      await assert.rejects(restoreChatHostCheckpoint(f.bytes, scope, limit, abort.signal, f.store, extras, async () => {
        await Promise.resolve()
        if (changed === 'extras') extras.updateExtras(51, { activeConversationId: 'newer' })
        if (changed === 'host') f.store.setState(previous => ({ ...previous, pendingSeedByBrowserTabId: { 51: 'newer' } }))
        if (changed === 'cancellation') abort.abort()
        if (changed === 'dispose') f.store.dispose()
        expectedHost = f.store.getSnapshot(); expectedExtras = extras.getSnapshot()
        return buildChatConversationIndexEntries(f.original, f.original.tabExtrasById)
      }))
      assert.equal(f.store.getSnapshot(), expectedHost)
      assert.equal(extras.getSnapshot(), expectedExtras)
      assert.deepEqual(f.writes, [])
    } finally { f.store.dispose() }
  }
})

test('installing into a checkpoint-paused owner does not implicitly resume its services', async () => {
  const f = await fixture()
  try {
    f.store.start()
    await new Promise<void>(resolve => setImmediate(resolve))
    const expected = f.store.tryPauseForCheckpoint()
    assert(expected)
    const writes = f.writes.length
    assert.equal(f.store.installPreparedCheckpoint(f.prepared, expected, extras.getSnapshot()), true)
    assert.equal(f.writes.length, writes)
    assert.equal(f.store.start(), false)
    assert.throws(() => f.store.setState(f.initial), /paused/)
    assert.equal(f.store.resumeFromCheckpoint(), true)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert(f.writes.length > writes)
    assert.equal(f.store.getSnapshot().tabExtrasById, extras.getSnapshot())
  } finally { f.store.dispose() }
})

test('a failed observer leaves a consistent pair and permits an explicit restore retry after cleanup', async () => {
  const f = await fixture(), failure = new Error('transient observer failure')
  const off = extras.subscribe(() => { throw failure })
  const lookup = async () => buildChatConversationIndexEntries(f.original, f.original.tabExtrasById)
  try {
    await assert.rejects(restoreChatHostCheckpoint(f.bytes, scope, limit, new AbortController().signal, f.store, extras, lookup),
      error => error === failure)
    assert.equal(f.store.getSnapshot().tabExtrasById, extras.getSnapshot())
    off()
    await restoreChatHostCheckpoint(f.bytes, scope, limit, new AbortController().signal, f.store, extras, lookup)
    assert.equal(f.store.getSnapshot().tabExtrasById, extras.getSnapshot())
    assert.deepEqual(f.writes, [])
  } finally { off(); f.store.dispose() }
})
