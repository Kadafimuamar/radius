import assert from 'node:assert/strict'
import test from 'node:test'

import {
  applyRuntimeProviderModelsFromSettingsPreferences,
  runtimeCatalogForProvider,
} from '../../src/shared/chat/browser-shell-runtime-provider-data.ts'
import type { BrowserShellAgentAuthStatuses } from '../../src/shared/agent-auth/contracts.ts'
import {
  chatHostReducer,
  type ChatHostAction,
} from '../../src/renderer/features/chat/host/browser-shell-chat-host-reducer.ts'
import {
  CHAT_HOST_REDUCER_DEPS,
  createInitialBrowserShellChatHostState,
  type BrowserShellChatHostState,
} from '../../src/renderer/features/chat/host/browser-shell-chat-host-state.ts'
import { RendererChatRuntimeService } from '../../src/renderer/features/chat/host/renderer-chat-runtime-service.ts'

class MutableSource<T> {
  private readonly listeners = new Set<() => void>()

  constructor(private snapshot: T) {}

  readonly getSnapshot = (): T => this.snapshot

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  publish(snapshot: T): void {
    this.snapshot = snapshot
    for (const listener of this.listeners) listener()
  }
}

test('retired settings callbacks do no work, including after a new runtime service lifetime starts', () => {
  const callbacks: Array<() => void> = []
  let reads = 0, cleanups = 0
  const service = new RendererChatRuntimeService({ getSnapshot: createInitialBrowserShellChatHostState, dispatch: () => false }, {
    getSnapshot: () => { reads++; return { declaredChatDefaults: null } },
    subscribe: callback => { callbacks.push(callback); return () => { cleanups++ } },
  }, { getSnapshot: () => ({ statuses: null }), subscribe: callback => { callbacks.push(callback); return () => { cleanups++ } } })
  service.start()
  service.dispose()
  const retired = callbacks.slice(), afterDispose = reads
  for (let i = 0; i < 500; i++) for (const callback of retired) callback()
  assert.equal(reads, afterDispose)
  assert.equal(service.getSnapshot(), 0)
  assert.equal(cleanups, 2)
  service.start()
  const afterRestart = reads
  for (const callback of retired) callback()
  assert.equal(reads, afterRestart)
  callbacks.at(-1)!()
  assert.equal(service.getSnapshot(), 1)
  service.dispose()
  assert.equal(cleanups, 4)
})

test('synchronous settings delivery can dispose startup without leaking its late cleanup handle', () => {
  let settingsCleanup = 0, authSubscriptions = 0
  const service = new RendererChatRuntimeService({ getSnapshot: createInitialBrowserShellChatHostState, dispatch: () => false }, {
    getSnapshot: () => ({ declaredChatDefaults: null }),
    subscribe: callback => { callback(); return () => { settingsCleanup++ } },
  }, { getSnapshot: () => ({ statuses: null }), subscribe: () => { authSubscriptions++; return () => {} } })
  service.subscribe(() => service.dispose())
  assert.equal(service.start(), false)
  assert.equal(settingsCleanup, 1)
  assert.equal(authSubscriptions, 0)
  assert.equal(service.dispose(), false)
})

test('auth startup disposal prevents subsequent settings reads and subscriptions', () => {
  let reads = 0, subscriptions = 0
  const service = new RendererChatRuntimeService({ getSnapshot: createInitialBrowserShellChatHostState, dispatch: () => false }, {
    getSnapshot: () => { reads++; return { declaredChatDefaults: null } },
    subscribe: () => { subscriptions++; return () => {} },
  }, { getSnapshot: () => ({ statuses: null }), subscribe: () => { subscriptions++; return () => {} },
    start: () => { service.dispose(); return true } })
  assert.equal(service.start(), false)
  assert.equal(reads, 0)
  assert.equal(subscriptions, 0)
})

test('failed runtime subscription releases already acquired observers and preserves the failure', () => {
  const failure = new Error('subscription failed')
  let cleanups = 0
  const service = new RendererChatRuntimeService({ getSnapshot: createInitialBrowserShellChatHostState, dispatch: () => false }, {
    getSnapshot: () => ({ declaredChatDefaults: null }),
    subscribe: () => () => { cleanups++ },
  }, { getSnapshot: () => ({ statuses: null }), subscribe: () => { throw failure } })
  assert.throws(() => service.start(), error => error === failure)
  assert.equal(cleanups, 1)
  assert.equal(service.dispose(), false)
})

