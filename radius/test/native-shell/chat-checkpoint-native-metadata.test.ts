import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import type { createRadiusProductCheckpointOwner } from '../../src/renderer/browser-runtime/radius-product-checkpoint-owner'
import { createEmptyChatConversationsState } from '../../src/renderer/features/chat/context/chat-conversations-state'
import type { BrowserShellChatHostState } from '../../src/renderer/features/chat/host/browser-shell-chat-host-state'
import { RendererChatHostStore, type RendererChatHostPersistenceHost } from '../../src/renderer/features/chat/host/renderer-chat-host-store'
import * as checkpoint from '../../src/renderer/features/chat/host/renderer-chat-host-checkpoint'
import { buildChatConversationIndexEntries } from '../../src/renderer/features/chat/host/chat-conversation-index-sync'
import { browserShellTabExtrasStore as extras } from '../../src/renderer/features/tabs/state/tab-extras-store'
import { browserShellTabExtrasFromMetadata, browserShellMetadataHasPersistentTabIdentity,
  resolveBrowserShellTabExtrasSync } from '../../src/shared/tabs/tab-extras'
import * as projection from '../../src/renderer/features/tabs/runtime/renderer-chat-browser-projection'
import { observedTabState } from './fixtures/observed-tab-state'
import type { BrowserShellChatConversationIndexEntry, ChatConversationsLookupRequest } from '../../src/shared/chat/history-contracts'
import { createProjectRecord, withProjectWorkspace } from '../../src/renderer/features/chat/lib/chat-project-domain'
import { openAgentChatDatabase } from '../../src/main/lib/chat/chat-sqlite'
import { SqliteChatConversationIndexStore } from '../../src/main/lib/chat/chat-conversation-index'

