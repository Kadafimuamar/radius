import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openAgentChatDatabase } from '../../src/main/lib/chat/chat-sqlite.ts'
import { SqliteChatConversationIndexStore } from '../../src/main/lib/chat/chat-conversation-index.ts'

import { createEmptyChatConversationsState } from '../../src/renderer/features/chat/context/chat-conversations-state.ts'
import {
  RendererChatConversationService,
} from '../../src/renderer/features/chat/host/renderer-chat-conversation-service.ts'
import type { BrowserShellChatHostState } from '../../src/renderer/features/chat/host/browser-shell-chat-host-state.ts'
import type { BrowserShellChatConversationIndexEntry } from '../../src/shared/chat/history-contracts.ts'
import {
  RendererChatHostStore,
  type RendererChatHostStateUpdate,
} from '../../src/renderer/features/chat/host/renderer-chat-host-store.ts'
import type {
  BrowserShellTabExtras,
} from '../../src/renderer/features/tabs/state/tab-extras-store.ts'

class MutableChatState {
  constructor(private snapshot: BrowserShellChatHostState) {}

  readonly getSnapshot = (): BrowserShellChatHostState => this.snapshot

  readonly setState = (update: RendererChatHostStateUpdate): boolean => {
    const next = typeof update === 'function' ? update(this.snapshot) : update
    if (next === this.snapshot) return false
    this.snapshot = next
    return true
  }
}

class MutableTabExtras {
  constructor(private snapshot: Record<number, BrowserShellTabExtras | undefined>) {}

  readonly getSnapshot = (): Record<number, BrowserShellTabExtras | undefined> => this.snapshot

  readonly getExtras = (tabId: number): BrowserShellTabExtras | undefined => this.snapshot[tabId]

  readonly updateExtras = (
    tabId: number,
    patch: Partial<BrowserShellTabExtras>,
  ): BrowserShellTabExtras => {
    const next = { ...this.snapshot[tabId], ...patch }
    this.snapshot = { ...this.snapshot, [tabId]: next }
    return next
  }

  readonly removeExtras = (tabId: number): void => {
    const { [tabId]: _removed, ...rest } = this.snapshot
    void _removed
    this.snapshot = rest
  }
}

function chatState(overrides: Partial<BrowserShellChatHostState> = {}): BrowserShellChatHostState {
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
    browserTabs: [{
      tabId: 7,
      title: 'Example',
      url: 'https://example.com',
      active: true,
    }],
    runtimeSelectionRevision: 0,
    conversationFaviconStatusById: {},
    conversationHoverPreviewTextById: {},
    ...overrides,
  }
}

const durableEntry: BrowserShellChatConversationIndexEntry = {
  conversationId: 'saved-chat', sessionId: 'saved-chat', scopeId: 'no-project:profile-1:99',
  persistenceRootPath: '/saved/chat', label: 'Saved conversation',
  workspaceKind: 'scratch', profileId: 'profile-1', createdAt: 10, lastUsedAt: 20, updatedAt: 20,
}

function unavailableState() {
  return chatState({ unavailableConversationsById: { 'saved-chat': [{ location: 'open', scopeId: durableEntry.scopeId,
    conversation: { id: 'saved-chat', label: 'Cached', createdAt: 1, lastUsedAt: 2,
      inputState: { inputValue: 'preserved draft', inputHtmlValue: '<b>preserved draft</b>' } } }] } })
}

test('an unavailable record cannot be recreated from a stale URL or a foreign/unowned read', async () => {
  const state = new MutableChatState(unavailableState()), extras = new MutableTabExtras({ 7: { profileId: 'profile-1' } })
  const service = new RendererChatConversationService(state, extras)
  const request = { browserTabId: 7, profileId: 'profile-1', conversationId: 'saved-chat' }
  const before = state.getSnapshot(), beforeExtras = extras.getSnapshot()
  assert.throws(() => service.createConversationWithId(request), /unavailable/)
  for (const entry of [null, { ...durableEntry, profileId: 'foreign' },
    { ...durableEntry, profileId: undefined, workspaceKind: 'project' as const, scopeId: 'scope:project:/unowned', projectPath: '/unowned' }]) {
    assert.equal(await service.recoverConversationForTab(request, () => true, async () => entry), null)
    assert.equal(state.getSnapshot(), before)
    assert.equal(extras.getSnapshot(), beforeExtras)
  }
})

