import test from 'node:test'
import assert from 'node:assert/strict'

import {
  chatHostReducer,
  dismissedCurrentTabKey,
  type ChatHostReducerDeps,
} from '../../src/renderer/features/chat/host/browser-shell-chat-host-reducer.ts'
import type { BrowserShellChatHostState } from '../../src/renderer/features/chat/host/browser-shell-chat-host-state.ts'

const deps: ChatHostReducerDeps = {
  normalizeRuntimeProvider: (provider) => provider ?? 'pi',
  defaultModelForProvider: (provider) => {
    if (provider === 'pi') return 'pi-default'
    return `${provider}/default`
  },
  defaultIntelligenceLevel: 'xhigh',
  defaultSpeed: 'standard',
  credentialSourceForRuntimeModel: () => undefined,
  normalizeIntelligenceLevel: (level) => (
    level === 'low' || level === 'medium' || level === 'high' || level === 'xhigh' ? level : 'xhigh'
  ),
  normalizeSpeed: (speed) => (speed === 'fast' || speed === 'standard' ? speed : 'standard'),
}

function makeBaseState(): BrowserShellChatHostState {
  return {
    conversationsByScopeId: {},
    conversationHistoryByScopeId: {},
    activeConversationIdByBrowserTabId: {},
    tabExtrasById: {},
    activeBrowserTabId: null,
    activeBrowserViewContext: null,
    pendingSeedByBrowserTabId: {},
    browserTabs: [],
    runtimeByConversationId: {},
    runtimeStatusByConversationId: {},
    dismissedCurrentTabByConversationId: {},
    displayedCurrentTabByConversationId: {},
  } as unknown as BrowserShellChatHostState
}

test('beginConversationTurn atomically scopes runtime and records message activity', () => {
  const initial = makeBaseState()
  const conversation = {
    id: 'c1',
    label: 'Chat',
    labelSource: 'default' as const,
    createdAt: 1,
    lastUsedAt: 1,
  }
  initial.conversationsByScopeId.s1 = [conversation]
  initial.conversationHistoryByScopeId.s1 = [conversation]
  initial.runtimeByConversationId.c1 = { permissionMode: 'ask' }
  initial.runtimeStatusByConversationId.c1 = 'inheriting'
  const selection = {
    provider: 'pi' as const,
    model: 'pi-default',
    intelligenceLevel: 'xhigh' as const,
    speed: 'standard' as const,
    agentExecutionMode: 'no-project-browsing' as const,
    permissionMode: 'ask' as const,
    chatMode: 'agent' as const,
  }

  const scoped = chatHostReducer(initial, {
    kind: 'beginConversationTurn',
    scopeId: 's1',
    conversationId: 'c1',
    selection,
    timestamp: 10,
  }, deps)
  assert.equal(scoped.runtimeStatusByConversationId.c1, 'conversation-scoped')
  assert.deepEqual(scoped.runtimeByConversationId.c1, selection)
  assert.equal(scoped.conversationsByScopeId.s1[0]?.lastMessageAt, 10)
  assert.equal(scoped.conversationHistoryByScopeId.s1[0]?.lastMessageAt, 10)

  const repeated = chatHostReducer(scoped, {
    kind: 'beginConversationTurn',
    scopeId: 's1',
    conversationId: 'c1',
    selection: { ...selection, permissionMode: 'bypass' },
    timestamp: 20,
  }, deps)
  assert.deepEqual(repeated.runtimeByConversationId.c1, selection)
  assert.equal(repeated.conversationsByScopeId.s1[0]?.lastMessageAt, 20)
  assert.equal(repeated.conversationHistoryByScopeId.s1[0]?.lastMessageAt, 20)
})