const executable = ts.transpileModule(readFileSync(new URL('../../src/renderer/browser-runtime/radius-product-checkpoint-owner.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const scope = { windowId: 7, profileId: 'work', spaceId: 'space', partition: 'persist:work', private: false }
const state = (): BrowserShellChatHostState => ({ ...createEmptyChatConversationsState(),
  activeBrowserTabId: null, activeBrowserViewContext: null, browserTabs: [], runtimeSelectionRevision: 0,
  pendingSeedByBrowserTabId: {}, pendingSeedMentionContextsByBrowserTabId: {}, pendingSeedHtmlContentByBrowserTabId: {},
  pendingSeedImageAttachmentsByBrowserTabId: {}, conversationFaviconStatusById: {}, conversationHoverPreviewTextById: {} })

function fixture(metadata: unknown, configure: (original: BrowserShellChatHostState) => void = () => {}) {
  extras.clear()
  const original = state()
  original.tabExtrasById = {
    51: { profileId: 'work', startChatRuntime: { provider: 'codex-bridge', model: 'checkpoint-model', revision: 1,
      intelligenceLevel: 'high', speed: 'standard', agentExecutionMode: 'no-project-browsing' },
      startChatRuntimePinned: true, worktreeError: 'old error' },
    81: { profileId: 'work', projectPath: '/other-window', projectLabel: 'Other window' },
  }
  original.pendingSeedByBrowserTabId = { 51: 'first draft', 81: 'other surface draft' }
  original.pendingSeedImageAttachmentsByBrowserTabId = { 51: [{ originalName: 'draft.png', dataUrl: 'data:image/png;base64,AA==' }] }
  configure(original)
  const indexed = buildChatConversationIndexEntries(original, original.tabExtrasById)
  let lookup: (request: ChatConversationsLookupRequest) => Promise<BrowserShellChatConversationIndexEntry[] | null> = async () => indexed
  const bytes = checkpoint.encodeChatHostCheckpoint(scope, original, original.tabExtrasById, 1024 * 1024)!
  assert(bytes)
  let native: BrowserShellElectronWebContentsCurrentWindowSnapshot = {
    revision: 2, layoutRevision: 1, ids: [51], activeTabId: 51,
    states: [observedTabState({ id: 51, url: 'about:blank', metadata })],
    handles: [], groups: [], membershipComplete: true, validation: { valid: true, issues: [] },
    layout: { slots: [], activeSlotId: null, focusedCellId: null },
  }
  let nativeReads = 0, starts = 0
  let publish: RendererChatHostPersistenceHost['publishConversationIndex'] = async () => {}
  const host = new RendererChatHostStore(state(), undefined, { subscribe: () => () => {} }, extras,
    { persist: () => true, publishConversationIndex: (...args) => publish(...args) },
    async () => ({ ids: [51], persistedIds: [81], windowCount: 2 }))
  const modules: Record<string, unknown> = {
    '@renderer/features/tabs/runtime/renderer-chat-browser-projection': projection,
    '@renderer/features/chat/host/renderer-chat-host-checkpoint': { ...checkpoint,
      restoreChatHostCheckpoint: (...args: Parameters<typeof checkpoint.restoreChatHostCheckpoint>) =>
        checkpoint.restoreChatHostCheckpoint(args[0], args[1], args[2], args[3], args[4], args[5], request => lookup(request)),
    },
    '@renderer/features/chat/host/renderer-chat-host-store': { rendererChatHostStore: host },
    '@renderer/features/tabs/state/tab-extras-store': { browserShellTabExtrasStore: extras },
    '@renderer/features/chat/host/renderer-chat-runtime-service': { rendererChatRuntimeService: {} },
    '@renderer/features/tabs/runtime/renderer-pending-open-url-service': { rendererPendingOpenUrlService: {} },
  }
  const exports = {} as { createRadiusProductCheckpointOwner: typeof createRadiusProductCheckpointOwner }
  vm.runInNewContext(executable, { exports, require: (name: string) => { assert(name in modules, name); return modules[name] } })
  const owner = exports.createRadiusProductCheckpointOwner({
    session: { getNativeSnapshot() { nativeReads++; return native } } as Parameters<typeof createRadiusProductCheckpointOwner>[0]['session'],
    bootstrap: () => undefined, readScope: async () => scope,
    async start() { starts++ }, unmount() {}, async mount() {},
  })
  return { host, owner, bytes, original,
    setLookup(next: typeof lookup) { lookup = next },
    setPublicationSink(next: typeof publish) { publish = next },
    replaceNative(patch: Partial<typeof native>) { native = { ...native, ...patch } },
    get nativeReads() { return nativeReads }, get starts() { return starts },
    dispose() { host.dispose(); extras.clear() },
  }
}

test('cold product recovery imports newer native tab choices before either owner publishes or a writer starts', async () => {
  const metadata = { radius: { tabExtras: { profileId: 'work', startChatRuntime: {
    provider: 'codex-bridge', model: 'native-model', revision: 2,
    intelligenceLevel: 'high', speed: 'standard', agentExecutionMode: 'no-project-browsing',
  }, startChatRuntimePinned: true } } }
  const f = fixture(metadata), observations: string[] = []
  const observe = () => {
    assert.equal(f.host.getSnapshot().tabExtrasById, extras.getSnapshot())
    observations.push(extras.getExtras(51)?.startChatRuntime?.model ?? 'missing')
  }
  const offHost = f.host.subscribe(observe), offExtras = extras.subscribe(observe)
  try {
    await f.owner.restore(f.bytes, new AbortController().signal)
    assert.deepEqual(observations, ['native-model', 'native-model'])
    assert.deepEqual(extras.getExtras(51), metadata.radius.tabExtras)
    const resolution = resolveBrowserShellTabExtrasSync(undefined, {
      metadataExtras: browserShellTabExtrasFromMetadata(metadata), storedExtras: extras.getExtras(51),
    }, browserShellMetadataHasPersistentTabIdentity(metadata), false)
    assert.equal(resolution.effectiveExtras?.startChatRuntime?.model, 'native-model')
    assert.deepEqual(f.host.getSnapshot().pendingSeedByBrowserTabId, f.original.pendingSeedByBrowserTabId)
    assert.deepEqual(f.host.getSnapshot().pendingSeedImageAttachmentsByBrowserTabId, f.original.pendingSeedImageAttachmentsByBrowserTabId)
    assert.deepEqual(extras.getExtras(81), f.original.tabExtrasById[81], 'One window snapshot cannot prune another window')
    assert.equal(f.nativeReads, 2, 'Cached membership for one batched lookup, then current native state at installation')
    assert.equal(f.starts, 0)
  } finally { offHost(); offExtras(); f.dispose() }
})

test('native annotation removal while cold is not resurrected from a checkpoint', async () => {
  const f = fixture({})
  try {
    await f.owner.restore(f.bytes, new AbortController().signal)
    assert.deepEqual(extras.getExtras(51), {})
    assert.deepEqual(extras.getExtras(81), f.original.tabExtrasById[81])
    assert.equal(f.host.getSnapshot().pendingSeedByBrowserTabId[51], 'first draft')
  } finally { f.dispose() }
})

test('foreign native tab annotation ownership rejects recovery before publication', async () => {
  const f = fixture({ radius: { tabExtras: { profileId: 'foreign', projectPath: '/foreign' } } })
  const before = f.host.getSnapshot(), beforeExtras = extras.getSnapshot()
  try {
    await assert.rejects(() => f.owner.restore(f.bytes, new AbortController().signal), /profile|ownership/i)
    assert.equal(f.host.getSnapshot(), before)
    assert.equal(extras.getSnapshot(), beforeExtras)
    assert.equal(f.starts, 0)
  } finally { f.dispose() }
})

function bindConversation(original: BrowserShellChatHostState) {
  original.conversationsByScopeId['no-project:work:source'] = [{ id: 'chat:bound', label: 'Existing', createdAt: 1, lastUsedAt: 2 }]
  original.activeConversationIdByBrowserTabId[51] = 'chat:bound'
  original.tabExtrasById[51].activeConversationId = 'chat:bound'
}

function addedConversation(index: number): BrowserShellChatConversationIndexEntry {
  const scopeId = 'no-project:work:new'
  return { conversationId: `chat:new-${index}`, sessionId: `chat:new-${index}`, scopeId, persistenceRootPath: scopeId,
    profileId: 'work', label: `Opened while cold ${index}`, createdAt: 3, lastUsedAt: 4, updatedAt: 4, workspaceKind: 'no-project',
    runtime: { status: 'conversation-scoped', selection: { model: 'fresh-choice' } } }
}

function newNativeTabs(entries: BrowserShellChatConversationIndexEntry[]) {
  const states = entries.map((entry, i) => observedTabState({ id: 100 + i, metadata: {
    radius: { tabExtras: { profileId: 'work' }, chat: { conversationId: entry.conversationId, profileId: 'work', scopeId: entry.scopeId } },
  } }))
  return { ids: states.map(state => state.id), states, activeTabId: states[0].id }
}

for (const count of [1, 500]) {
  test(`cold recovery imports ${count} newly bound conversations with one bounded lookup and no draft reassignment`, async () => {
    const f = fixture({}), entries = Array.from({ length: count }, (_, index) => addedConversation(index))
    f.replaceNative(newNativeTabs(entries))
    let lookups = 0
    f.setLookup(async request => {
      lookups++
      assert.deepEqual(request, { profileId: 'work', conversationIds: entries.map(entry => entry.conversationId) })
      return entries
    })
    try {
      await f.owner.restore(f.bytes, new AbortController().signal)
      assert.equal(lookups, 1)
      assert.equal(f.nativeReads, 2)
      const restored = f.host.getSnapshot()
      assert.equal(restored.conversationsByScopeId[entries[0].scopeId].length, count)
      for (let i = 0; i < count; i++) {
        assert.equal(restored.activeConversationIdByBrowserTabId[100 + i], entries[i].conversationId)
        assert.equal(extras.getExtras(100 + i)?.activeConversationId, entries[i].conversationId)
        assert.equal(restored.runtimeByConversationId[entries[i].conversationId].model, 'fresh-choice')
      }
      assert.deepEqual(restored.pendingSeedByBrowserTabId, f.original.pendingSeedByBrowserTabId)
      assert.deepEqual(restored.pendingSeedImageAttachmentsByBrowserTabId, f.original.pendingSeedImageAttachmentsByBrowserTabId)
      assert.equal(f.starts, 0)
    } finally { f.dispose() }
  })
}

test('two new tabs sharing a conversation deduplicate the durable request and catalog entry', async () => {
  const f = fixture({}), entry = addedConversation(0)
  f.replaceNative(newNativeTabs([entry, entry]))
  f.setLookup(async request => { assert.deepEqual(request.conversationIds, [entry.conversationId]); return [entry] })
  try {
    await f.owner.restore(f.bytes, new AbortController().signal)
    assert.equal(f.host.getSnapshot().conversationsByScopeId[entry.scopeId].length, 1)
    assert.equal(extras.getExtras(100)?.activeConversationId, entry.conversationId)
    assert.equal(extras.getExtras(101)?.activeConversationId, entry.conversationId)
  } finally { f.dispose() }
})

for (const kind of ['project', 'scratch'] as const) {
  test(`a newly bound ${kind} conversation preserves its durable root and native annotations`, async () => {
    const f = fixture({}), entry = addedConversation(0)
    entry.workspaceKind = kind
    entry.persistenceRootPath = kind === 'project' ? '/project' : 'browser-shell:scratch:work:new'
    if (kind === 'project') Object.assign(entry, { projectPath: '/project', projectId: 'project:%2Fproject', projectLabel: 'Project', scopeId: 'scope:project:/project' })
    const native = newNativeTabs([entry])
    native.states[0] = observedTabState({ id: 100, metadata: { radius: {
      tabExtras: { profileId: 'work', persistenceRootPath: entry.persistenceRootPath, ...(kind === 'project' ? { projectPath: '/project' } : {}) },
      chat: { conversationId: entry.conversationId, scopeId: entry.scopeId, persistenceRootPath: entry.persistenceRootPath },
    } } })
    f.replaceNative(native)
    f.setLookup(async () => [entry])
    try {
      await f.owner.restore(f.bytes, new AbortController().signal)
      const state = f.host.getSnapshot()
      const projected = buildChatConversationIndexEntries(state, state.tabExtrasById).find(value => value.conversationId === entry.conversationId)
      assert.equal(projected?.persistenceRootPath, entry.persistenceRootPath)
      assert.equal(projected?.workspaceKind, kind)
      assert.equal(projected?.projectId, entry.projectId)
      assert.equal(extras.getExtras(100)?.persistenceRootPath, entry.persistenceRootPath)
    } finally { f.dispose() }
  })
}

test('new bindings and checkpoint conversations share one fresh lookup', async () => {
  const f = fixture({}, bindConversation), entry = addedConversation(0)
  const prior = buildChatConversationIndexEntries(f.original, f.original.tabExtrasById)
  const native = newNativeTabs([entry])
  native.ids.unshift(51)
  native.states.unshift(observedTabState({ id: 51, metadata: { radius: { tabExtras: { profileId: 'work' },
    chat: { conversationId: prior[0].conversationId, profileId: 'work', scopeId: prior[0].scopeId } } } }))
  f.replaceNative(native)
  let reads = 0
  f.setLookup(async request => {
    reads++
    assert.deepEqual(request.conversationIds, [prior[0].conversationId, entry.conversationId])
    return [...prior.map(value => ({ ...value, label: 'Renamed while cold' })), entry]
  })
  try {
    await f.owner.restore(f.bytes, new AbortController().signal)
    assert.equal(reads, 1)
    assert.equal(f.host.getSnapshot().conversationsByScopeId[prior[0].scopeId][0].label, 'Renamed while cold')
    assert.equal(f.host.getSnapshot().pendingSeedByBrowserTabId[51], 'first draft')
  } finally { f.dispose() }
})

for (const field of ['conversationId', 'scopeId'] as const) {
  test(`new durable ${field} cannot install prototype keys into product maps`, async () => {
    const f = fixture({}), entry = addedConversation(0)
    entry[field] = '__proto__'
    if (field === 'conversationId') entry.sessionId = entry.conversationId
    f.replaceNative(newNativeTabs([entry]))
    f.setLookup(async () => [entry])
    const before = f.host.getSnapshot()
    try {
      await assert.rejects(() => f.owner.restore(f.bytes, new AbortController().signal), /ownership/)
      assert.equal(f.host.getSnapshot(), before)
    } finally { f.dispose() }
  })
}

for (const change of ['unauthorized', 'foreign', 'foreign-scope', 'unexpected', 'rebound-during-lookup', 'removed-during-lookup', 'closed-during-lookup', 'unrepresentable-root', 'cancelled'] as const) {
  test(`new cold binding ${change} cannot publish a partial catalog or restart writers`, async () => {
    const f = fixture({}), entry = addedConversation(0), controller = new AbortController()
    f.replaceNative(newNativeTabs([entry]))
    f.setLookup(async () => {
      if (change === 'unauthorized') return null
      if (change === 'foreign') return [{ ...entry, profileId: 'foreign' }]
      if (change === 'foreign-scope') return [{ ...entry, scopeId: 'no-project:foreign:new' }]
      if (change === 'unexpected') return [addedConversation(1)]
      if (change === 'rebound-during-lookup') f.replaceNative(newNativeTabs([addedConversation(1)]))
      if (change === 'removed-during-lookup') f.replaceNative({ states: [observedTabState({ id: 100 })] })
      if (change === 'closed-during-lookup') f.replaceNative({ ids: [], states: [], activeTabId: null })
      if (change === 'unrepresentable-root') return [{ ...entry, persistenceRootPath: '/moved-root' }]
      if (change === 'cancelled') controller.abort()
      return [entry]
    })
    const before = f.host.getSnapshot(), beforeExtras = extras.getSnapshot()
    try {
      await assert.rejects(() => f.owner.restore(f.bytes, controller.signal))
      assert.equal(f.host.getSnapshot(), before)
      assert.equal(extras.getSnapshot(), beforeExtras)
      assert.equal(f.starts, 0)
    } finally { f.dispose() }
  })
}

test('unchanged native conversation ownership preserves surface bindings while refreshing all persisted annotations', async () => {
  const runtime = { provider: 'codex-bridge', model: 'native-model', intelligenceLevel: 'high', speed: 'standard', agentExecutionMode: 'no-project-browsing', revision: 2 }
  const f = fixture({ radius: { tabExtras: { profileId: 'work', startChatRuntime: runtime },
    chat: { conversationId: 'chat:bound', profileId: 'work', scopeId: 'no-project:work:source' } } }, bindConversation)
  try {
    await f.owner.restore(f.bytes, new AbortController().signal)
    assert.deepEqual(extras.getExtras(51), { profileId: 'work', startChatRuntime: runtime, activeConversationId: 'chat:bound' })
    assert.equal(f.host.getSnapshot().activeConversationIdByBrowserTabId[51], 'chat:bound')
    assert.deepEqual(f.host.getSnapshot().pendingSeedByBrowserTabId, f.original.pendingSeedByBrowserTabId)
    assert.equal(f.starts, 0)
  } finally { f.dispose() }
})

for (const unavailable of ['deleted', 'transferred-away'] as const) {
  test(`one ${unavailable} durable conversation cannot block a whole host or be resurrected by resumed writers`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'radius-unavailable-conversation-'))
    const f = fixture({ radius: { tabExtras: { profileId: 'work' }, chat: { conversationId: 'chat:bound',
      profileId: 'work', scopeId: 'no-project:work:source' } } }, original => {
      bindConversation(original)
      original.conversationsByScopeId['no-project:work:source'][0].inputState = { inputValue: 'local unsent draft', inputHtmlValue: '<b>local unsent draft</b>' }
      original.conversationsByScopeId['no-project:work:source'].push({ id: 'chat:healthy', label: 'Healthy', createdAt: 3, lastUsedAt: 4 })
    })
    try {
      const db = openAgentChatDatabase({ dbPath: join(directory, 'chat.sqlite') })
      const index = new SqliteChatConversationIndexStore(db)
      const entries = buildChatConversationIndexEntries(f.original, f.original.tabExtrasById).map(entry => ({ ...entry, profileId: 'work' }))
      index.upsertMany({ conversations: entries })
      if (unavailable === 'deleted') db.prepare('DELETE FROM chat_conversations WHERE conversation_id = ?').run('chat:bound')
      else index.upsertMany({ conversations: [{ ...entries.find(entry => entry.conversationId === 'chat:bound')!, profileId: 'foreign', label: 'Foreign owner' }] })
      let reads = 0
      f.setLookup(async request => { reads++; return index.getByConversationIds(request) })
      const published: string[] = []
      f.setPublicationSink(async (conversations, backfillRuntime, cachedMetadata, cachedMetadataProfileId) => {
        published.push(...conversations.map(entry => entry.conversationId))
        index.upsertMany({ conversations, backfillRuntime, cachedMetadata, cachedMetadataProfileId })
      })
      await f.owner.restore(f.bytes, new AbortController().signal)
      assert.equal(reads, 1)
      const restored = f.host.getSnapshot()
      assert.deepEqual(restored.conversationsByScopeId['no-project:work:source'].map(chat => chat.id), ['chat:healthy'])
      assert.deepEqual(restored.unavailableConversationsById?.['chat:bound'][0], {
        scopeId: 'no-project:work:source', location: 'open', conversation: f.original.conversationsByScopeId['no-project:work:source'][0],
      })
      assert.deepEqual(extras.getExtras(81), f.original.tabExtrasById[81])
      assert.equal(restored.activeConversationIdByBrowserTabId[51], 'chat:bound', 'Mirror the native route without inventing an authorized transcript')
      const bytes = checkpoint.encodeChatHostCheckpoint(scope, restored, extras.getSnapshot(), 1024 * 1024)!
      assert(bytes)
      assert.deepEqual(checkpoint.decodeChatHostCheckpoint(bytes, scope, state(), 1024 * 1024).unavailableConversationsById,
        restored.unavailableConversationsById, 'Local recovery data survives another cold lifetime')
      f.host.start()
      await new Promise<void>(resolve => setImmediate(resolve))
      assert(published.includes('chat:healthy'))
      assert(!published.includes('chat:bound'), 'Unavailable local recovery data has no index-write authority')
      assert.equal(index.getByConversationId('chat:bound')?.profileId, unavailable === 'deleted' ? undefined : 'foreign')
      assert.equal(index.getByConversationId('chat:bound')?.label, unavailable === 'deleted' ? undefined : 'Foreign owner')
    } finally { f.dispose(); await rm(directory, { recursive: true, force: true }) }
  })
}

