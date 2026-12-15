import assert from 'node:assert/strict'
import test from 'node:test'
import { Script, runInNewContext } from 'node:vm'
import { exercisePassiveRetirementDraft, buildRetirementDraftExpression, exerciseProductRetirement } from './fixtures/product-retirement-probe.mjs'
import { createEmptyChatConversationsState } from '../../src/renderer/features/chat/context/chat-conversations-state'
import type { BrowserShellChatHostState } from '../../src/renderer/features/chat/host/browser-shell-chat-host-state'
import { RendererChatHostStore } from '../../src/renderer/features/chat/host/renderer-chat-host-store'
import { encodeChatHostCheckpoint, prepareChatHostCheckpointRestore } from '../../src/renderer/features/chat/host/renderer-chat-host-checkpoint'
import { buildChatConversationIndexEntries } from '../../src/renderer/features/chat/host/chat-conversation-index-sync'
import { getBrowserShellConversationScopeId } from '../../src/shared/chat/conversation-scope'

const identity = { profileId: 'work', tabId: 7 }
const scope = { windowId: 2, profileId: 'work', spaceId: 'fixture-space', partition: 'persist:profile-work', private: false }
function fixtureState(): BrowserShellChatHostState {
  return { ...createEmptyChatConversationsState(), activeBrowserTabId: 7, activeBrowserViewContext: null,
    pendingSeedByBrowserTabId: {}, pendingSeedHtmlContentByBrowserTabId: {}, pendingSeedMentionContextsByBrowserTabId: {},
    pendingSeedImageAttachmentsByBrowserTabId: {}, browserTabs: [], runtimeSelectionRevision: 0,
    conversationFaviconStatusById: {}, conversationHoverPreviewTextById: {} }
}
function owner() {
  const extras = { 7: { profileId: 'work' } }
  const store = new RendererChatHostStore(fixtureState(), undefined, { subscribe: () => () => {} },
    { getSnapshot: () => extras, subscribe: () => () => {}, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => true, publishConversationIndex: async () => {} },
    async () => ({ ids: [7], persistedIds: [7], windowCount: 1 }))
  return { store, extras }
}
const settled = () => new Promise<void>(resolve => setImmediate(resolve))

test('packaged retirement fixture seeds a passive draft that the actual product owner can checkpoint', async () => {
  const { store, extras } = owner()
  try {
    const before = store.getSnapshot()
    const draft = exercisePassiveRetirementDraft(store, { ...identity, initialize: true })
    assert.equal(draft.scopeId, getBrowserShellConversationScopeId({ browserTabId: identity.tabId, profileId: identity.profileId }))
    assert.equal(draft.pendingCommandCount, 0)
    assert.equal(store.getSnapshot().pendingSeedByBrowserTabId, before.pendingSeedByBrowserTabId)
    assert.equal(store.getSnapshot().activeConversationIdByBrowserTabId, before.activeConversationIdByBrowserTabId)
    assert.equal(store.getSnapshot().tabExtrasById, before.tabExtrasById, 'No invented native tab binding')
    store.start()
    await settled()
    const checkpoint = store.tryPauseForCheckpoint()
    assert(checkpoint, 'Passive state is distinct from an automatically submitted command')
    const bytes = encodeChatHostCheckpoint(scope, checkpoint, extras, 1024 * 1024)
    assert(bytes)
    const entries = buildChatConversationIndexEntries(checkpoint, extras)
    assert.equal(entries.length, 1, 'The passive fixture must have a durable catalog identity')
    const prepared = await prepareChatHostCheckpointRestore(bytes, scope, fixtureState(), 1024 * 1024,
      new AbortController().signal, async () => entries)
    assert.deepEqual(exercisePassiveRetirementDraft({ getSnapshot: () => prepared }, identity), draft)
  } finally { store.dispose() }
})

