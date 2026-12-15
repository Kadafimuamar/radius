import assert from 'node:assert/strict'
import test from 'node:test'

import { getBrowserShellConversationScopeId } from '../../src/shared/chat/conversation-scope.ts'
import { createEmptyChatConversationsState, type ChatConversationsState } from '../../src/renderer/features/chat/context/chat-conversations-state.ts'
import {
  RendererChatHostStore,
  type RendererChatHostPersistenceHost,
} from '../../src/renderer/features/chat/host/renderer-chat-host-store.ts'
import type { ProjectTabBindingEvent } from '../../src/renderer/features/tabs/runtime/project-tab-binding-service.ts'
import type { BrowserShellTabExtrasState } from '../../src/renderer/features/tabs/state/tab-extras-store.ts'
import type { LiveBrowserTabIdsResponse } from '../../src/shared/tabs/live-browser-tab-ids.ts'
import { getPersistedTabStatePrunes, resetPersistedTabStatePrunes } from '../../src/renderer/features/chat/host/persisted-tab-state-prune.ts'
import { conversationRuntimePersistence } from '../../src/renderer/features/chat/host/browser-shell-chat-host-state.ts'

const emptyTabIds = async () => ({ ids: [], persistedIds: [], windowCount: 0 })

test('checkpoint pause and restart ignore project callbacks from a previous lifetime', async () => {
  const f = checkpointFixture()
  try {
    f.store.start()
    const stale = [...f.subscriptions][0] as (event: ProjectTabBindingEvent) => void
    f.queries[0].resolve(liveCheckpointTabs); f.writes[0].complete.resolve()
    await settleProductWork()
    assert.ok(f.store.tryPauseForCheckpoint())
    const event: ProjectTabBindingEvent = {
      kind: 'attached', previousExtrasByTabId: {}, tabIds: [7],
      workspace: { id: 'old', kind: 'worktree', label: 'Old', rootPath: '/old', sourceProjectPath: '/source' },
    }
    assert.doesNotThrow(() => stale(event), 'Unsubscribing cannot retract an already captured callback')
    f.store.resumeFromCheckpoint()
    const before = f.store.getSnapshot()
    stale(event)
    assert.equal(f.store.getSnapshot(), before, 'An old callback cannot mutate a restarted owner')
  } finally { await f.cleanup() }
})

test('disposal during subscription releases the late handle and does not start the next producer', () => {
  let cleaned = 0, extrasSubscriptions = 0, queries = 0, writes = 0
  const store = new RendererChatHostStore(initialState(), undefined,
    { subscribe: () => { store.dispose(); return () => { cleaned++ } } },
    { getSnapshot: () => ({}), subscribe: () => { extrasSubscriptions++; return () => {} }, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => { writes++; return true }, publishConversationIndex: async () => {} },
    async () => { queries++; return emptyTabIds() })
  store.start()
  assert.equal(cleaned, 1)
  assert.equal(extrasSubscriptions, 0)
  assert.equal(writes, 0)
  assert.equal(queries, 0)
})

test('failed startup releases acquired subscriptions and allows a clean retry', () => {
  let failed = true, subscriptions = 0
  const failure = new Error('subscription failed')
  const store = new RendererChatHostStore(initialState(), undefined,
    { subscribe: () => { subscriptions++; return () => { subscriptions-- } } },
    { getSnapshot: () => ({}), subscribe: () => { if (failed) throw failure; return () => {} }, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => true, publishConversationIndex: async () => {} }, emptyTabIds)
  assert.throws(() => store.start(), error => error === failure)
  assert.equal(subscriptions, 0)
  failed = false
  assert.equal(store.start(), true)
  assert.equal(subscriptions, 1)
  store.dispose()
  assert.equal(subscriptions, 0)
})

test('one failing unsubscribe does not leak the other owner or repeat cleanup', () => {
  const cleaned: string[] = []
  const failure = new Error('cleanup failed')
  const store = new RendererChatHostStore(initialState(), undefined,
    { subscribe: () => () => { cleaned.push('project'); throw failure } },
    { getSnapshot: () => ({}), subscribe: () => () => { cleaned.push('extras') }, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => true, publishConversationIndex: async () => {} }, emptyTabIds)
  store.start()
  assert.throws(() => store.dispose(), error => error === failure)
  assert.deepEqual(cleaned, ['project', 'extras'])
  assert.equal(store.dispose(), false)
  assert.equal(cleaned.length, 2)
})