test('an unavailable native binding with no previous local record is represented without inventing a conversation', async () => {
  const f = fixture({})
  f.replaceNative(newNativeTabs([addedConversation(0)]))
  f.setLookup(async () => [])
  try {
    await f.owner.restore(f.bytes, new AbortController().signal)
    assert.deepEqual(f.host.getSnapshot().unavailableConversationsById, { 'chat:new-0': [] })
    assert.deepEqual(buildChatConversationIndexEntries(f.host.getSnapshot(), extras.getSnapshot()), [])
    assert.equal(extras.getExtras(100)?.activeConversationId, 'chat:new-0')
  } finally { f.dispose() }
})

test('a later authorized cold lookup restores the retained draft in the current durable scope', async () => {
  const metadata = { radius: { tabExtras: { profileId: 'work' }, chat: { conversationId: 'chat:bound',
    profileId: 'work', scopeId: 'no-project:work:source' } } }
  const f = fixture(metadata, original => {
    bindConversation(original)
    original.conversationsByScopeId['no-project:work:source'][0].inputState = { inputValue: 'preserved draft' }
  })
  const entry = buildChatConversationIndexEntries(f.original, f.original.tabExtrasById)[0]
  f.setLookup(async () => [])
  try {
    await f.owner.restore(f.bytes, new AbortController().signal)
    const first = f.host.getSnapshot()
    const bytes = checkpoint.encodeChatHostCheckpoint(scope, first, extras.getSnapshot(), 1024 * 1024)!
    assert(bytes)
    f.setLookup(async request => { assert.deepEqual(request.conversationIds, ['chat:bound']); return [{ ...entry, label: 'Available again' }] })
    await f.owner.restore(bytes, new AbortController().signal)
    const restored = f.host.getSnapshot()
    assert.deepEqual(restored.unavailableConversationsById, {})
    assert.equal(restored.conversationsByScopeId[entry.scopeId][0].label, 'Available again')
    assert.equal(restored.conversationsByScopeId[entry.scopeId][0].inputState?.inputValue, 'preserved draft')
    assert.equal(first.unavailableConversationsById?.['chat:bound'][0].conversation.inputState?.inputValue, 'preserved draft')
  } finally { f.dispose() }
})