test('a throwing cleanup does not retain the other runtime observer or mask the startup error', () => {
  const cleanupFailure = new Error('cleanup failed'), startupFailure = new Error('startup failed')
  for (const failingStartup of [false, true]) {
    let cleanups = 0, callback!: () => void
    const service = new RendererChatRuntimeService({ getSnapshot: createInitialBrowserShellChatHostState, dispatch: () => false }, {
      getSnapshot: () => ({ declaredChatDefaults: null }),
      subscribe: value => { callback = value; return () => { cleanups++; throw cleanupFailure } },
    }, { getSnapshot: () => ({ statuses: null }), subscribe: () => {
      if (failingStartup) throw startupFailure
      return () => { cleanups++ }
    } })
    if (failingStartup) assert.throws(() => service.start(), error => error === startupFailure)
    else { service.start(); assert.throws(() => service.dispose(), error => error === cleanupFailure) }
    assert.equal(cleanups, failingStartup ? 1 : 2)
    callback()
    assert.equal(service.getSnapshot(), 0)
    assert.equal(service.dispose(), false)
  }
})

test('a replacement runtime lifetime keeps its observers when the old subscription returns', () => {
  let subscriptions = 0, cleanups = 0, replace = true
  const callbacks: Array<() => void> = []
  const settings = {
    getSnapshot: () => ({ declaredChatDefaults: null }),
    subscribe: (callback: () => void) => {
      callbacks.push(callback); subscriptions++
      if (replace) { replace = false; service.dispose(); assert.equal(service.start(), true) }
      return () => { cleanups++ }
    },
  }
  const service = new RendererChatRuntimeService({ getSnapshot: createInitialBrowserShellChatHostState, dispatch: () => false },
    settings, { getSnapshot: () => ({ statuses: null }), subscribe: callback => { callbacks.push(callback); subscriptions++; return () => { cleanups++ } } })
  assert.equal(service.start(), false)
  assert.equal(subscriptions, 3)
  assert.equal(cleanups, 1)
  callbacks[0]()
  assert.equal(service.getSnapshot(), 0)
  callbacks[1]()
  assert.equal(service.getSnapshot(), 1)
  service.dispose()
  assert.equal(cleanups, 3)
})

test('disposal during draft pinning stops the old scan and its revision publication', () => {
  const state = { ...createInitialBrowserShellChatHostState(), browserTabs: [1, 2].map(tabId => ({
    tabId, title: 'Draft', url: 'radius://chat/', active: tabId === 1,
  })) }
  const settings = new MutableSource<{ declaredChatDefaults: null; chatLastUsedRuntime: import('../../src/shared/chat/last-used-runtime').ChatLastUsedRuntimeMemory }>({
    declaredChatDefaults: null, chatLastUsedRuntime: { projects: {} },
  })
  const writes: number[] = []
  let published = 0
  const service = new RendererChatRuntimeService({ getSnapshot: () => state, dispatch: () => false }, settings,
    new MutableSource({ statuses: null }), { getExtras: () => undefined, updateExtras: id => { writes.push(id); service.dispose() } })
  service.subscribe(() => { published++ })
  service.start()
  settings.publish({ declaredChatDefaults: null, chatLastUsedRuntime: { global: { model: 'codex-bridge/gpt-5.4' }, projects: {} } })
  assert.deepEqual(writes, [1])
  assert.equal(published, 0)
  assert.equal(service.getSnapshot(), 0)
})

test('runtime defaults and committed turn state are resolved outside React', () => {
  let state: BrowserShellChatHostState = {
    ...createInitialBrowserShellChatHostState(),
    conversationsByScopeId: {
      scope: [{
        id: 'chat:1',
        label: 'New Chat',
        createdAt: 1,
        lastUsedAt: 1,
      }],
    },
  }
  const stateSource = {
    getSnapshot: () => state,
    dispatch: (action: ChatHostAction) => {
      const next = chatHostReducer(state, action, CHAT_HOST_REDUCER_DEPS)
      const changed = next !== state
      state = next
      return changed
    },
  }
  const settings = new MutableSource({ declaredChatDefaults: { permissions: 'manual' as const } })
  const auth = new MutableSource({ statuses: null as BrowserShellAgentAuthStatuses | null })
  let authStartCount = 0
  const service = new RendererChatRuntimeService(stateSource, settings, {
    getSnapshot: auth.getSnapshot,
    subscribe: auth.subscribe,
    start: () => {
      authStartCount += 1
      return true
    },
  })

  assert.equal(service.start(), true)
  assert.equal(service.start(), false)
  assert.equal(authStartCount, 1)
  assert.equal(service.getRuntimeSelection('chat:1').permissionMode, 'ask')

  service.setRuntimeSelection('chat:1', { permissionMode: 'bypass' })
  assert.equal(state.runtimeByConversationId['chat:1']?.permissionMode, 'bypass')
  assert.equal(state.runtimeSelectionRevision, 1)

  const selection = service.getRuntimeSelection('chat:1')
  service.beginConversationTurn('scope', 'chat:1', selection, 100)
  assert.equal(state.runtimeStatusByConversationId['chat:1'], 'conversation-scoped')
  assert.equal(state.conversationsByScopeId.scope?.[0]?.lastMessageAt, 100)
  assert.equal(state.conversationsByScopeId.scope?.[0]?.lastUsedAt, 100)

  let revisions = 0
  const unsubscribe = service.subscribe(() => { revisions += 1 })
  settings.publish({ declaredChatDefaults: { permissions: 'full' as const } })
  auth.publish({ statuses: null })
  assert.equal(revisions, 2)
  unsubscribe()
  assert.equal(service.dispose(), true)
})