test('obsolete extras observers do not read or serialize state in a replacement lifetime', () => {
  const callbacks: Array<() => void> = []
  let reads = 0
  const extras = {}
  const store = new RendererChatHostStore(initialState(), undefined,
    { subscribe: () => () => {} },
    { getSnapshot: () => { reads++; return extras }, subscribe: listener => { callbacks.push(listener); return () => {} }, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => true, publishConversationIndex: async () => {} }, emptyTabIds)
  store.start(); store.dispose(); store.start()
  const before = reads
  for (let i = 0; i < 1000; i++) callbacks[0]()
  assert.equal(reads, before)
  callbacks[1]()
  assert.ok(reads > before)
  store.dispose()
})

test('cleanup reentry retains the replacement subscriptions until their own disposal', () => {
  let generation = 0
  const cleaned: string[] = []
  const store = new RendererChatHostStore(initialState(), undefined,
    { subscribe: () => {
      const id = ++generation
      return () => { cleaned.push(`project-${id}`); if (id === 1) store.start() }
    } },
    { getSnapshot: () => ({}), subscribe: () => {
      const id = generation
      return () => { cleaned.push(`extras-${id}`) }
    }, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => true, publishConversationIndex: async () => {} }, emptyTabIds)
  store.start(); store.dispose()
  assert.deepEqual(cleaned, ['project-1', 'extras-1'])
  assert.equal(store.start(), false, 'Replacement already owns the subscriptions')
  store.dispose()
  assert.deepEqual(cleaned, ['project-1', 'extras-1', 'project-2', 'extras-2'])
})

test('retirement during synchronous persistence prevents follow-up index and native query work', () => {
  let queries = 0, indexed = 0
  const state = initialState()
  state.conversationsByScopeId.scope = [{ id: 'chat', label: 'Chat', createdAt: 1, lastUsedAt: 1 }]
  const store = new RendererChatHostStore(state, undefined,
    { subscribe: () => () => {} },
    { getSnapshot: () => ({}), subscribe: () => () => {}, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => { store.dispose(); return true }, publishConversationIndex: async () => { indexed++ } },
    async () => { queries++; return emptyTabIds() })
  store.start()
  assert.equal(indexed, 0)
  assert.equal(queries, 0)
  assert.equal(store.dispose(), false)
})

test('checkpoint preparation cannot acknowledge a pause revoked during subscription cleanup', async () => {
  const extras = {}
  const store = new RendererChatHostStore(initialState(), undefined,
    { subscribe: () => () => { store.dispose() } },
    { getSnapshot: () => extras, subscribe: () => () => {}, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => true, publishConversationIndex: async () => {} }, emptyTabIds)
  store.start()
  await settleProductWork()
  assert.equal(store.tryPauseForCheckpoint(), null)
  assert.equal(store.resumeFromCheckpoint(), false)
})

function initialState() {
  return {
    ...createEmptyChatConversationsState(),
    activeBrowserTabId: 7,
    activeBrowserViewContext: {
      id: 'view-1',
      slotId: 'slot-1',
      focusedBrowserTabId: 7,
      visibleBrowserTabIds: [7],
    },
    pendingSeedByBrowserTabId: {},
    pendingSeedMentionContextsByBrowserTabId: {},
    pendingSeedHtmlContentByBrowserTabId: {},
    pendingSeedImageAttachmentsByBrowserTabId: {},
    browserTabs: [],
    runtimeSelectionRevision: 0,
    conversationFaviconStatusById: {},
    conversationHoverPreviewTextById: {},
  }
}