test('a fresh authorized live recovery restores a retained passive draft without replaying newer durable metadata', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chat-unavailable-retry-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const index = new SqliteChatConversationIndexStore(openAgentChatDatabase({ dbPath: join(dir, 'chat.sqlite') }))
  index.upsertMany({ conversations: [durableEntry] })
  const extras = new MutableTabExtras({ 7: { profileId: 'profile-1' } })
  const flags: boolean[] = []
  const state = new RendererChatHostStore(unavailableState(), undefined, { subscribe: () => () => {} },
    { getSnapshot: extras.getSnapshot, subscribe: () => () => {}, pruneExtras: (_expected, _ids, commit) => commit() },
    { persist: () => true, publishConversationIndex: async (conversations, backfillRuntime, cachedMetadata, cachedMetadataProfileId) => {
      flags.push(cachedMetadata === true)
      index.upsertMany({ conversations, backfillRuntime, cachedMetadata, cachedMetadataProfileId })
    } }, async () => ({ ids: [7], persistedIds: [], windowCount: 1 }))
  const service = new RendererChatConversationService(state, extras)
  try {
    state.start()
    await new Promise<void>(resolve => setImmediate(resolve))
    const result = await service.recoverConversationForTab({ browserTabId: 7, profileId: 'profile-1', conversationId: 'saved-chat' },
      () => true, async id => {
        const fresh = index.getByConversationId(id)
        index.upsertMany({ conversations: [{ ...durableEntry, label: 'Newer title after read' }] })
        return fresh
      })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(result?.conversation.inputState?.inputValue, 'preserved draft')
    assert.equal(result?.conversation.inputState?.inputHtmlValue, '<b>preserved draft</b>')
    assert.deepEqual(state.getSnapshot().unavailableConversationsById, {})
    assert(flags.length > 0)
    assert(flags.every(Boolean), 'The imported record is never mistaken for a new local metadata edit')
    assert.equal(index.getByConversationId('saved-chat')?.label, 'Newer title after read')
  } finally { state.dispose() }
})

test('managed workspace detachment waits for native success before changing conversation state', async () => {
  const initial = { profileId: 'profile-1', projectPath: '/repo', projectLabel: 'Repo', worktreeStatus: 'failed' as const }
  const state = new MutableChatState(chatState({ tabExtrasById: { 7: initial } }))
  const extras = new MutableTabExtras({ 7: initial }), calls: unknown[] = []
  let finish!: (value: { persistenceRootPath: string | null }) => void
  const service = new RendererChatConversationService(state, extras, () => 100, () => 'chat',
    { setRuntimeSelection: (...args) => { calls.push(args) } }, {
      managed: () => true, execute: input => { calls.push(input); return new Promise(resolve => { finish = resolve }) },
      report: error => { throw error },
    })
  service.createConversationWithId({ browserTabId: 7, profileId: 'profile-1', projectPath: '/repo', conversationId: 'chat' })
  const detached = service.detachProjectFromBrowserTab(7)
  assert.equal(extras.getExtras(7)?.projectPath, '/repo')
  assert.equal(state.getSnapshot().conversationsByScopeId['scope:project:/repo']?.[0]?.id, 'chat')
  finish({ persistenceRootPath: 'browser-shell:scratch:profile-1:conversation:chat' })
  assert.equal(await detached, true)
  assert.equal(extras.getExtras(7)?.projectPath, undefined)
  assert.equal(extras.getExtras(7)?.worktreeStatus, undefined)
  assert.equal(state.getSnapshot().conversationsByScopeId['no-project:profile-1:7']?.[0]?.id, 'chat')
  assert.deepEqual(calls.at(-1), ['chat', { agentExecutionMode: 'no-project-browsing' }])
})

test('native detachment rejection never publishes app state or retries', async () => {
  const initial = { profileId: 'profile-1', projectPath: '/repo' }
  const state = new MutableChatState(chatState({ tabExtrasById: { 7: initial } })), extras = new MutableTabExtras({ 7: initial })
  let calls = 0; const errors: unknown[] = []
  const service = new RendererChatConversationService(state, extras, () => 100, () => 'chat',
    { setRuntimeSelection: () => { throw Error('must not update runtime') } }, {
      managed: () => true, execute: async () => { calls++; throw Error('native rejected') }, report: error => { errors.push(error) },
    })
  const before = state.getSnapshot()
  assert.equal(await service.detachProjectFromBrowserTab(7), false)
  assert.equal(calls, 1); assert.equal(errors.length, 1)
  assert.equal(state.getSnapshot(), before); assert.equal(extras.getExtras(7)?.projectPath, '/repo')
})

