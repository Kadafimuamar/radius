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

const emptyTabIds = async () => ({ ids: [], persistedIds: [], windowCount: 0 })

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
      removeExtras: () => {},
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
    { getSnapshot: () => ({}), subscribe: () => () => {}, removeExtras: () => {} },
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
    { getSnapshot: () => ({}), subscribe: () => () => {}, removeExtras: () => {} },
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
      removeExtras: () => {},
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
      removeExtras: id => { const next = { ...extras }; delete next[id]; extras = next },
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