test('dismissCurrentTab adds the conversation id and is idempotent', () => {
  const initial = makeBaseState()
  const next = chatHostReducer(initial, { kind: 'dismissCurrentTab', conversationId: 'c1' }, deps)
  assert.deepEqual(next.dismissedCurrentTabByConversationId, { c1: true })
  assert.notEqual(next, initial)

  const second = chatHostReducer(next, { kind: 'dismissCurrentTab', conversationId: 'c1' }, deps)
  assert.equal(second, next, 'idempotent dismiss returns same reference')
})

test('dismissCurrentTab can dismiss a single visible tab card', () => {
  const initial = makeBaseState()
  const next = chatHostReducer(initial, { kind: 'dismissCurrentTab', conversationId: 'c1', browserTabId: 7 }, deps)
  assert.deepEqual(next.dismissedCurrentTabByConversationId, { [dismissedCurrentTabKey('c1', 7)]: true })

  const secondTab = chatHostReducer(next, { kind: 'dismissCurrentTab', conversationId: 'c1', browserTabId: 8 }, deps)
  assert.deepEqual(secondTab.dismissedCurrentTabByConversationId, {
    [dismissedCurrentTabKey('c1', 7)]: true,
    [dismissedCurrentTabKey('c1', 8)]: true,
  })

  const restoredOne = chatHostReducer(secondTab, { kind: 'restoreCurrentTab', conversationId: 'c1', browserTabId: 7 }, deps)
  assert.deepEqual(restoredOne.dismissedCurrentTabByConversationId, { [dismissedCurrentTabKey('c1', 8)]: true })
})

test('restoreCurrentTab removes the conversation id and is idempotent', () => {
  const dismissedGroup = chatHostReducer(
    makeBaseState(),
    { kind: 'dismissCurrentTab', conversationId: 'c1' },
    deps,
  )
  const dismissed = chatHostReducer(
    dismissedGroup,
    { kind: 'dismissCurrentTab', conversationId: 'c1', browserTabId: 7 },
    deps,
  )
  const restored = chatHostReducer(
    dismissed,
    { kind: 'restoreCurrentTab', conversationId: 'c1' },
    deps,
  )
  assert.deepEqual(restored.dismissedCurrentTabByConversationId, {})
  assert.notEqual(restored, dismissed)

  const noop = chatHostReducer(
    restored,
    { kind: 'restoreCurrentTab', conversationId: 'c1' },
    deps,
  )
  assert.equal(noop, restored, 'restoring already-absent conversation returns same reference')
})

test('setDisplayedCurrentTab writes a snapshot when fresh', () => {
  const initial = makeBaseState()
  const next = chatHostReducer(
    initial,
    {
      kind: 'setDisplayedCurrentTab',
      conversationId: 'c1',
      snapshot: { url: 'https://a', title: 'A' },
    },
    deps,
  )
  assert.deepEqual(next.displayedCurrentTabByConversationId, {
    c1: { url: 'https://a', title: 'A' },
  })
})

test('setDisplayedCurrentTab preserves the displayed browser tab id', () => {
  const initial = makeBaseState()
  const next = chatHostReducer(
    initial,
    {
      kind: 'setDisplayedCurrentTab',
      conversationId: 'c1',
      snapshot: { url: 'https://a', title: 'A', tabId: '7' },
    },
    deps,
  )
  assert.deepEqual(next.displayedCurrentTabByConversationId, {
    c1: { url: 'https://a', title: 'A', tabId: '7' },
  })
})

test('setDisplayedCurrentTab no-ops when the snapshot is identical', () => {
  const seeded = chatHostReducer(
    makeBaseState(),
    {
      kind: 'setDisplayedCurrentTab',
      conversationId: 'c1',
      snapshot: { url: 'https://a', title: 'A' },
    },
    deps,
  )
  const same = chatHostReducer(
    seeded,
    {
      kind: 'setDisplayedCurrentTab',
      conversationId: 'c1',
      snapshot: { url: 'https://a', title: 'A' },
    },
    deps,
  )
  assert.equal(same, seeded)
})