for (const mutation of ['rebound', 'removed-binding', 'foreign-scope', 'foreign-profile', 'workspace-moved'] as const) {
  test(`cold ${mutation} is rejected atomically rather than attaching an old transcript to a new owner`, async () => {
    const chat = { conversationId: mutation === 'rebound' ? 'chat:new-owner' : 'chat:bound',
      profileId: mutation === 'foreign-profile' ? 'foreign' : 'work',
      scopeId: mutation === 'foreign-scope' ? 'no-project:foreign:source' : 'no-project:work:source' }
    const f = fixture({ radius: { tabExtras: { profileId: 'work', ...(mutation === 'workspace-moved' ? { projectPath: '/new-project' } : {}) },
      ...(mutation === 'removed-binding' ? {} : { chat }) } }, bindConversation)
    const before = f.host.getSnapshot(), beforeExtras = extras.getSnapshot()
    try {
      await assert.rejects(() => f.owner.restore(f.bytes, new AbortController().signal), /ownership/i)
      assert.equal(f.host.getSnapshot(), before)
      assert.equal(extras.getSnapshot(), beforeExtras)
      assert.equal(f.starts, 0)
    } finally { f.dispose() }
  })
}

test('a newly bound native conversation requires fresh product preparation rather than an unchecked import', async () => {
  const f = fixture({ radius: { chat: { conversationId: 'chat:new-owner', profileId: 'work' } } })
  const before = f.host.getSnapshot(), beforeExtras = extras.getSnapshot()
  try {
    await assert.rejects(() => f.owner.restore(f.bytes, new AbortController().signal), /ownership/i)
    assert.equal(f.host.getSnapshot(), before)
    assert.equal(extras.getSnapshot(), beforeExtras)
  } finally { f.dispose() }
})

