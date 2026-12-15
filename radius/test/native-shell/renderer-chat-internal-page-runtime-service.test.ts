import assert from 'node:assert/strict'
import test from 'node:test'

import type { BrowserShellChatHostState } from '../../src/renderer/features/chat/host/browser-shell-chat-host-state.ts'
import type { NativeBrowserShellTabsSourceSnapshot } from '../../src/renderer/features/native-shell/native-browser-shell-tabs-source.ts'
import type { RendererProfilesSnapshot } from '../../src/renderer/features/profiles/state/renderer-profiles-store.ts'
import type { AppearanceSnapshot } from '../../src/shared/appearance/contracts.ts'
import {
  RendererChatInternalPageRuntimeService,
  type RendererChatInternalPageRuntimeDependencies,
} from '../../src/renderer/features/tabs/runtime/renderer-chat-internal-page-runtime-service.ts'
import type { RendererChatInternalPageBridgeInput } from '../../src/renderer/features/tabs/runtime/renderer-chat-internal-page-bridge-service.ts'

function mutableSource<T>(initial: T) {
  let snapshot = initial
  let listener: (() => void) | null = null
  let releases = 0
  return {
    getSnapshot: () => snapshot,
    captureListener: () => listener,
    publish: (next: T) => {
      snapshot = next
      listener?.()
    },
    releases: () => releases,
    subscribe: (nextListener: () => void) => {
      listener = nextListener
      return () => {
        releases += 1
        if (listener === nextListener) listener = null
      }
    },
  }
}

function lifetimeHarness() {
  const tabs = mutableSource({ activeTabId: null, tabs: [], getWebContentsById: () => null } as unknown as NativeBrowserShellTabsSourceSnapshot)
  const appearance = mutableSource({ preference: 'system', resolvedTheme: 'light', revision: 1 } as AppearanceSnapshot)
  const chatState = mutableSource({ browserTabs: [], runtimeSelectionRevision: 0 } as unknown as BrowserShellChatHostState)
  const profiles = mutableSource({ currentProfile: null } as RendererProfilesSnapshot)
  let reads = 0
  const getSnapshot = tabs.getSnapshot
  tabs.getSnapshot = () => { reads++; return getSnapshot() }
  const updates: object[] = [], released: object[] = []
  const dependencies = { appearance, available: () => true, chatState, profiles, staticDeps: {},
    bridge: { update: (owner: object) => { updates.push(owner) }, release: (owner: object) => { released.push(owner) } },
  } as RendererChatInternalPageRuntimeDependencies
  const service = new RendererChatInternalPageRuntimeService(dependencies)
  const binding = { source: tabs, focusContentViewGuestForTab: () => true,
    setDefaultChatEffort: async () => {}, setDefaultChatPermissions: async () => {} }
  return { service, binding, dependencies, tabs, appearance, chatState, profiles, updates, released, reads: () => reads }
}

test('retired chat notifications do not scan or refresh a replacement with the same owner', () => {
  const h = lifetimeHarness(), owner = {}
  h.service.bind(owner, h.binding)
  const retired = h.chatState.captureListener()!
  h.service.release(owner)
  h.service.bind(owner, h.binding)
  const reads = h.reads(), updates = h.updates.length
  for (let index = 0; index < 1000; index++) retired()
  assert.equal(h.reads(), reads)
  assert.equal(h.updates.length, updates)
  h.service.release(owner)
})

test('release during chat subscription cleans the late handle and never subscribes later stores', () => {
  const h = lifetimeHarness(), owner = {}, subscribe = h.tabs.subscribe
  h.tabs.subscribe = listener => {
    const cleanup = subscribe(listener)
    h.service.release(owner)
    return cleanup
  }
  h.service.bind(owner, h.binding)
  assert.equal(h.tabs.releases(), 1)
  assert.equal(h.appearance.captureListener(), null)
  assert.equal(h.chatState.captureListener(), null)
  assert.equal(h.profiles.captureListener(), null)
  assert.equal(h.updates.length, 0)
})

test('failed chat subscription unwinds acquired handles and permits retry', () => {
  const h = lifetimeHarness(), owner = {}, subscribe = h.chatState.subscribe
  h.chatState.subscribe = () => { throw new Error('subscription failed') }
  assert.throws(() => h.service.bind(owner, h.binding), /subscription failed/)
  assert.equal(h.tabs.releases(), 1)
  assert.equal(h.appearance.releases(), 1)
  assert.equal(h.service.release(owner), false)
  h.chatState.subscribe = subscribe
  h.service.bind(owner, h.binding)
  assert.equal(h.updates.length, 1)
  h.service.release(owner)
})

test('chat shutdown releases every subscription and bridge despite a cleanup exception', () => {
  const h = lifetimeHarness(), owner = {}, subscribe = h.tabs.subscribe
  h.tabs.subscribe = listener => {
    const release = subscribe(listener)
    return () => { release(); throw new Error('cleanup failed') }
  }
  h.service.bind(owner, h.binding)
  assert.throws(() => h.service.release(owner), /cleanup failed/)
  assert.deepEqual([h.tabs.releases(), h.appearance.releases(), h.chatState.releases(), h.profiles.releases()], [1, 1, 1, 1])
  assert.deepEqual(h.released, [owner])
  assert.equal(h.service.release(owner), false)
})