test('setDisplayedCurrentTab deletes when snapshot is null', () => {
  const seeded = chatHostReducer(
    makeBaseState(),
    {
      kind: 'setDisplayedCurrentTab',
      conversationId: 'c1',
      snapshot: { url: 'https://a', title: 'A' },
    },
    deps,
  )
  const cleared = chatHostReducer(
    seeded,
    { kind: 'setDisplayedCurrentTab', conversationId: 'c1', snapshot: null },
    deps,
  )
  assert.deepEqual(cleared.displayedCurrentTabByConversationId, {})

  const stillCleared = chatHostReducer(
    cleared,
    { kind: 'setDisplayedCurrentTab', conversationId: 'c1', snapshot: null },
    deps,
  )
  assert.equal(stillCleared, cleared, 'clearing absent conversation returns same reference')
})

test('setRuntimeSelection preserves an unavailable provider for recovery', () => {
  const next = chatHostReducer(
    makeBaseState(),
    {
      kind: 'setRuntimeSelection',
      conversationId: 'c1',
      patch: { provider: 'no-such-provider' as never, model: 'whatever' },
    },
    deps,
  )
  assert.equal(next.runtimeByConversationId.c1.provider, 'no-such-provider')
  assert.equal(
    next.runtimeByConversationId.c1.model,
    'whatever',
    'caller-provided model wins over the default',
  )
  assert.equal(next.runtimeByConversationId.c1.revision, 1)
  assert.equal(next.runtimeSelectionRevision, 1)
})

test('setRuntimeSelection leaves model unset when no model is supplied', () => {
  const next = chatHostReducer(
    makeBaseState(),
    {
      kind: 'setRuntimeSelection',
      conversationId: 'c1',
      patch: { provider: 'pi' },
    },
    deps,
  )
  assert.equal(next.runtimeByConversationId.c1.provider, 'pi')
  assert.equal(next.runtimeByConversationId.c1.model, undefined)
  assert.equal(next.runtimeByConversationId.c1.intelligenceLevel, 'xhigh')
  assert.equal(next.runtimeByConversationId.c1.speed, 'standard')
  assert.equal(next.runtimeByConversationId.c1.chatMode, 'agent')
  assert.equal(next.runtimeByConversationId.c1.revision, 1)
})

test('setRuntimeSelection keeps unpicked conversations partial so declared defaults still apply', () => {
  // A permission tweak on a conversation with no harness/model pick must not
  // materialize the fallback provider or the hardcoded effort/speed — reads
  // treat a stored provider as an explicit pick and would stop tracking the
  // declared settings defaults.
  const permissionOnly = chatHostReducer(
    makeBaseState(),
    {
      kind: 'setRuntimeSelection',
      conversationId: 'c1',
      patch: { permissionMode: 'ask' },
    },
    deps,
  )
  const stored = permissionOnly.runtimeByConversationId.c1
  assert.equal(stored.provider, undefined)
  assert.equal(stored.model, undefined)
  assert.equal(stored.intelligenceLevel, undefined)
  assert.equal(stored.speed, undefined)
  assert.equal(stored.permissionMode, 'ask')
  assert.equal(stored.revision, 1)
  assert.equal(permissionOnly.runtimeSelectionRevision, 1)

  // Stacked partial tweaks stay partial.
  const effortToo = chatHostReducer(
    permissionOnly,
    { kind: 'setRuntimeSelection', conversationId: 'c1', patch: { intelligenceLevel: 'high' } },
    deps,
  )
  assert.equal(effortToo.runtimeByConversationId.c1.provider, undefined)
  assert.equal(effortToo.runtimeByConversationId.c1.intelligenceLevel, 'high')
  assert.equal(effortToo.runtimeByConversationId.c1.permissionMode, 'ask')
  assert.equal(effortToo.runtimeByConversationId.c1.revision, 2)

  // An explicit pick flips the conversation to the normalized full path and
  // keeps the earlier tweaks.
  const picked = chatHostReducer(
    effortToo,
    {
      kind: 'setRuntimeSelection',
      conversationId: 'c1',
      patch: { provider: 'pi', model: 'openai-codex/gpt-5.5' },
    },
    deps,
  )
  assert.equal(picked.runtimeByConversationId.c1.provider, 'pi')
  assert.equal(picked.runtimeByConversationId.c1.model, 'openai-codex/gpt-5.5')
  assert.equal(picked.runtimeByConversationId.c1.permissionMode, 'ask')
  assert.equal(picked.runtimeByConversationId.c1.intelligenceLevel, 'high')
  assert.equal(picked.runtimeByConversationId.c1.revision, 3)
})