for (const invalid of ['incomplete', 'invalid', 'missing-state', 'duplicate-id', 'duplicate-state'] as const) {
  test(`cold ${invalid} native observations cannot partially install a product checkpoint`, async () => {
    const f = fixture({})
    if (invalid === 'incomplete') f.replaceNative({ membershipComplete: false })
    if (invalid === 'invalid') f.replaceNative({ validation: { valid: false, issues: [] } })
    if (invalid === 'missing-state') f.replaceNative({ states: [] })
    if (invalid === 'duplicate-id') f.replaceNative({ ids: [51, 51] })
    if (invalid === 'duplicate-state') f.replaceNative({ states: [observedTabState({ id: 51 }), observedTabState({ id: 51 })] })
    const before = f.host.getSnapshot(), beforeExtras = extras.getSnapshot()
    try {
      await assert.rejects(() => f.owner.restore(f.bytes, new AbortController().signal), /native/i)
      assert.equal(f.host.getSnapshot(), before)
      assert.equal(extras.getSnapshot(), beforeExtras)
    } finally { f.dispose() }
  })
}

function bindProjectConversation(original: BrowserShellChatHostState, count = 1) {
  const project = createProjectRecord('/old-project', 'Old project', 1)
  original.projectsById[project.id] = project
  original.conversationsByScopeId['scope:project:/old-project'] = Array.from({ length: count }, (_, index) =>
    withProjectWorkspace({ id: `chat:project-${index}`, label: 'Old chat', createdAt: 1, lastUsedAt: 2,
      inputState: { inputValue: `unsent ${index}`, inputHtmlValue: `<b>unsent ${index}</b>` } }, project))
  original.activeConversationIdByBrowserTabId[51] = 'chat:project-0'
  original.tabExtrasById[51] = { profileId: 'work', activeConversationId: 'chat:project-0',
    projectPath: '/old-project', workspaceKind: 'project', persistenceRootPath: '/old-project' }
}

