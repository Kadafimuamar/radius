import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import type { createRadiusProductCheckpointOwner } from '../../src/renderer/browser-runtime/radius-product-checkpoint-owner'
import { createEmptyChatConversationsState } from '../../src/renderer/features/chat/context/chat-conversations-state'
import type { BrowserShellChatHostState } from '../../src/renderer/features/chat/host/browser-shell-chat-host-state'
import { RendererChatHostStore } from '../../src/renderer/features/chat/host/renderer-chat-host-store'
import * as checkpoint from '../../src/renderer/features/chat/host/renderer-chat-host-checkpoint'
import { buildChatConversationIndexEntries } from '../../src/renderer/features/chat/host/chat-conversation-index-sync'
import { browserShellTabExtrasStore as extras } from '../../src/renderer/features/tabs/state/tab-extras-store'
import { browserShellTabExtrasFromMetadata, browserShellMetadataHasPersistentTabIdentity,
  resolveBrowserShellTabExtrasSync } from '../../src/shared/tabs/tab-extras'
import * as projection from '../../src/renderer/features/tabs/runtime/renderer-chat-browser-projection'
import { observedTabState } from './fixtures/observed-tab-state'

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
  const bytes = checkpoint.encodeChatHostCheckpoint(scope, original, original.tabExtrasById, 1024 * 1024)!
  assert(bytes)
  let native: BrowserShellElectronWebContentsCurrentWindowSnapshot = {
    revision: 2, layoutRevision: 1, ids: [51], activeTabId: 51,
    states: [observedTabState({ id: 51, url: 'about:blank', metadata })],
    handles: [], groups: [], membershipComplete: true, validation: { valid: true, issues: [] },
    layout: { slots: [], activeSlotId: null, focusedCellId: null },
  }
  let nativeReads = 0, starts = 0
  const host = new RendererChatHostStore(state(), undefined, { subscribe: () => () => {} }, extras,
    { persist: () => true, publishConversationIndex: async () => {} },
    async () => ({ ids: [51], persistedIds: [81], windowCount: 2 }))
  const modules: Record<string, unknown> = {
    '@renderer/features/tabs/runtime/renderer-chat-browser-projection': projection,
    '@renderer/features/chat/host/renderer-chat-host-checkpoint': { ...checkpoint,
      restoreChatHostCheckpoint: (...args: Parameters<typeof checkpoint.restoreChatHostCheckpoint>) =>
        checkpoint.restoreChatHostCheckpoint(args[0], args[1], args[2], args[3], args[4], args[5], async () => indexed),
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
    assert.equal(f.nativeReads, 1)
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