for (const kind of ['prompt', 'html', 'mentions', 'attachments'] as const) {
  test(`retirement fixture refuses to consume a pending ${kind} command`, async () => {
    const { store } = owner()
    try {
      store.setState(previous => ({ ...previous,
        ...(kind === 'prompt' ? { pendingSeedByBrowserTabId: { 7: 'submit me' } } : {}),
        ...(kind === 'html' ? { pendingSeedHtmlContentByBrowserTabId: { 7: '<b>submit me</b>' } } : {}),
        ...(kind === 'mentions' ? { pendingSeedMentionContextsByBrowserTabId: { 7: [{ kind: 'file' as const, path: '/pending.txt' }] } } : {}),
        ...(kind === 'attachments' ? { pendingSeedImageAttachmentsByBrowserTabId: { 7: [{ originalName: 'fixture.png', dataUrl: 'data:image/png;base64,AA==' }] } } : {}),
      }))
      store.start()
      await settled()
      const before = store.getSnapshot()
      assert.equal(store.tryPauseForCheckpoint(), null)
      assert.throws(() => exercisePassiveRetirementDraft(store, { ...identity, initialize: true }), /Pending submission/)
      assert.equal(store.getSnapshot(), before)
    } finally { store.dispose() }
  })
}

test('fixture does not overwrite an existing or unavailable conversation', () => {
  const { store } = owner()
  try {
    const draft = exercisePassiveRetirementDraft(store, { ...identity, initialize: true })
    let before = store.getSnapshot()
    assert.throws(() => exercisePassiveRetirementDraft(store, { ...identity, initialize: true }), /overwrite/)
    assert.equal(store.getSnapshot(), before)
    store.setState(previous => ({ ...previous, conversationsByScopeId: {}, unavailableConversationsById: { [draft.conversationId]: [] } }))
    before = store.getSnapshot()
    assert.throws(() => exercisePassiveRetirementDraft(store, { ...identity, initialize: true }), /overwrite/)
    assert.equal(store.getSnapshot(), before)
  } finally { store.dispose() }
})

test('serialized fixture runs without module closures and both generated renderer expressions parse', () => {
  let state = fixtureState()
  const store = { getSnapshot: () => state, setState: (update: (previous: BrowserShellChatHostState) => BrowserShellChatHostState) => { state = update(state) } }
  const draft = runInNewContext(`(${exercisePassiveRetirementDraft.toString()})(store, identity)`, {
    store, identity: { ...identity, initialize: true },
  })
  assert.equal(draft.inputState.inputValue, 'passive host draft 🌍')
  assert.equal(draft.pendingCommandCount, 0)
  for (const initialize of [true, false]) {
    const source = buildRetirementDraftExpression({ asset: 'renderer-chat-host-store-fixture_A1.js', exportName: 's', tabId: 7 }, initialize)
    assert.doesNotThrow(() => new Script(source))
    assert.match(source, /hostCheckpointScope/)
    assert.match(source, /Product checkpoint scope is not authorized/)
  }
  assert.throws(() => buildRetirementDraftExpression({ asset: '../elsewhere.js', exportName: 's', tabId: 7 }, true), /identity/)
  assert.throws(() => buildRetirementDraftExpression({ asset: 'renderer-chat-host-store-fixture.js', exportName: 's', tabId: -1 }, true), /identity/)
})

for (const automaticBudgetMB of [undefined, 32]) test(`packaged fixture stops at extra native protection before requesting retirement or changing budget: ${automaticBudgetMB}`, async () => {
  const before = { guestResource: { cannotDiscardReasons: ["The user has edited the tab's content"] },
    notifications: { separateSessions: true, hostPermission: 'denied', hostDefaults: { notifications: 'block' } },
    host: { scope: { spaceId: 'source' }, draft: {
    pendingCommandCount: 0, inputState: { inputValue: 'passive host draft 🌍' },
  } } }
  const protectedState = { state: { phase: 'ready', retirementBlocker: 'discard-policy',
    cannotDiscardReasons: ['Tab is recently visible', 'fixture additional protection'] }, resource: { hasPendingHostActivity: false } }
  const replies: unknown[] = ['function', undefined, true, { spaceId: 'source', windowId: 2 }, true, true,
    { windowId: 2, tabId: 7, asset: 'renderer-chat-host-store-fixture.js', exportName: 's' }, undefined, true, undefined, true, before,
    { spaceId: 'destination', windowId: 3 }, true, { registered: true }, protectedState]
  let calls = 0, requests = 0, nativeInput = 0
  const report: { productRetirement?: { passed: boolean; observations: unknown[] } } = {}
  await assert.rejects(() => exerciseProductRetirement({
    evaluate: async (expression: string) => {
      assert.doesNotThrow(() => new Script(expression), 'Every generated main-process expression must parse')
      if (expression.includes('_requestRestorableHostRetirementForTesting')) requests++
      if (expression.includes('sendInputEvent')) nativeInput++
      assert(!expression.includes('input.value='), 'Guest drafts must come from native input, not script-assigned values')
      assert(calls < replies.length, 'Protected hosts must not reach the cooldown loop')
      return replies[calls++]
    },
    until: async (_label: string, probe: () => Promise<unknown>) => probe(),
    pause: async () => { throw new Error('Must not wait through a non-clock protection') },
    url: 'http://fixture.test/', report, save: () => {}, automaticBudgetMB,
  }), /permission\/media\/other protection/)
  assert.equal(calls, replies.length)
  assert.equal(requests, 0)
  assert.equal(nativeInput, 1)
  assert.equal(report.productRetirement?.passed, false)
  assert.equal(report.productRetirement?.observations.length, 1)
})