function relocatedEntries(original: BrowserShellChatHostState) {
  return buildChatConversationIndexEntries(original, original.tabExtrasById).map(entry => ({ ...entry, profileId: 'work',
    scopeId: 'scope:project:/new-project', projectId: 'project:%2Fnew-project', projectPath: '/new-project',
    projectLabel: 'New project', persistenceRootPath: '/new-project', label: `Moved ${entry.conversationId}` }))
}

function relocatedNative() {
  return { radius: {
    tabExtras: { profileId: 'work', projectPath: '/new-project', workspaceKind: 'project', persistenceRootPath: '/new-project' },
    chat: { conversationId: 'chat:project-0', profileId: 'work', scopeId: 'scope:project:/new-project',
      projectPath: '/new-project', persistenceRootPath: '/new-project' },
  } }
}

for (const count of [1, 500]) {
  test(`cold recovery relocates ${count} authorized conversations with one batched lookup without losing drafts`, async () => {
    const f = fixture(relocatedNative(), original => bindProjectConversation(original, count))
    const entries = relocatedEntries(f.original)
    let reads = 0, publications = 0
    f.setLookup(async request => { reads++; assert.equal(request.conversationIds.length, count); return entries })
    const off = f.host.subscribe(() => { publications++; assert.equal(f.host.getSnapshot().tabExtrasById, extras.getSnapshot()) })
    try {
      await f.owner.restore(f.bytes, new AbortController().signal)
      const restored = f.host.getSnapshot()
      assert.equal(reads, 1)
      assert.equal(publications, 1)
      assert.equal(restored.conversationsByScopeId['scope:project:/old-project']?.length ?? 0, 0)
      const conversations = restored.conversationsByScopeId['scope:project:/new-project']
      assert.equal(conversations.length, count)
      for (let index = 0; index < count; index++) {
        assert.deepEqual(conversations[index].inputState, { inputValue: `unsent ${index}`, inputHtmlValue: `<b>unsent ${index}</b>` })
        assert.equal(conversations[index].workspace?.cwdPath, '/new-project')
      }
      assert.equal(restored.activeConversationIdByBrowserTabId[51], 'chat:project-0')
      assert.equal(extras.getExtras(51)?.projectPath, '/new-project')
      assert.deepEqual(restored.pendingSeedByBrowserTabId, f.original.pendingSeedByBrowserTabId)
      assert.deepEqual(restored.pendingSeedImageAttachmentsByBrowserTabId, f.original.pendingSeedImageAttachmentsByBrowserTabId)
      assert.deepEqual(extras.getExtras(81), f.original.tabExtrasById[81])
      assert.equal(f.starts, 0)
    } finally { off(); f.dispose() }
  })
}