test('setRuntimeSelection preserves existing model when patch has no model', () => {
  const seeded = chatHostReducer(
    makeBaseState(),
    {
      kind: 'setRuntimeSelection',
      conversationId: 'c1',
      patch: { provider: 'pi', model: 'openai-codex/gpt-5.5' },
    },
    deps,
  )
  const updated = chatHostReducer(
    seeded,
    {
      kind: 'setRuntimeSelection',
      conversationId: 'c1',
      patch: { agentExecutionMode: 'project' },
    },
    deps,
  )
  assert.equal(updated.runtimeByConversationId.c1.model, 'openai-codex/gpt-5.5')
  assert.equal(updated.runtimeByConversationId.c1.provider, 'pi')
  assert.equal(updated.runtimeByConversationId.c1.intelligenceLevel, 'xhigh')
  assert.equal(updated.runtimeByConversationId.c1.speed, 'standard')
})

test('setRuntimeSelection defaults the model and credential source when switching to Cursor', () => {
  const cursorDeps: ChatHostReducerDeps = {
    ...deps,
    normalizeRuntimeProvider: (provider) => (
      provider === 'cursor' || provider === 'codex-bridge' || provider === 'pi'
        ? provider
        : 'codex-bridge'
    ),
    defaultModelForProvider: (provider) => (
      provider === 'cursor' ? 'cursor/composer-2.5' : 'codex-bridge/gpt-5.5'
    ),
    credentialSourceForRuntimeModel: (provider, model) => (
      provider === 'cursor' && model === 'cursor/composer-2.5'
        ? 'cursor-api-key'
        : provider === 'codex-bridge'
          ? 'codex-config'
          : undefined
    ),
  }
  const seeded = chatHostReducer(
    makeBaseState(),
    {
      kind: 'setRuntimeSelection',
      conversationId: 'c1',
      patch: { provider: 'codex-bridge', model: 'codex-bridge/gpt-5.5' },
    },
    cursorDeps,
  )
  const updated = chatHostReducer(
    seeded,
    {
      kind: 'setRuntimeSelection',
      conversationId: 'c1',
      patch: { provider: 'cursor' },
    },
    cursorDeps,
  )
  assert.equal(updated.runtimeByConversationId.c1.provider, 'cursor')
  assert.equal(updated.runtimeByConversationId.c1.model, 'cursor/composer-2.5')
  assert.equal(updated.runtimeByConversationId.c1.credentialSource, 'cursor-api-key')
})

test('setup changes apply to new chats while a scoped chat keeps its credential source', () => {
  let activeSource = 'codex-chatgpt'
  const sourceDeps: ChatHostReducerDeps = {
    ...deps,
    normalizeRuntimeProvider: () => 'codex-bridge',
    defaultModelForProvider: () => 'codex-bridge/gpt-5.5',
    credentialSourceForRuntimeModel: () => activeSource,
  }
  const seeded = chatHostReducer(makeBaseState(), {
    kind: 'setRuntimeSelection',
    conversationId: 'existing',
    patch: { provider: 'codex-bridge' },
  }, sourceDeps)
  const scoped = chatHostReducer(seeded, {
    kind: 'beginConversationTurn',
    scopeId: 'scope',
    conversationId: 'existing',
    selection: seeded.runtimeByConversationId.existing as never,
    timestamp: 1,
  }, sourceDeps)

  activeSource = 'codex-config'
  const withNewChat = chatHostReducer(scoped, {
    kind: 'setRuntimeSelection',
    conversationId: 'new',
    patch: { provider: 'codex-bridge' },
  }, sourceDeps)
  const existingUpdated = chatHostReducer(withNewChat, {
    kind: 'setRuntimeSelection',
    conversationId: 'existing',
    patch: { speed: 'fast' },
  }, sourceDeps)

  assert.equal(existingUpdated.runtimeByConversationId.existing.credentialSource, 'codex-chatgpt')
  assert.equal(existingUpdated.runtimeByConversationId.new.credentialSource, 'codex-config')
})