test('chat host store starts once and publishes synchronous state updates outside React', () => {
  const projectListeners = new Set<(event: ProjectTabBindingEvent) => void>()
  const persisted: unknown[] = []
  const publishedIndexes: unknown[] = []
  const extras = {}
  const store = new RendererChatHostStore(
    initialState(),
    undefined,
    {
      subscribe: (listener) => {
        projectListeners.add(listener)
        return () => projectListeners.delete(listener)
      },
    },
    {
      getSnapshot: () => extras,
      subscribe: () => () => {},
      pruneExtras: (_expected, _ids, commit) => commit(),
    },
    {
      persist: (state) => { persisted.push(state); return true },
      publishConversationIndex: async (entries) => { publishedIndexes.push(entries) },
    },
    emptyTabIds,
  )
  let notifications = 0
  store.subscribe(() => { notifications += 1 })

  assert.equal(store.start(), true)
  assert.equal(store.start(), false)
  assert.equal(projectListeners.size, 1)
  assert.equal(persisted.length, 1)

  const updated = store.setState((previous) => ({
    ...previous,
    activeBrowserTabId: 8,
  }))
  assert.equal(updated, true)
  assert.equal(store.getSnapshot().activeBrowserTabId, 8)
  assert.equal(notifications, 1)
  assert.equal(persisted.length, 1, 'Active browser selection is transient, not a durable chat update')
  assert.deepEqual(publishedIndexes, [])

  assert.equal(store.dispose(), true)
  assert.equal(projectListeners.size, 0)
  assert.equal(store.dispose(), false)
})

test('changing the composer publishes the model without a turn or a metadata change', async () => {
  const state = initialState()
  const conversation = { id: 'chat:model', label: 'Chat', createdAt: 1, lastUsedAt: 1 }
  state.conversationsByScopeId.scope = [conversation]
  const published: Array<Parameters<RendererChatHostPersistenceHost['publishConversationIndex']>> = []
  const store = new RendererChatHostStore(
    state,
    undefined,
    { subscribe: () => () => {} },
    { getSnapshot: () => ({}), subscribe: () => () => {}, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => true, publishConversationIndex: async (...args) => { published.push(args) } },
    emptyTabIds,
  )
  store.start()
  const provider = 'codex-bridge'
  const model = 'codex-bridge/gpt-5.4'
  store.dispatch({ kind: 'setRuntimeSelection', conversationId: conversation.id, patch: { provider, model } })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(published[1]?.[0][0]?.runtime?.selection.model, model)
  assert.equal(published[1]?.[1], false)
  store.setState(previous => ({
    ...previous, conversationsByScopeId: { scope: [{ ...conversation, label: 'Renamed' }] },
  }))
  assert.equal(published[2]?.[0][0]?.runtime, undefined)
  store.dispose()
})

test('a rename queued during a failed model save retries the model with the latest metadata', async () => {
  const state = initialState()
  const chat = { id: 'chat:one', label: 'New chat', createdAt: 1, lastUsedAt: 1 }
  state.conversationsByScopeId.scope = [chat]
  const failedWrite = deferred<void>()
  const batches: Array<Parameters<RendererChatHostPersistenceHost['publishConversationIndex']>> = []
  const store = new RendererChatHostStore(state, undefined,
    { subscribe: () => () => {} },
    { getSnapshot: () => ({}), subscribe: () => () => {}, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => true, publishConversationIndex: async (...args) => {
      batches.push(args)
      if (batches.length === 2) await failedWrite.promise
    } }, emptyTabIds)
  store.start()
  await new Promise<void>(resolve => setImmediate(resolve))
  const model = 'codex-bridge/gpt-5.4'
  store.dispatch({ kind: 'setRuntimeSelection', conversationId: chat.id, patch: { provider: 'codex-bridge', model } })
  store.setState(previous => ({ ...previous, conversationsByScopeId: { scope: [{ ...chat, label: 'Renamed' }] } }))
  assert.equal(batches.length, 2)
  failedWrite.reject(new Error('temporary storage failure'))
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(batches[2]?.[0][0]?.label, 'Renamed')
  assert.equal(batches[2]?.[0][0]?.runtime?.selection.model, model)
  assert.equal(batches[2]?.[1], false)
  store.dispose()
})