for (const mutation of ['rebound', 'unbound'] as const) {
  test(`cold native ${mutation} without a pending surface seed recovers without replaying an old binding`, async () => {
    const entry = addedConversation(0)
    const metadata = { radius: { tabExtras: { profileId: 'work' }, ...(mutation === 'rebound' ? { chat: {
      conversationId: entry.conversationId, profileId: 'work', scopeId: entry.scopeId,
    } } : {}) } }
    const f = fixture(metadata, original => {
      bindConversation(original)
      original.pendingSeedByBrowserTabId[51] = null
      original.pendingSeedImageAttachmentsByBrowserTabId[51] = []
      original.conversationsByScopeId['no-project:work:source'][0].inputState = { inputValue: 'belongs to old transcript' }
    })
    const prior = buildChatConversationIndexEntries(f.original, f.original.tabExtrasById)
    f.setLookup(async request => {
      assert.deepEqual(request.conversationIds, mutation === 'rebound' ? ['chat:bound', entry.conversationId] : ['chat:bound'])
      return mutation === 'rebound' ? [...prior, entry] : prior
    })
    try {
      await f.owner.restore(f.bytes, new AbortController().signal)
      const restored = f.host.getSnapshot()
      assert.equal(restored.activeConversationIdByBrowserTabId[51], mutation === 'rebound' ? entry.conversationId : undefined)
      assert.equal(extras.getExtras(51)?.activeConversationId, mutation === 'rebound' ? entry.conversationId : undefined)
      assert.deepEqual(restored.conversationsByScopeId['no-project:work:source'][0].inputState, { inputValue: 'belongs to old transcript' })
      if (mutation === 'rebound') assert.equal(restored.conversationsByScopeId[entry.scopeId][0].inputState, undefined)
      assert.equal(f.starts, 0)
    } finally { f.dispose() }
  })
}