test('managed detach finds the original conversation bucket after an extras projection update', async () => {
  const initial = { profileId: 'profile-1', projectPath: '/repo', projectLabel: 'Repo' }
  const state = new MutableChatState(chatState({ tabExtrasById: { 7: initial } })), extras = new MutableTabExtras({ 7: initial })
  const service = new RendererChatConversationService(state, extras, () => 100, () => 'chat',
    { setRuntimeSelection: () => {} }, {
      managed: () => true, execute: async () => ({ persistenceRootPath: 'scratch:chat' }), report: error => { throw error },
    })
  service.createConversationWithId({ browserTabId: 7, profileId: 'profile-1', projectPath: '/repo', conversationId: 'chat' })
  extras.updateExtras(7, { projectPath: undefined, projectLabel: undefined })
  assert.equal(await service.detachProjectFromBrowserTab(7), true)
  assert.equal(state.getSnapshot().conversationsByScopeId['no-project:profile-1:7']?.[0]?.id, 'chat')
  assert.equal(state.getSnapshot().conversationsByScopeId['scope:project:/repo']?.length, 0)
})

test('later conversation binding wins over an in-flight detachment application update', async () => {
  const initial = { profileId: 'profile-1', projectPath: '/repo' }
  const state = new MutableChatState(chatState({ activeConversationIdByBrowserTabId: { 7: 'first' } })), extras = new MutableTabExtras({ 7: initial })
  let finish!: (value: { persistenceRootPath: string | null }) => void
  const service = new RendererChatConversationService(state, extras, () => 100, () => 'chat',
    { setRuntimeSelection: () => { throw Error('must not overwrite later binding') } }, {
      managed: () => true, execute: () => new Promise(resolve => { finish = resolve }), report: error => { throw error },
    })
  const request = service.detachProjectFromBrowserTab(7)
  state.setState(previous => ({ ...previous, activeConversationIdByBrowserTabId: { 7: 'second' } }))
  finish({ persistenceRootPath: 'scratch:first' })
  assert.equal(await request, false); assert.equal(extras.getExtras(7)?.projectPath, '/repo')
})

test('restored chat recovers its durable identity and original scope in a new tab', async () => {
  const state = new MutableChatState(chatState())
  const extras = new MutableTabExtras({ 7: { profileId: 'profile-1' } })
  const service = new RendererChatConversationService(state, extras)
  const request = { browserTabId: 7, profileId: 'profile-1', conversationId: durableEntry.conversationId }
  assert.equal(service.selectConversationForTab(request), null)
  const restored = await service.recoverConversationForTab(request, () => true, async () => durableEntry)
  assert.equal(restored?.scopeId, durableEntry.scopeId, 'must not recompute scope with tab 7')
  assert.equal(restored?.conversation.label, durableEntry.label)
  assert.equal(restored?.conversation.createdAt, 10)
  assert.equal(extras.getExtras(7)?.persistenceRootPath, '/saved/chat')
  assert.equal(service.selectConversationForTab(request)?.conversation.id, durableEntry.conversationId)
})