test('chat host store applies committed project binding events without changing unrelated chat tabs', () => {
  const state = initialState()
  const previousExtras = {
    profileId: 'profile-1',
    browsingSessionId: 'session-1',
  }
  const sourceScopeId = getBrowserShellConversationScopeId({
    browserTabId: 7,
    ...previousExtras,
  })
  state.tabExtrasById[7] = previousExtras
  state.activeConversationIdByBrowserTabId[7] = 'tab-conversation'
  state.conversationsByScopeId[sourceScopeId] = [{
    id: 'tab-conversation',
    label: 'New Chat',
    createdAt: 1,
    lastUsedAt: 1,
  }]
  const projectListeners = new Set<(event: ProjectTabBindingEvent) => void>()
  const store = new RendererChatHostStore(
    state,
    undefined,
    {
      subscribe: (listener) => {
        projectListeners.add(listener)
        return () => projectListeners.delete(listener)
      },
    },
    {
      getSnapshot: () => ({ 7: previousExtras }),
      subscribe: () => () => {},
      pruneExtras: (_expected, _ids, commit) => commit(),
    },
    {
      persist: () => true,
      publishConversationIndex: async () => {},
    },
    emptyTabIds,
  )
  store.start()
  const event: ProjectTabBindingEvent = {
    kind: 'attached',
    previousExtrasByTabId: { 7: previousExtras },
    tabIds: [7],
    workspace: {
      id: 'workspace-1',
      kind: 'worktree',
      label: 'Repo Worktree',
      rootPath: '/repo/.worktrees/repo-1',
      sourceProjectPath: '/repo',
    },
  }
  for (const listener of projectListeners) listener(event)

  const next = store.getSnapshot()
  const targetScopeId = getBrowserShellConversationScopeId({
    browserTabId: 7,
    projectPath: '/repo/.worktrees/repo-1',
  })
  assert.deepEqual(next.conversationsByScopeId[sourceScopeId], [])
  assert.equal(next.conversationsByScopeId[targetScopeId]?.[0]?.id, 'tab-conversation')
  store.dispose()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

function reconciliationFixture() {
  resetPersistedTabStatePrunes()
  const state = initialState()
  state.tabExtrasById = { 7: { profileId: 'one' }, 8: { profileId: 'one' }, 9: { profileId: 'one' }, 99: { profileId: 'one' } }
  state.activeConversationIdByBrowserTabId = { 7: 'live', 8: 'other-window', 9: 'saved-space', 99: 'orphan' }
  let extras: BrowserShellTabExtrasState = { ...state.tabExtrasById }
  const persisted: ChatConversationsState[] = []
  const queries: ReturnType<typeof deferred<LiveBrowserTabIdsResponse>>[] = []
  const store = new RendererChatHostStore(state, undefined,
    { subscribe: () => () => {} },
    {
      getSnapshot: () => extras, subscribe: () => () => {},
      pruneExtras: (expected, ids, commit) => {
        if (extras !== expected) return false
        const next = { ...extras }
        for (const id of ids) delete next[id]
        if (!commit()) return false
        extras = next
        return true
      },
    },
    { persist: next => { persisted.push(next); return true }, publishConversationIndex: async () => {} },
    () => { const query = deferred<LiveBrowserTabIdsResponse>(); queries.push(query); return query.promise },
  )
  return { store, persisted, queries, extras: () => extras,
    updateExtras: (id: number) => { extras = { ...extras, [id]: { profileId: 'updated' } } },
  }
}

const restoredTabIds: LiveBrowserTabIdsResponse = { ids: [7, 8], persistedIds: [9], windowCount: 2 }

test('startup reconciliation removes only orphans and persists both per-tab stores', async () => {
  const fixture = reconciliationFixture()
  fixture.store.start()
  fixture.store.start()
  assert.equal(fixture.queries.length, 1)
  assert.ok(fixture.extras()[99], 'do not prune while native restoration is pending')
  fixture.queries[0].resolve(restoredTabIds)
  await fixture.queries[0].promise
  assert.deepEqual(Object.keys(fixture.extras()), ['7', '8', '9'])
  assert.deepEqual(fixture.store.getSnapshot().activeConversationIdByBrowserTabId,
    { 7: 'live', 8: 'other-window', 9: 'saved-space' })
  assert.deepEqual(Object.keys(fixture.persisted.at(-1)!.tabExtrasById), ['7', '8', '9'])
  assert.deepEqual(getPersistedTabStatePrunes()[0].drop,
    [{ browserTabId: 99, reason: 'not-live', hadExtras: true, hadActiveConversation: true }])
  fixture.store.dispose()
})

test('reconciliation preserves bindings created or changed while native query was pending', async () => {
  const fixture = reconciliationFixture()
  fixture.store.start()
  fixture.updateExtras(99)
  fixture.updateExtras(100)
  fixture.store.setState(previous => ({ ...previous,
    activeConversationIdByBrowserTabId: { ...previous.activeConversationIdByBrowserTabId, 100: 'new' },
  }))
  fixture.queries[0].resolve(restoredTabIds)
  await fixture.queries[0].promise
  assert.ok(fixture.extras()[99])
  assert.ok(fixture.extras()[100])
  assert.equal(fixture.store.getSnapshot().activeConversationIdByBrowserTabId[100], 'new')
  assert.deepEqual(getPersistedTabStatePrunes()[0].drop, [])
  fixture.store.dispose()
})

test('disposed owners and stale replies after restart never prune state', async () => {
  const fixture = reconciliationFixture()
  fixture.store.start()
  fixture.store.dispose()
  fixture.store.start()
  fixture.queries[0].resolve({ ids: [], persistedIds: [], windowCount: 0 })
  await fixture.queries[0].promise
  assert.ok(fixture.extras()[99])
  assert.deepEqual(getPersistedTabStatePrunes(), [])
  fixture.queries[1].resolve(restoredTabIds)
  await fixture.queries[1].promise
  assert.equal(fixture.extras()[99], undefined)
  assert.equal(getPersistedTabStatePrunes().length, 1)
  fixture.store.dispose()
})

test('failed native queries leave persisted state intact', async (t) => {
  const fixture = reconciliationFixture()
  const warning = t.mock.method(console, 'warn', () => {})
  fixture.store.start()
  fixture.queries[0].reject(new Error('native snapshot unavailable'))
  await fixture.queries[0].promise.catch(() => {})
  assert.ok(fixture.extras()[99])
  assert.equal(fixture.store.getSnapshot().activeConversationIdByBrowserTabId[99], 'orphan')
  assert.deepEqual(getPersistedTabStatePrunes(), [])
  assert.equal(warning.mock.callCount(), 1)
  fixture.store.dispose()
})

for (const restartBeforeCompletion of [false, true]) {
  test(`retired index batches cannot publish stale metadata${restartBeforeCompletion ? ' across a restart' : ''}`, async () => {
    const state = initialState()
    state.conversationsByScopeId.scope = [
      { id: 'cached', label: 'Cached runtime', createdAt: 1, lastUsedAt: 1 },
      { id: 'plain', label: 'Old title', createdAt: 1, lastUsedAt: 1 },
    ]
    state.runtimeByConversationId.cached = { provider: 'codex-bridge', model: 'codex-bridge/gpt-5.4' }
    const pending = deferred<void>()
    const batches: Array<Parameters<RendererChatHostPersistenceHost['publishConversationIndex']>> = []
    const extras = {}
    const store = new RendererChatHostStore(state, undefined,
      { subscribe: () => () => {} },
      { getSnapshot: () => extras, subscribe: () => () => {}, pruneExtras: (_expected, _ids, commit) => commit() },
      { persist: () => true, publishConversationIndex: async (...args) => {
        batches.push(args)
        if (batches.length === 1) await pending.promise
      } }, emptyTabIds)
    try {
      store.start()
      assert.equal(batches.length, 1)
      assert.equal(batches[0][1], true, 'Hold the backfill before the second metadata batch')
      store.dispose()
      store.setState(previous => ({ ...previous, conversationsByScopeId: {
        scope: previous.conversationsByScopeId.scope.map(conversation => ({ ...conversation, label: 'Current title' })),
      } }))
      if (restartBeforeCompletion) store.start()
      pending.resolve()
      await new Promise<void>(resolve => setImmediate(resolve))
      if (!restartBeforeCompletion) {
        assert.equal(batches.length, 1, 'Disposal must not start the remaining old batch')
        store.start()
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      const laterEntries = batches.slice(1).flatMap(([entries]) => entries)
      assert.ok(laterEntries.some(entry => entry.conversationId === 'plain'))
      assert.equal(laterEntries.every(entry => entry.label === 'Current title'), true,
        'Only the new lifetime may publish the current metadata')
    } finally { pending.resolve(); store.dispose() }
  })
}

function checkpointFixture() {
  const state = initialState()
  state.conversationsByScopeId.scope = [{ id: 'checkpoint', label: 'Original', createdAt: 1, lastUsedAt: 1,
    inputState: { inputValue: 'unsent draft' } }]
  const extras = {}
  const subscriptions = new Set<unknown>()
  const queries: ReturnType<typeof deferred<LiveBrowserTabIdsResponse>>[] = []
  const writes: Array<{ complete: ReturnType<typeof deferred<void>>; entries: unknown }> = []
  let persistOk = true
  const store = new RendererChatHostStore(state, undefined,
    { subscribe: listener => { subscriptions.add(listener); return () => { subscriptions.delete(listener) } } },
    { getSnapshot: () => extras, subscribe: listener => { subscriptions.add(listener); return () => { subscriptions.delete(listener) } }, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => persistOk, publishConversationIndex: entries => {
      const complete = deferred<void>(); writes.push({ complete, entries }); return complete.promise
    } },
    () => { const query = deferred<LiveBrowserTabIdsResponse>(); queries.push(query); return query.promise })
  return { store, subscriptions, queries, writes, persist: (ok: boolean) => { persistOk = ok },
    cleanup: async () => {
      store.dispose()
      for (const query of queries) query.resolve({ ids: [7], persistedIds: [], windowCount: 1 })
      for (const write of writes) write.complete.resolve()
      await new Promise<void>(resolve => setImmediate(resolve))
    } }
}

test('acknowledged runtime signature cache releases removed conversations and empty histories', async () => {
  const state = initialState()
  state.conversationsByScopeId.scope = Array.from({ length: 500 }, (_, index) => ({
    id: `chat-${index}`, label: `Chat ${index}`, createdAt: 1, lastUsedAt: 1,
  }))
  state.runtimeByConversationId = Object.fromEntries(state.conversationsByScopeId.scope.map(chat => [
    chat.id, { provider: 'codex-bridge' as const, model: 'codex-bridge/gpt-5.4' },
  ]))
  const extras = {}
  let writes = 0
  const store = new RendererChatHostStore(state, undefined, { subscribe: () => () => {} },
    { getSnapshot: () => extras, subscribe: () => () => {}, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => true, publishConversationIndex: async () => { writes++ } }, emptyTabIds)
  // Inspect only cache cardinality; it is deliberately not part of the public
  // product snapshot or checkpoint. Native/browser authority is unaffected.
  const cachedCount = () => (Reflect.get(store, 'publishedRuntimeSignatures') as Map<string, string>).size
  try {
    store.start()
    await settleProductWork()
    assert.equal(cachedCount(), 500)
    store.setState(previous => ({ ...previous,
      conversationsByScopeId: { scope: previous.conversationsByScopeId.scope.slice(0, 1) },
      runtimeByConversationId: { 'chat-0': previous.runtimeByConversationId['chat-0'] },
    }))
    await settleProductWork()
    assert.equal(cachedCount(), 1, 'A long-lived owner must not retain every historical signature')
    const acknowledgedWrites = writes
    store.setState(previous => ({ ...previous, activeBrowserTabId: 77 }))
    await settleProductWork()
    assert.equal(writes, acknowledgedWrites, 'Selection still uses the unchanged-input fast path')
    store.setState(previous => ({ ...previous, conversationsByScopeId: {}, runtimeByConversationId: {} }))
    await settleProductWork()
    assert.equal(cachedCount(), 0, 'An empty index has no acknowledgement cache to retain')
  } finally { store.dispose() }
})

const settleProductWork = () => new Promise<void>(resolve => setImmediate(resolve))
const liveCheckpointTabs = { ids: [7], persistedIds: [], windowCount: 1 }

test('partial index failures cannot accumulate historical runtime signatures across replacements', async () => {
  const state = initialState()
  const metadata = { id: 'metadata', label: 'Metadata', createdAt: 1, lastUsedAt: 1 }
  const extras = {}
  const store = new RendererChatHostStore(state, undefined, { subscribe: () => () => {} },
    { getSnapshot: () => extras, subscribe: () => () => {}, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => true, publishConversationIndex: async (_entries, backfill) => {
      if (!backfill) throw new Error('Synthetic metadata failure after the runtime batch')
    } }, emptyTabIds)
  try {
    store.start()
    await settleProductWork()
    for (let index = 0; index < 32; index++) {
      const id = `replacement-${index}`
      const runtime = { provider: 'codex-bridge' as const, model: 'codex-bridge/gpt-5.4' }
      conversationRuntimePersistence.set(runtime, 'cached')
      store.setState(previous => ({ ...previous,
        conversationsByScopeId: { scope: [{ id, label: id, createdAt: 1, lastUsedAt: 1 }, metadata] },
        runtimeByConversationId: { [id]: runtime },
      }))
      await settleProductWork()
      assert.equal((Reflect.get(store, 'publishedRuntimeSignatures') as Map<string, string>).size, 1,
        'A successful first batch must not accumulate dead signatures while the second batch keeps failing')
      assert.equal(store.tryPauseForCheckpoint(), null, 'Cache pruning must not acknowledge failed persistence')
    }
  } finally { store.dispose() }
})

test('chat checkpoint preparation waits for real reconciliation and index completion, then fences writers', async () => {
  const f = checkpointFixture()
  try {
    assert.equal(f.store.tryPauseForCheckpoint(), null, 'An unstarted owner is not ready')
    f.store.start()
    assert.equal(f.store.tryPauseForCheckpoint(), null)
    f.queries[0].resolve(liveCheckpointTabs)
    await settleProductWork()
    assert.equal(f.store.tryPauseForCheckpoint(), null, 'An issued index write is still live')
    f.writes[0].complete.resolve()
    await settleProductWork()
    const state = f.store.tryPauseForCheckpoint()
    assert.equal(state, f.store.getSnapshot())
    assert.equal(state?.conversationsByScopeId.scope[0].inputState?.inputValue, 'unsent draft')
    assert.equal(f.subscriptions.size, 0)
    let called = false
    assert.throws(() => f.store.setState(previous => { called = true; return previous }), /paused for checkpointing/)
    assert.equal(called, false, 'Do not execute a mutating producer while paused')
    assert.equal(f.store.start(), false, 'Only the checkpoint resume path may restart this pause')
    assert.equal(f.store.tryPauseForCheckpoint(), null, 'Do not overlap checkpoint owners')
    assert.equal(f.store.resumeFromCheckpoint(), true)
    assert.equal(f.store.resumeFromCheckpoint(), false)
    assert.equal(f.subscriptions.size, 2)
    assert.equal(f.store.getSnapshot(), state, 'Abort resumes the same live product state')
    assert.equal(f.writes.length, 1, 'Acknowledged metadata does not need another IPC write')
  } finally { await f.cleanup() }
})

for (const kind of ['prompt', 'html', 'mentions', 'attachments'] as const) {
  test(`checkpoint cannot suspend an unconsumed ${kind} seed, but passive drafts remain checkpointable`, async () => {
    const f = checkpointFixture()
    f.store.setState(previous => ({ ...previous,
      pendingSeedByBrowserTabId: kind === 'prompt' ? { 7: 'automatically submitted command' } : {},
      pendingSeedHtmlContentByBrowserTabId: kind === 'html' ? { 7: '<b>command</b>' } : {},
      pendingSeedMentionContextsByBrowserTabId: kind === 'mentions' ? { 7: [{ kind: 'file' as const, path: '/pending.txt' }] } : {},
      pendingSeedImageAttachmentsByBrowserTabId: kind === 'attachments' ? { 7: [{ originalName: 'pending.png', dataUrl: 'data:image/png;base64,AA==' }] } : {},
    }))
    try {
      f.store.start(); f.queries[0].resolve(liveCheckpointTabs); f.writes[0].complete.resolve()
      await settleProductWork()
      const pending = f.store.getSnapshot()
      assert.equal(f.store.tryPauseForCheckpoint(), null)
      assert.equal(f.store.getSnapshot(), pending, 'Declining must not consume or rewrite a command')
      assert.equal(f.subscriptions.size, 2, 'A pending command keeps its live consumer owner')
      f.store.setState(previous => ({ ...previous, pendingSeedByBrowserTabId: { 7: null },
        pendingSeedHtmlContentByBrowserTabId: {}, pendingSeedMentionContextsByBrowserTabId: { 7: [] },
        pendingSeedImageAttachmentsByBrowserTabId: { 7: [] } }))
      await settleProductWork()
      const checkpoint = f.store.tryPauseForCheckpoint()
      assert(checkpoint)
      assert.equal(checkpoint.conversationsByScopeId.scope[0].inputState?.inputValue, 'unsent draft')
      assert.equal(f.subscriptions.size, 0)
    } finally { await f.cleanup() }
  })
}

test('a newer failed durable write cannot checkpoint using stale successful input caches', async () => {
  const f = checkpointFixture()
  try {
    f.store.start(); f.queries[0].resolve(liveCheckpointTabs); f.writes[0].complete.resolve()
    await settleProductWork()
    f.persist(false)
    f.store.setState(previous => ({ ...previous, dismissedCurrentTabByConversationId: { checkpoint: true } }))
    await settleProductWork()
    assert.equal(f.store.tryPauseForCheckpoint(), null)
    f.persist(true)
    f.store.setState(previous => ({ ...previous, activeBrowserTabId: 8 }))
    await settleProductWork()
    assert.equal(f.store.tryPauseForCheckpoint()?.dismissedCurrentTabByConversationId.checkpoint, true)
  } finally { await f.cleanup() }
})

test('failed index persistence remains unready until the current metadata is acknowledged', async () => {
  const f = checkpointFixture()
  try {
    f.store.start(); f.queries[0].resolve(liveCheckpointTabs); f.writes[0].complete.reject(new Error('Synthetic write failure'))
    await settleProductWork()
    assert.equal(f.store.tryPauseForCheckpoint(), null)
    f.store.setState(previous => ({ ...previous, activeBrowserTabId: 8 }))
    assert.equal(f.writes.length, 2)
    assert.equal(f.store.tryPauseForCheckpoint(), null)
    f.writes[1].complete.resolve()
    await settleProductWork()
    assert.ok(f.store.tryPauseForCheckpoint())
  } finally { await f.cleanup() }
})

test('an obsolete reconciliation is counted until settlement even after a replacement start', async () => {
  const f = checkpointFixture()
  try {
    f.store.start(); f.store.dispose(); f.store.start()
    f.queries[1].resolve(liveCheckpointTabs); f.writes[0].complete.resolve()
    await settleProductWork()
    for (const write of f.writes) write.complete.resolve()
    await settleProductWork()
    assert.equal(f.store.tryPauseForCheckpoint(), null, 'The previous native query has not actually settled')
    f.queries[0].resolve(liveCheckpointTabs)
    await settleProductWork()
    assert.ok(f.store.tryPauseForCheckpoint())
  } finally { await f.cleanup() }
})

test('explicit disposal revokes checkpoint resumption without resurrecting subscriptions', async () => {
  const f = checkpointFixture()
  try {
    f.store.start(); f.queries[0].resolve(liveCheckpointTabs); f.writes[0].complete.resolve()
    await settleProductWork()
    assert.ok(f.store.tryPauseForCheckpoint())
    assert.equal(f.store.dispose(), true)
    assert.equal(f.store.resumeFromCheckpoint(), false)
    assert.equal(f.subscriptions.size, 0)
    assert.equal(f.store.dispose(), false)
  } finally { await f.cleanup() }
})