test('restoring before model discovery keeps the saved model available when the catalog arrives', t => {
  const conversationId = 'chat:account-model'
  const provider = 'cursor'
  const model = 'cursor/account-model'
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage: {
        getItem: () => JSON.stringify({
          runtimeByConversationId: { [conversationId]: { provider, model } },
          runtimeStatusByConversationId: { [conversationId]: 'conversation-scoped' },
        }),
      },
    },
  })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
    applyRuntimeProviderModelsFromSettingsPreferences({})
  })
  const state = createInitialBrowserShellChatHostState()
  const settings = new MutableSource({ declaredChatDefaults: null, hydrated: false })
  const service = new RendererChatRuntimeService({
    getSnapshot: () => state,
    dispatch: () => false,
  }, settings, new MutableSource({ statuses: null }))

  assert.equal(service.getRuntimeSelection(conversationId).model, model)
  const catalog = runtimeCatalogForProvider(provider)!
  applyRuntimeProviderModelsFromSettingsPreferences({
    agentHarnessRuntimeCatalogs: {
      [provider]: { ...catalog, models: [...catalog.models, { id: model, label: 'Account model' }] },
    },
  })
  settings.publish({ declaredChatDefaults: null, hydrated: true })
  assert.equal(service.getRuntimeSelection(conversationId).model, model)
})

test('draft and conversation selections are tab-local and copied without source revisions', () => {
  let state = createInitialBrowserShellChatHostState()
  const byId: Record<number, import('../../src/renderer/features/tabs/state/tab-extras-store').BrowserShellTabExtras> = {}
  const extras = { getExtras: (id: number) => byId[id], updateExtras: (id: number, patch: Partial<typeof byId[number]>) =>
    (byId[id] = { ...byId[id], ...patch }) }
  const settings = new MutableSource({ declaredChatDefaults: null })
  const service = new RendererChatRuntimeService({ getSnapshot: () => state, dispatch: action => {
    state = chatHostReducer(state, action, CHAT_HOST_REDUCER_DEPS); return true
  } }, settings, new MutableSource({ statuses: null }), extras)
  const selection = { provider: 'codex-bridge', model: 'codex-bridge/gpt-5.4', credentialSource: 'codex-config', intelligenceLevel: 'xhigh',
    speed: 'fast', agentExecutionMode: 'project', permissionMode: 'ask', chatMode: 'agent' } as const
  service.setStartRuntimeSelection(7, { ...selection, revision: 17 })
  assert.deepEqual(service.getRuntimeSelectionForTab(7), selection)
  assert.notDeepEqual(service.getRuntimeSelectionForTab(8), selection)
  service.setRuntimeSelection('source-chat', selection)
  extras.updateExtras(7, { activeConversationId: 'source-chat' })
  service.setRuntimeSelection('source-chat', { intelligenceLevel: 'low' })
  assert.deepEqual(service.getRuntimeSelectionForTab(7), { ...selection, intelligenceLevel: 'low' })
  assert.equal(settings.getSnapshot().declaredChatDefaults, null)
})