test('a relocated durable root does not override a contradictory current native binding', async () => {
  const f = fixture({ radius: { tabExtras: { profileId: 'work', projectPath: '/old-project' },
    chat: { conversationId: 'chat:project-0', scopeId: 'scope:project:/old-project' } } }, bindProjectConversation)
  f.setLookup(async () => relocatedEntries(f.original))
  const before = f.host.getSnapshot(), beforeExtras = extras.getSnapshot()
  try {
    await assert.rejects(() => f.owner.restore(f.bytes, new AbortController().signal), /ownership/)
    assert.equal(f.host.getSnapshot(), before)
    assert.equal(extras.getSnapshot(), beforeExtras)
  } finally { f.dispose() }
})

test('cold relocation follows real SQLite authority and resumed writers cannot undo a later rename', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-cold-relocation-'))
  const f = fixture(relocatedNative(), bindProjectConversation)
  try {
    const index = new SqliteChatConversationIndexStore(openAgentChatDatabase({ dbPath: join(directory, 'chat.sqlite') }))
    index.upsertMany({ conversations: buildChatConversationIndexEntries(f.original, f.original.tabExtrasById) })
    const moved = relocatedEntries(f.original)
    index.upsertMany({ conversations: moved })
    let reads = 0, publications = 0
    f.setLookup(async request => {
      reads++
      const fresh = index.getByConversationIds(request)
      index.upsertMany({ conversations: moved.map(entry => ({ ...entry, label: 'Renamed after the read' })) })
      return fresh
    })
    f.setPublicationSink(async (conversations, backfillRuntime, cachedMetadata, cachedMetadataProfileId) => {
      publications++
      assert.equal(cachedMetadata, true)
      index.upsertMany({ conversations, backfillRuntime, cachedMetadata, cachedMetadataProfileId })
    })
    await f.owner.restore(f.bytes, new AbortController().signal)
    assert.equal(publications, 0, 'Preparation and installation cannot start metadata writers')
    assert.equal(reads, 1)
    f.host.start()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert(publications > 0)
    const durable = index.getByConversationId('chat:project-0')
    assert.equal(durable?.scopeId, 'scope:project:/new-project')
    assert.equal(durable?.persistenceRootPath, '/new-project')
    assert.equal(durable?.label, 'Renamed after the read')
    assert.equal(f.host.getSnapshot().conversationsByScopeId['scope:project:/new-project'][0].inputState?.inputValue, 'unsent 0')
    assert.equal(f.host.getSnapshot().pendingSeedByBrowserTabId[51], 'first draft')
  } finally { f.dispose(); await rm(directory, { recursive: true, force: true }) }
})