test('a replacement installed during cleanup wins over an older bind request', () => {
  const h = lifetimeHarness(), old = {}, superseded = {}, replacement = {}
  const subscribe = h.tabs.subscribe
  let replace = true
  h.tabs.subscribe = listener => {
    const release = subscribe(listener)
    return () => {
      release()
      if (replace) { replace = false; h.service.bind(replacement, h.binding) }
    }
  }
  h.service.bind(old, h.binding)
  h.service.bind(superseded, h.binding)
  assert.equal(h.updates.at(-1), replacement)
  assert.equal(h.service.release(superseded), false)
  assert.equal(h.service.release(replacement), true)
})

test('replacement during a snapshot read cannot publish old chat state', () => {
  const h = lifetimeHarness(), old = {}, replacement = {}, read = h.tabs.getSnapshot
  let replace = true
  h.tabs.getSnapshot = () => {
    if (replace) { replace = false; h.service.bind(replacement, h.binding) }
    return read()
  }
  h.service.bind(old, h.binding)
  assert.deepEqual(h.updates, [replacement])
  h.service.release(replacement)
})

test('unrelated chat changes do not rescan 500 tabs or reconcile unchanged page bridges', () => {
  const h = lifetimeHarness(), owner = {}
  let visits = 0
  h.tabs.publish({ ...h.tabs.getSnapshot(), tabs: Array.from({ length: 500 }, (_, tabId) => ({
    tabId, get active() { visits++; return false },
  })) } as NativeBrowserShellTabsSourceSnapshot)
  h.service.bind(owner, h.binding)
  const reads = h.reads(), updates = h.updates.length
  visits = 0
  for (let index = 0; index < 1000; index++) {
    h.chatState.publish({ ...h.chatState.getSnapshot(), dismissedCurrentTabByConversationId: { chat: String(index) } })
  }
  assert.equal(h.reads(), reads)
  assert.equal(visits, 0)
  assert.equal(h.updates.length, updates)
  h.chatState.publish({ ...h.chatState.getSnapshot(), pendingSeedByBrowserTabId: { 7: 'keep this draft' } })
  assert.equal(h.updates.length, updates + 1, 'surface-local pending state must still reach the bridge')
  h.chatState.publish({ ...h.chatState.getSnapshot(), runtimeSelectionRevision: 1 })
  assert.equal(h.updates.length, updates + 2, 'model changes must still refresh')
  h.service.release(owner)
})

test('every page dependency still propagates while unrelated chat bookkeeping is deduplicated', () => {
  const h = lifetimeHarness(), owner = {}
  h.service.bind(owner, h.binding)
  const changes: Array<Partial<BrowserShellChatHostState>> = [
    { activeBrowserViewContext: { id: 'view', slotId: 'slot', focusedBrowserTabId: 7, visibleBrowserTabIds: [7] } },
    { browserTabs: [] }, { conversationFaviconStatusById: {} },
    { pendingSeedByBrowserTabId: {} }, { pendingSeedHtmlContentByBrowserTabId: {} },
    { pendingSeedImageAttachmentsByBrowserTabId: {} }, { pendingSeedMentionContextsByBrowserTabId: {} },
    { runtimeSelectionRevision: 1 },
  ]
  for (const change of changes) {
    const count = h.updates.length
    h.chatState.publish({ ...h.chatState.getSnapshot(), ...change })
    assert.equal(h.updates.length, count + 1, Object.keys(change).join(','))
  }
  const count = h.updates.length
  h.tabs.publish(h.tabs.getSnapshot())
  h.appearance.publish(h.appearance.getSnapshot())
  h.profiles.publish(h.profiles.getSnapshot())
  assert.equal(h.updates.length, count + 3, 'native/profile/appearance owners keep their own refresh semantics')
  h.service.release(owner)
})

test('a failed page bridge update does not acknowledge its projection', () => {
  const h = lifetimeHarness(), owner = {}, update = h.dependencies.bridge.update
  h.service.bind(owner, h.binding)
  h.dependencies.bridge.update = () => { throw new Error('bridge failed') }
  const next = { ...h.chatState.getSnapshot(), runtimeSelectionRevision: 1 }
  assert.throws(() => h.chatState.publish(next), /bridge failed/)
  h.dependencies.bridge.update = update
  h.chatState.publish(next)
  assert.equal(h.updates.length, 2)
  h.service.release(owner)
})

test('a newer chat projection published during a native read supersedes the old refresh', () => {
  const h = lifetimeHarness(), owner = {}, read = h.tabs.getSnapshot
  let publish = true
  h.tabs.getSnapshot = () => {
    if (publish) { publish = false; h.chatState.publish({ ...h.chatState.getSnapshot(), runtimeSelectionRevision: 2 }) }
    return read()
  }
  h.service.bind(owner, h.binding)
  assert.equal(h.updates.length, 1)
  const count = h.updates.length
  h.chatState.publish({ ...h.chatState.getSnapshot() })
  assert.equal(h.updates.length, count)
  h.service.release(owner)
})