test('retirement diagnostic does not repeatedly retire a host that wakes after one accepted request', async () => {
  const before = { guestResource: { cannotDiscardReasons: ["The user has edited the tab's content"] },
    notifications: { separateSessions: true, hostPermission: 'denied', hostDefaults: { notifications: 'block' } },
    host: { scope: { spaceId: 'source' }, draft: {
      pendingCommandCount: 0, inputState: { inputValue: 'passive host draft 🌍' },
    } } }
  const ready = { state: { phase: 'ready', retirementBlocker: 'discard-policy',
    cannotDiscardReasons: ['Tab is recently visible'] }, resource: { hasPendingHostActivity: false } }
  const replies: unknown[] = ['function', undefined, true, { spaceId: 'source', windowId: 2 }, true, true,
    { windowId: 2, tabId: 7, asset: 'renderer-chat-host-store-fixture.js', exportName: 's' }, undefined, true, undefined, true, before,
    { spaceId: 'destination', windowId: 3 }, true, { registered: true }, ready]
  let calls = 0, requests = 0, pauses = 0
  const report: { productRetirement?: { passed: boolean; admittedAt?: string } } = {}
  await assert.rejects(() => exerciseProductRetirement({
    evaluate: async (expression: string) => {
      if (calls < replies.length) return replies[calls++]
      if (expression.includes('_requestRestorableHostRetirementForTesting')) { requests++; return true }
      return ready
    },
    until: async (_label: string, probe: () => Promise<unknown>) => probe(),
    pause: async () => { if (++pauses === 4) throw new Error('Diagnostic observation complete') },
    url: 'http://fixture.test/', report, save: () => {},
  }), /Diagnostic observation complete/)
  assert.equal(requests, 1)
  assert.equal(pauses, 4)
  assert.equal(report.productRetirement?.passed, false)
  assert.equal(typeof report.productRetirement?.admittedAt, 'string')
})

test('product retirement rejects a transient checkpoint before issuing an explicit wake', async () => {
  const before = { guestResource: { cannotDiscardReasons: ["The user has edited the tab's content"] },
    notifications: { separateSessions: true, hostPermission: 'denied', hostDefaults: { notifications: 'block' } },
    host: { scope: { spaceId: 'source' }, draft: {
      pendingCommandCount: 0, inputState: { inputValue: 'passive host draft 🌍' },
    } } }
  const ready = { state: { phase: 'ready', retirementBlocker: 'discard-policy',
    cannotDiscardReasons: ['Tab is recently visible'] }, resource: { hasPendingHostActivity: false } }
  const replies: unknown[] = ['function', undefined, true, { spaceId: 'source', windowId: 2 }, true, true,
    { windowId: 2, tabId: 7, asset: 'renderer-chat-host-store-fixture.js', exportName: 's' }, undefined, true, undefined, true, before,
    { spaceId: 'destination', windowId: 3 }, true, { registered: true }, ready,
    { state: { phase: 'checkpointed', checkpointBytes: 100 } }, ready]
  let calls = 0, wakes = 0
  const pauses: number[] = []
  await assert.rejects(() => exerciseProductRetirement({
    evaluate: async (expression: string) => {
      if (expression.includes('wakeRestorableHost')) wakes++
      assert(calls < replies.length, 'A transient checkpoint must not proceed to guest or host recovery')
      return replies[calls++]
    },
    until: async (_label: string, probe: () => Promise<unknown>) => probe(),
    pause: async (ms: number) => { pauses.push(ms) },
    url: 'http://fixture.test/', report: {}, save: () => {},
  }), /must remain cold/)
  assert.equal(calls, replies.length)
  assert.equal(wakes, 0)
  assert.deepEqual(pauses, [1000])
})