test('a changed model survives a fresh renderer and reopening from History', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chat-model-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'chat.sqlite')
  const db = openAgentChatDatabase({ dbPath })
  const index = new SqliteChatConversationIndexStore(db)
  const initialRuntime = {
    status: 'conversation-scoped',
    selection: { provider: 'codex-bridge', model: 'codex-bridge/gpt-5.5', credentialSource: 'codex-config' },
  } as const
  const selectedRuntime = {
    status: 'conversation-scoped',
    selection: {
      provider: 'codex-bridge', model: 'codex-bridge/gpt-5.4', credentialSource: 'codex-config',
      intelligenceLevel: 'high', speed: 'fast',
    },
  } as const
  index.upsertMany({ conversations: [{ ...durableEntry, runtime: initialRuntime }] })
  index.upsertMany({ conversations: [{ ...durableEntry, runtime: selectedRuntime }] })
  index.upsertMany({ conversations: [{ ...durableEntry, runtime: initialRuntime }], backfillRuntime: true })
  index.upsertMany({ conversations: [{ ...durableEntry, label: 'Renamed' }] })
  index.touchFromHistorySave({
    scopeId: durableEntry.scopeId, sessionId: durableEntry.conversationId,
    persistenceRootPath: durableEntry.persistenceRootPath, updatedAt: 40,
  })

  const reopened = new SqliteChatConversationIndexStore(openAgentChatDatabase({ dbPath }))
  const entry = reopened.getByConversationId(durableEntry.conversationId)
  assert.ok(entry)
  assert.deepEqual(entry.runtime, selectedRuntime)
  assert.deepEqual(reopened.listRecent()[0]?.runtime, selectedRuntime)

  // A second window saved this older model and conversation to localStorage.
  const state = new RendererChatHostStore(chatState({
    runtimeByConversationId: { [entry.conversationId]: { ...initialRuntime.selection, permissionMode: 'ask' } },
    conversationsByScopeId: { [entry.scopeId]: [{
      id: entry.conversationId, label: entry.label, createdAt: 1, lastUsedAt: 20,
    }] },
  }))
  const service = new RendererChatConversationService(state, new MutableTabExtras({}))
  const request = { browserTabId: 7, profileId: 'profile-1', conversationId: entry.conversationId }
  const restored = await service.recoverConversationForTab(request, () => true, async () => entry)
  assert.equal(restored?.scopeId, entry.scopeId)
  assert.deepEqual(state.getSnapshot().runtimeByConversationId[entry.conversationId], {
    ...selectedRuntime.selection, permissionMode: 'ask',
  })
  assert.equal(state.getSnapshot().runtimeStatusByConversationId[entry.conversationId], selectedRuntime.status)
})

test('a legacy chat recovers the model from its last recorded turn if its pick is missing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chat-legacy-model-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const db = openAgentChatDatabase({ dbPath: join(dir, 'chat.sqlite') })
  const index = new SqliteChatConversationIndexStore(db)
  index.upsertMany({ conversations: [durableEntry] })
  const provider = 'codex-bridge'
  const insertTurn = db.prepare(`
    INSERT INTO turns (id, request_id, conversation_id, model, status, active_turn_index, created_at)
    VALUES (?, ?, ?, ?, 'completed', ?, ?)
  `)
  const insertEvent = db.prepare(`
    INSERT INTO events (turn_id, seq, event_id, kind, created_at, payload_json)
    VALUES (?, 1, ?, 'turn.started', ?, ?)
  `)
  for (const [ordinal, model] of ['codex-bridge/gpt-5.5', 'codex-bridge/gpt-5.4'].entries()) {
    const id = `turn-${ordinal}`
    insertTurn.run(id, id, durableEntry.conversationId, model, ordinal, 100 + ordinal)
    insertEvent.run(id, id, 100 + ordinal, JSON.stringify({ payload: { provider, model } }))
  }

  const state = new MutableChatState(chatState())
  const service = new RendererChatConversationService(state, new MutableTabExtras({}))
  const request = { browserTabId: 7, profileId: 'profile-1', conversationId: durableEntry.conversationId }
  service.createConversationWithId(request)
  await service.recoverConversationForTab(request, () => true, async id => index.getByConversationId(id))
  assert.deepEqual(state.getSnapshot().runtimeByConversationId[request.conversationId], {
    provider, model: 'codex-bridge/gpt-5.4',
  })
})

test('restored project chat recovers its folder from an index entry created by history save', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chat-project-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const db = openAgentChatDatabase({ dbPath: join(dir, 'chat.sqlite') })
  const index = new SqliteChatConversationIndexStore(db)
  const projectPath = '/saved/project'
  const scopeId = `scope:project:${projectPath}`
  index.touchFromHistorySave({ sessionId: 'project-chat', scopeId, persistenceRootPath: projectPath, updatedAt: 20 })
  const entry = index.getByConversationId('project-chat')
  assert.equal(entry?.workspaceKind, 'project')
  assert.equal(entry?.projectPath, undefined, 'history saves do not persist a separate project_path')
  const state = new MutableChatState(chatState())
  const extras = new MutableTabExtras({ 7: { profileId: 'profile-1' } })
  const service = new RendererChatConversationService(state, extras)
  const restored = await service.recoverConversationForTab({ browserTabId: 7, profileId: 'profile-1',
    conversationId: 'project-chat' }, () => true, async () => entry)
  assert.equal(restored?.scopeId, scopeId)
  assert.equal(restored?.conversation.workspace?.kind, 'project')
  assert.equal(restored?.conversation.workspace?.cwdPath, projectPath)
  assert.equal(extras.getExtras(7)?.projectPath, projectPath)
  assert.equal(extras.getExtras(7)?.persistenceRootPath, projectPath)
})