test('creation URL shows the same nondefault model, effort and fast mode as native metadata', async t => {
  const { seedChatCreation } = await import('../../src/renderer/features/tabs/runtime/chat-creation-seed')
  const { rendererProfilesStore } = await import('../../src/renderer/features/profiles/state/renderer-profiles-store')
  const { readNewtabPresentationSeedFromUrl } = await import('../../src/shared/internal-pages/newtab-presentation-seed')
  const profile = { id: 'profile', name: 'Profile', colorId: 'blue', createdAt: 1, updatedAt: 1 }
  t.mock.method(rendererProfilesStore, 'getSnapshot', () => ({ ready: true, currentProfile: profile, profiles: [profile] }))
  const startChatRuntime = { provider: 'codex-bridge', model: 'codex-bridge/gpt-5.4', credentialSource: 'codex-config',
    intelligenceLevel: 'xhigh', speed: 'fast', agentExecutionMode: 'project', permissionMode: 'ask', chatMode: 'agent' } as const
  const url = seedChatCreation('radius://chat/', { profileId: profile.id, startChatRuntime })
  const seed = readNewtabPresentationSeedFromUrl(url)!
  assert.deepEqual(seed.runtime.selection, startChatRuntime)
  assert.equal(seed.runtime.modelLabel, 'GPT-5.4')
  assert.equal(seed.runtime.modelIcon, 'openai')
  assert.equal(seed.runtime.intelligenceLabel, 'Extra High')
  assert.equal(seed.runtime.showSpeed, true)
})

test('creation carries a successful empty branch lookup separately from a missing or failed lookup', async () => {
  const { seedChatCreation } = await import('../../src/renderer/features/tabs/runtime/chat-creation-seed')
  const { readChatCreationSeed, creationBranchLabel } = await import('../../src/shared/chat/chat-creation-seed')
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const projectPath = '/repo/detached-worktree'
  try {
    for (const response of [undefined, { success: false, projectPath, currentBranch: null },
      { success: true, projectPath, currentBranch: null }, { success: true, projectPath, currentBranch: 'main' }]) {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: {
        addEventListener() {}, removeEventListener() {},
        localStorage: { getItem: (key: string) => key === 'browser-shell.project-git.surface-state.v1'
          ? JSON.stringify(response ? { [projectPath]: { response, updatedAt: 1 } } : {}) : null },
      } })
      const seed = readChatCreationSeed(seedChatCreation('radius://chat/', {
        projectPath, projectLabel: 'Detached worktree', workspaceKind: 'worktree',
      }))!
      assert.equal(seed.branchResolved, response?.success === true)
      assert.equal(creationBranchLabel(seed), response?.success ? response.currentBranch ?? 'Choose a branch' : 'Loading')
    }
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('a known chat always boots on its own runtime, even when it equals the shared default', async t => {
  const { chatPresentationSeedForUrl, seedChatCreation } = await import('../../src/renderer/features/tabs/runtime/chat-creation-seed')
  const { rendererProfilesStore } = await import('../../src/renderer/features/profiles/state/renderer-profiles-store')
  const { rendererChatHostStore } = await import('../../src/renderer/features/chat/host/renderer-chat-host-store')
  const { rendererChatRuntimeService } = await import('../../src/renderer/features/chat/host/renderer-chat-runtime-service')
  const { readNewtabPresentationSeedFromUrl } = await import('../../src/shared/internal-pages/newtab-presentation-seed')
  const { buildChatPageUrl: chatPageUrl } = await import('../../src/shared/chat/chat-url')
  const profile = { id: 'profile', name: 'Profile', colorId: 'blue', createdAt: 1, updatedAt: 1 }
  t.mock.method(rendererProfilesStore, 'getSnapshot', () => ({ ready: true, currentProfile: profile, profiles: [profile] }))
  const shared = readNewtabPresentationSeedFromUrl(seedChatCreation('radius://chat/', { profileId: profile.id }))!
  assert.equal(shared.runtime.scope, undefined)

  const state = createInitialBrowserShellChatHostState()
  t.mock.method(rendererChatHostStore, 'getSnapshot', () => ({
    ...state, runtimeByConversationId: { 'known-chat': shared.runtime.selection },
  }))
  t.mock.method(rendererChatRuntimeService, 'getRuntimeSelection', () => shared.runtime.selection)

  // Unmarked, the page would prefer what it last remembered for this chat,
  // which is stale once the model was changed from another surface.
  const known = chatPresentationSeedForUrl(chatPageUrl('known-chat'), shared)!
  assert.equal(known.runtime.scope, 'tab')
  assert.deepEqual(known.runtime.selection, shared.runtime.selection)
  // A chat the host has not heard of yet has nothing better than the shared seed.
  assert.equal(chatPresentationSeedForUrl(chatPageUrl('unknown-chat'), shared), shared)
  assert.equal(chatPresentationSeedForUrl('radius://chat/', shared), shared)
})