test('changing harnesses clears the previous credential source', () => {
  const state = makeBaseState()
  state.runtimeByConversationId.c1 = { provider: 'codex-bridge', model: 'codex-bridge/gpt-5.5', credentialSource: 'codex-config' }
  const next = chatHostReducer(state, {
    kind: 'setRuntimeSelection', conversationId: 'c1', patch: { provider: 'claude-code' },
  }, deps)
  assert.equal(next.runtimeByConversationId.c1.provider, 'claude-code')
  assert.equal(next.runtimeByConversationId.c1.credentialSource, undefined)
})

test('setRuntimeSelection persists intelligence and speed settings', () => {
  const next = chatHostReducer(
    makeBaseState(),
    {
      kind: 'setRuntimeSelection',
      conversationId: 'c1',
      patch: {
        provider: 'pi',
        model: 'openai-codex/gpt-5.5',
        intelligenceLevel: 'low',
        speed: 'fast',
      },
    },
    deps,
  )
  assert.equal(next.runtimeByConversationId.c1.intelligenceLevel, 'low')
  assert.equal(next.runtimeByConversationId.c1.speed, 'fast')
})

test('setRuntimeSelection persists permission mode settings', () => {
  const next = chatHostReducer(
    makeBaseState(),
    {
      kind: 'setRuntimeSelection',
      conversationId: 'c1',
      patch: {
        provider: 'pi',
        model: 'openai-codex/gpt-5.5',
        permissionMode: 'ask',
      },
    },
    deps,
  )
  assert.equal(next.runtimeByConversationId.c1.permissionMode, 'ask')
})

test('setRuntimeSelection stores a chat-mode tweak partially until a harness is picked', () => {
  // No conjured provider: chat-mode validity is normalized on read against
  // the resolved (declared-default) provider, not pinned to the fallback
  // provider at write time.
  const next = chatHostReducer(
    makeBaseState(),
    {
      kind: 'setRuntimeSelection',
      conversationId: 'c1',
      patch: { chatMode: 'plan' },
    },
    deps,
  )

  assert.equal(next.runtimeByConversationId.c1.provider, undefined)
  assert.equal(next.runtimeByConversationId.c1.model, undefined)
  assert.equal(next.runtimeByConversationId.c1.chatMode, 'plan')

  // Once a provider is picked, the full normalize path applies: plan mode
  // survives for Codex, which supports it.
  const picked = chatHostReducer(
    next,
    { kind: 'setRuntimeSelection', conversationId: 'c1', patch: { provider: 'codex-bridge' } },
    deps,
  )
  assert.equal(picked.runtimeByConversationId.c1.provider, 'codex-bridge')
  assert.equal(picked.runtimeByConversationId.c1.chatMode, 'plan')
})

test('reducer keeps unrelated state slices untouched', () => {
  const initial = makeBaseState()
  initial.runtimeByConversationId = { other: { provider: 'pi', model: 'openai-codex/gpt-5.5' } }
  const next = chatHostReducer(
    initial,
    { kind: 'dismissCurrentTab', conversationId: 'c1' },
    deps,
  )
  assert.equal(next.runtimeByConversationId, initial.runtimeByConversationId)
  assert.equal(next.activeBrowserTabId, initial.activeBrowserTabId)
})