test('restore lookup rejects missing and foreign chats without creating a conversation', async () => {
  for (const entry of [null, { ...durableEntry, profileId: 'other-profile' },
    { ...durableEntry, conversationId: 'other-chat' },
    { ...durableEntry, profileId: undefined, scopeId: 'no-project:other-profile:99' }]) {
    const state = new MutableChatState(chatState())
    const service = new RendererChatConversationService(state, new MutableTabExtras({}))
    const before = state.getSnapshot()
    assert.equal(await service.recoverConversationForTab({ browserTabId: 7, profileId: 'profile-1',
      conversationId: durableEntry.conversationId }, () => true, async () => entry), null)
    assert.equal(state.getSnapshot(), before)
  }
})

test('late restore lookup cannot rebind a navigated, reloaded or disposed surface', async () => {
  const state = new MutableChatState(chatState())
  const service = new RendererChatConversationService(state, new MutableTabExtras({}))
  let current = true
  let resolve!: (entry: BrowserShellChatConversationIndexEntry) => void
  const result = service.recoverConversationForTab({ browserTabId: 7, profileId: 'profile-1',
    conversationId: durableEntry.conversationId }, () => current, () => new Promise(done => { resolve = done }))
  const before = state.getSnapshot()
  current = false
  resolve(durableEntry)
  assert.equal(await result, null)
  assert.equal(state.getSnapshot(), before)
})

test('a model picked while a durable lookup is pending wins over its response', async () => {
  const id = durableEntry.conversationId
  const state = new RendererChatHostStore(chatState({
    runtimeByConversationId: { [id]: { model: 'cursor/stale', provider: 'cursor' } },
  }))
  const service = new RendererChatConversationService(state, new MutableTabExtras({}))
  const request = { browserTabId: 7, profileId: 'profile-1', conversationId: id }
  const entry = { ...durableEntry, runtime: {
    status: 'conversation-scoped' as const, selection: { model: 'cursor/saved', provider: 'cursor' },
  } }
  let finish!: (entry: BrowserShellChatConversationIndexEntry) => void
  assert.equal(service.shouldRestoreRuntime(id), true)
  const restore = service.recoverConversationForTab(request, () => true, () => new Promise(done => { finish = done }))
  state.dispatch({ kind: 'setRuntimeSelection', conversationId: id, patch: { provider: 'cursor', model: 'cursor/live' } })
  finish(entry)
  await restore
  await service.recoverConversationForTab(request, () => true, async () => entry)
  assert.equal(service.shouldRestoreRuntime(id), false)
  assert.equal(state.getSnapshot().runtimeByConversationId[id].model, 'cursor/live')
})

test('restore lookup preserves a live conversation created while the index read was pending', async () => {
  const state = new MutableChatState(chatState())
  const service = new RendererChatConversationService(state, new MutableTabExtras({}))
  const request = { browserTabId: 7, profileId: 'profile-1', conversationId: durableEntry.conversationId }
  let resolve!: (entry: BrowserShellChatConversationIndexEntry) => void
  const result = service.recoverConversationForTab(request, () => true, () => new Promise(done => { resolve = done }))
  service.createConversationWithId({ ...request, label: 'Newer live title' })
  resolve(durableEntry)
  assert.equal((await result)?.conversation.label, 'Newer live title')
})