test('chat internal-page runtime projects service stores without a React lifecycle', () => {
  const webContents = { id: 7, url: 'radius://chat/?id=chat-7', isDestroyed: false }
  const tab = {
    tabId: 7,
    url: webContents.url,
    title: 'Chat seven',
    active: true,
  }
  const tabSource = mutableSource({
    activeTabId: 7,
    tabs: [tab],
    getWebContentsById: (tabId: number | null | undefined) => (
      tabId === 7 ? webContents : null
    ),
  } as unknown as NativeBrowserShellTabsSourceSnapshot)
  const appearance = mutableSource<AppearanceSnapshot>({
    preference: 'system',
    resolvedTheme: 'light',
    revision: 1,
  })
  const profiles = mutableSource({
    ready: true,
    currentProfile: {
      id: 'profile-1',
      name: 'Profile',
      avatar: '',
      partition: 'persist:profile-1',
      createdAtMs: 1,
      allowChromeHistory: true,
      allowChromeSettings: true,
      allowChromeWebUI: true,
    },
    profiles: [],
  } as RendererProfilesSnapshot)
  const chatState = mutableSource({
    activeBrowserViewContext: {
      id: 'tab-slot:slot-7',
      slotId: 'slot-7',
      focusedBrowserTabId: 7,
      visibleBrowserTabIds: [7],
    },
    browserTabs: [{ tabId: 7, title: 'Chat seven', url: webContents.url, active: true }],
    conversationFaviconStatusById: {},
    pendingSeedByBrowserTabId: {},
    pendingSeedHtmlContentByBrowserTabId: {},
    pendingSeedImageAttachmentsByBrowserTabId: {},
    pendingSeedMentionContextsByBrowserTabId: {},
    runtimeSelectionRevision: 3,
  } as unknown as BrowserShellChatHostState)
  const updates: RendererChatInternalPageBridgeInput[] = []
  const releasedOwners: object[] = []
  let capturedRefresh: (() => void) | null = null
  const dependencies = {
    appearance,
    available: () => true,
    bridge: {
      update: (_owner: object, input: RendererChatInternalPageBridgeInput) => {
        updates.push(input)
      },
      release: (owner: object) => {
        releasedOwners.push(owner)
        // Cleanup may synchronously publish chat state; it must not reinstall
        // a bridge belonging to the lifetime that is being stopped.
        chatState.publish({ ...chatState.getSnapshot(), runtimeSelectionRevision: 99 })
        // Simulate a listener already captured by an in-flight notification.
        capturedRefresh?.()
      },
    },
    chatState,
    profiles,
    staticDeps: {},
  } as unknown as RendererChatInternalPageRuntimeDependencies
  const service = new RendererChatInternalPageRuntimeService(dependencies)
  const owner = {}
  const focusRequests: number[] = []

  service.bind(owner, {
    source: tabSource,
    focusContentViewGuestForTab: (tabId) => {
      focusRequests.push(tabId)
      return true
    },
    setDefaultChatEffort: async () => ({}),
    setDefaultChatPermissions: async () => ({}),
  })

  assert.equal(updates.length, 1)
  assert.equal(updates[0]?.activeTab, tab)
  assert.equal(updates[0]?.activeWebContents, webContents)
  assert.equal(updates[0]?.runtimeSelectionRevision, 3)
  assert.equal(updates[0]?.deps.currentProfileId, 'profile-1')
  assert.equal(updates[0]?.deps.appearanceSnapshot.resolvedTheme, 'light')
  assert.equal(updates[0]?.deps.focusContentViewGuestForTab(7), true)
  assert.deepEqual(focusRequests, [7])

  profiles.publish({
    ...profiles.getSnapshot(),
    currentProfile: {
      ...profiles.getSnapshot().currentProfile!,
      offTheRecord: true,
    },
  })
  assert.equal(updates.at(-1)?.deps.profilePayload.offTheRecord, true)
  assert.equal(updates.at(-1)?.deps.appearanceSnapshot.resolvedTheme, 'dark')

  chatState.publish({
    ...chatState.getSnapshot(),
    runtimeSelectionRevision: 4,
  })
  assert.equal(updates.at(-1)?.runtimeSelectionRevision, 4)

  assert.equal(service.release({}), false)
  capturedRefresh = chatState.captureListener()
  const updateCountBeforeRelease = updates.length
  assert.equal(service.release(owner), true)
  assert.equal(updates.length, updateCountBeforeRelease)
  assert.deepEqual(releasedOwners, [owner])
  assert.equal(tabSource.releases(), 1)
  assert.equal(appearance.releases(), 1)
  assert.equal(chatState.releases(), 1)
  assert.equal(profiles.releases(), 1)
})