test('conversation presentation and draft mutations are owned outside React', () => {
  const conversation = {
    id: 'chat:existing',
    label: 'New Chat',
    labelSource: 'default' as const,
    createdAt: 10,
    lastUsedAt: 10,
    inputState: {
      inputValue: 'before',
      inputHtmlValue: '<p>before</p>',
    },
  }
  const state = new MutableChatState(chatState({
    conversationsByScopeId: { scope: [conversation] },
  }))
  const service = new RendererChatConversationService(
    state,
    new MutableTabExtras({ 7: { profileId: 'profile-1' } }),
    () => 500,
  )

  assert.equal(service.setConversationFaviconStatus(conversation.id, 'streaming'), true)
  assert.equal(state.getSnapshot().conversationFaviconStatusById[conversation.id], 'streaming')
  assert.equal(service.setConversationFaviconStatus(conversation.id, 'streaming'), false)

  assert.equal(service.setConversationHoverPreviewText(conversation.id, '  main  '), true)
  assert.equal(state.getSnapshot().conversationHoverPreviewTextById[conversation.id], 'main')

  assert.equal(service.updateConversationLabel('scope', conversation.id, '  Native title  ', {
    source: 'harness',
    replacePolicy: 'if-generic',
  }), true)
  assert.equal(state.getSnapshot().conversationsByScopeId.scope?.[0]?.label, 'Native title')
  assert.equal(state.getSnapshot().conversationsByScopeId.scope?.[0]?.labelSource, 'harness')

  assert.equal(service.markConversationMessageActivity('scope', conversation.id), true)
  assert.equal(state.getSnapshot().conversationsByScopeId.scope?.[0]?.lastMessageAt, 500)
  assert.equal(state.getSnapshot().conversationsByScopeId.scope?.[0]?.lastUsedAt, 500)

  assert.equal(service.updateConversationInputState('scope', conversation.id, {
    inputValue: 'after',
    inputHtmlValue: undefined,
  }), true)
  assert.deepEqual(state.getSnapshot().conversationsByScopeId.scope?.[0]?.inputState, {
    inputValue: 'after',
  })

  assert.equal(service.setConversationFaviconStatus(conversation.id, null), true)
  assert.equal(service.setConversationHoverPreviewText(conversation.id, null), true)
  assert.equal(state.getSnapshot().conversationFaviconStatusById[conversation.id], undefined)
  assert.equal(state.getSnapshot().conversationHoverPreviewTextById[conversation.id], undefined)
})

test('browser context sync and tab cleanup are owned outside React', () => {
  const state = new MutableChatState(chatState({
    activeConversationIdByBrowserTabId: { 7: 'chat:existing' },
    pendingSeedByBrowserTabId: { 7: 'draft' },
    pendingSeedMentionContextsByBrowserTabId: { 7: [] },
    pendingSeedHtmlContentByBrowserTabId: { 7: '<p>draft</p>' },
    pendingSeedImageAttachmentsByBrowserTabId: { 7: [] },
  }))
  const extras = new MutableTabExtras({ 7: { profileId: 'profile-1' } })
  const service = new RendererChatConversationService(state, extras, () => 600)

  assert.equal(service.syncBrowserTabs([
    { tabId: 7, title: 'One', url: 'https://example.com', active: true },
    { tabId: 8, title: 'Two', url: 'https://example.com/two', active: false },
  ]), true)
  assert.equal(service.setActiveBrowserViewContext({
    id: 'view-2',
    slotId: 'slot-2',
    focusedBrowserTabId: 7,
    visibleBrowserTabIds: [7, 8],
  }), true)
  assert.equal(service.setActiveBrowserTabContext({
    browserTabId: 7,
    profileId: 'profile-1',
    projectPath: '/repo',
    projectLabel: 'Repo',
  }), true)
  assert.equal(service.setPendingSeedForBrowserTab(7, '  explain  ', [], '<p>explain</p>'), true)
  assert.equal(state.getSnapshot().pendingSeedByBrowserTabId[7], 'explain')
  assert.equal(state.getSnapshot().tabExtrasById[7]?.projectPath, '/repo')

  assert.equal(service.removeBrowserTab(7), true)
  assert.equal(extras.getExtras(7), undefined)
  assert.equal(state.getSnapshot().activeConversationIdByBrowserTabId[7], undefined)
  assert.equal(state.getSnapshot().pendingSeedByBrowserTabId[7], undefined)
  assert.deepEqual(state.getSnapshot().activeBrowserViewContext?.visibleBrowserTabIds, [8])
  assert.equal(state.getSnapshot().activeBrowserViewContext?.focusedBrowserTabId, 8)
})
