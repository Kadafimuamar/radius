import assert from 'node:assert/strict'
import test from 'node:test'

import type { BrowserTab } from '../../src/renderer/features/tabs/runtime/browser-tab-model.ts'
import type {
  ChatCommandBridgeDeps,
  ChatCommandBridgeSurfaceBinding,
} from '../../src/renderer/features/tabs/hooks/chat-command-bridge.ts'
import {
  RendererChatInternalPageBridgeService,
  type RendererChatInternalPageBridgeInput,
  type RendererChatInternalPageBridgeRuntime,
} from '../../src/renderer/features/tabs/runtime/renderer-chat-internal-page-bridge-service.ts'
import type { WebContentsHandle } from '../../src/renderer/features/tabs/runtime/tab-manager.ts'
import {
  commitAppearanceToRegisteredInternalPages,
  postLatestAppearanceToInternalPage,
  registerInternalPageAppearanceSurface,
} from '../../src/renderer/shared/appearance/internal-page-appearance-registry.ts'

interface InstalledProbe {
  cleaned: boolean
  getDeps: () => ChatCommandBridgeDeps
  getSurfaceBinding: () => ChatCommandBridgeSurfaceBinding | null
  getTab: () => BrowserTab | null
  webContentsId: number
}

function fakeWebContents(id: number, url: string): WebContentsHandle {
  return { id, url, isDestroyed: false } as unknown as WebContentsHandle
}

function fakeTab(tabId: number, url: string, title = `Tab ${tabId}`): BrowserTab {
  return { tabId, url, title } as BrowserTab
}

function createHarness(onCleanup: (probe: InstalledProbe) => void = () => {}) {
  const installed: InstalledProbe[] = []
  const refreshed: number[] = []
  const debugged: Array<{ webContentsIds: number[]; runtimeSelectionRevision: number }> = []
  const appearanceRegistrations: Array<{ cleaned: boolean; webContentsId: number | null }> = []
  const appearancePosts: number[] = []
  let readyListener: ((event: { browserTabId: number }) => void) | null = null
  let readyReleases = 0
  const runtime: RendererChatInternalPageBridgeRuntime = {
    debugRefresh: (payload) => debugged.push(payload),
    install: (webContents, getTab, getDeps, options) => {
      const probe: InstalledProbe = {
        cleaned: false,
        getDeps,
        getSurfaceBinding: () => options.getSurfaceBinding?.() ?? null,
        getTab,
        webContentsId: webContents.id,
      }
      installed.push(probe)
      return () => {
        onCleanup(probe)
        probe.cleaned = true
      }
    },
    refresh: (webContentsId) => {
      if (webContentsId !== null && webContentsId !== undefined) refreshed.push(webContentsId)
    },
    postLatestAppearance: (webContents) => {
      if (webContents) appearancePosts.push(webContents.id)
    },
    registerAppearanceSurface: (webContents) => {
      const registration = {
        cleaned: false,
        webContentsId: webContents?.id ?? null,
      }
      appearanceRegistrations.push(registration)
      return () => { registration.cleaned = true }
    },
    subscribeReady: (listener) => {
      readyListener = listener
      return () => { readyReleases += 1 }
    },
  }
  return {
    appearancePosts,
    appearanceRegistrations,
    debugged,
    installed,
    readyListener: () => readyListener,
    readyReleases: () => readyReleases,
    refreshed,
    runtime,
    service: new RendererChatInternalPageBridgeService(runtime),
  }
}

function bridgeInput(options: {
  runtimeSelectionRevision?: number
  conversationId?: string
  tabs?: readonly BrowserTab[]
  browserTabs?: ChatCommandBridgeDeps['browserTabs']
} = {}): RendererChatInternalPageBridgeInput {
  const active = fakeWebContents(1, 'https://example.com')
  const chat = fakeWebContents(2, 'radius://chat/?id=conversation-tab')
  const ordinary = fakeWebContents(3, 'https://radius.test')
  const tabs = options.tabs ?? [
    fakeTab(1, active.url, 'Active'),
    fakeTab(2, chat.url, 'Chat'),
    fakeTab(3, ordinary.url, 'Ordinary'),
  ]
  const byId = new Map<number, WebContentsHandle>([
    [1, active],
    [2, chat],
    [3, ordinary],
  ])
  return {
    activeTab: tabs.find((tab) => tab.tabId === 1) ?? null,
    activeWebContents: active,
    tabs,
    getWebContentsById: (tabId) => tabId == null ? null : byId.get(tabId) ?? null,
    deps: { marker: options.conversationId ?? 'first', browserTabs: options.browserTabs ?? [] } as unknown as ChatCommandBridgeDeps,
    runtimeSelectionRevision: options.runtimeSelectionRevision ?? 1,
  }
}

test('chat bridge service owns active and background chat lifetimes', () => {
  const harness = createHarness()
  const owner = {}
  const input = bridgeInput()
  harness.service.update(owner, input)

  assert.deepEqual(harness.installed.map((probe) => probe.webContentsId), [1, 2])
  assert.deepEqual(harness.refreshed, [1, 2])
  assert.equal(harness.installed[1]?.getTab()?.tabId, 2)
  assert.deepEqual(harness.appearanceRegistrations.map((entry) => entry.webContentsId), [1, 2])
  harness.readyListener()?.({ browserTabId: 2 })
  harness.readyListener()?.({ browserTabId: 1 })
  assert.deepEqual(harness.appearancePosts, [2, 1])

  const updatedTabs = input.tabs.map((tab) => (
    tab.tabId === 2 ? { ...tab, title: 'Updated Chat' } : tab
  ))
  const updated = bridgeInput({ tabs: updatedTabs, conversationId: 'conversation-next' })
  harness.refreshed.length = 0
  harness.service.update(owner, updated)

  assert.equal(harness.installed.length, 2)
  assert.equal(harness.installed[1]?.getTab()?.title, 'Updated Chat')
  assert.deepEqual(harness.refreshed, [])
})

test('chat bridge service re-sends snapshots when the open-tab list title, url or favicon changes', () => {
  const harness = createHarness()
  const owner = {}
  const hostTab = { tabId: 3, title: 'Docs', url: 'https://radius.test', active: false }
  harness.service.update(owner, bridgeInput({ browserTabs: [hostTab] }))
  harness.refreshed.length = 0

  harness.service.update(owner, bridgeInput({ browserTabs: [{ ...hostTab }] }))
  assert.deepEqual(harness.refreshed, [], 'an identical tab list does not re-send')

  for (const change of [{ title: 'Docs — Radius' }, { url: 'https://radius.test/a' }, { favicon: 'data:image/png;base64,AA==' }]) {
    harness.refreshed.length = 0
    Object.assign(hostTab, change)
    harness.service.update(owner, bridgeInput({ browserTabs: [{ ...hostTab }] }))
    assert.deepEqual(harness.refreshed, [1, 2], JSON.stringify(change))
  }
})

for (const childUrl of [
  'radius://chat/?id=parent&subagent=claude:native:child',
  'radius://terminal/?scopeId=split&conversationId=parent&terminalInstanceId=child',
]) test(`theme changes and ready events reach an unfocused ${childUrl} without a reload`, () => {
  const harness = createHarness()
  const owner = {}
  const messages: Array<{ id: number; theme: string }> = []
  const surfaces = [11, 12].map(id => Object.assign(
    fakeWebContents(id, id === 12 ? childUrl : 'radius://chat/?id=parent'),
    {
      internalPages: { postMessage: (_channel: string, payload: unknown) => {
        messages.push({ id, theme: (payload as { resolvedTheme: string }).resolvedTheme })
      } },
    },
  ))
  harness.runtime.registerAppearanceSurface = registerInternalPageAppearanceSurface
  harness.runtime.postLatestAppearance = postLatestAppearanceToInternalPage
  const tabs = surfaces.map(surface => fakeTab(surface.id, surface.url))
  const input = { ...bridgeInput(), activeTab: tabs[0], activeWebContents: surfaces[0], tabs,
    getWebContentsById: (id: number | null | undefined) => surfaces.find(surface => surface.id === id) ?? null }
  try {
    commitAppearanceToRegisteredInternalPages({ preference: 'dark', resolvedTheme: 'dark', revision: 1 })
    harness.service.update(owner, input)
    assert.deepEqual(messages, [{ id: 11, theme: 'dark' }, { id: 12, theme: 'dark' }],
      'a new split receives the current appearance before either tab changes focus')
    messages.length = 0
    commitAppearanceToRegisteredInternalPages({ preference: 'dark', resolvedTheme: 'dark', revision: 1 })
    assert.deepEqual(messages, [{ id: 11, theme: 'dark' }, { id: 12, theme: 'dark' }])
    messages.length = 0
    harness.readyListener()?.({ browserTabId: 12 })
    assert.deepEqual(messages, [{ id: 12, theme: 'dark' }], 'reloaded child receives current appearance while its parent remains focused')
    harness.service.update(owner, { ...input, tabs: [tabs[0]] })
    messages.length = 0
    commitAppearanceToRegisteredInternalPages({ preference: 'light', resolvedTheme: 'light', revision: 2 })
    harness.readyListener()?.({ browserTabId: 12 })
    assert.deepEqual(messages, [{ id: 11, theme: 'light' }], 'removed child no longer receives appearance messages')
  } finally { harness.service.release(owner) }
  messages.length = 0
  commitAppearanceToRegisteredInternalPages({ preference: 'dark', resolvedTheme: 'dark', revision: 3 })
  assert.deepEqual(messages, [], 'window teardown releases every appearance registration')
})

test('chat bridge service refreshes revisions and fences stale owner cleanup', () => {
  const harness = createHarness()
  const firstOwner = {}
  const secondOwner = {}
  harness.service.update(firstOwner, bridgeInput())
  harness.refreshed.length = 0

  harness.service.update(firstOwner, bridgeInput({ runtimeSelectionRevision: 2 }))
  assert.deepEqual(harness.refreshed, [1, 2])

  harness.service.update(secondOwner, bridgeInput({ runtimeSelectionRevision: 2 }))
  assert.equal(harness.installed.slice(0, 2).every((probe) => probe.cleaned), true)
  assert.equal(harness.installed.length, 4)

  harness.service.release(firstOwner)
  assert.equal(harness.installed.slice(2).some((probe) => probe.cleaned), false)
  harness.service.release(secondOwner)
  assert.equal(harness.installed.slice(2).every((probe) => probe.cleaned), true)
  assert.equal(harness.appearanceRegistrations.every((entry) => entry.cleaned), true)
  assert.equal(harness.readyReleases(), 2)
})

test('releasing chat bridges keeps their last dependencies alive through cleanup and allows rebinding', () => {
  const cleaned: number[] = []
  const previews: string[] = []
  const harness = createHarness((probe) => {
    // The real installChatCommandBridge cleanup reads getDeps to clear previews.
    probe.getDeps().setPopoverPreviewTabId(null)
    assert.equal(probe.getTab()?.tabId, probe.webContentsId)
    cleaned.push(probe.webContentsId)
  })
  const first = bridgeInput()
  first.deps = { setPopoverPreviewTabId: () => previews.push('first'), browserTabs: [] } as unknown as ChatCommandBridgeDeps
  const owner = {}
  harness.service.update(owner, first)
  assert.doesNotThrow(() => harness.service.release(owner))
  harness.service.release(owner)
  assert.deepEqual(cleaned, [1, 2], 'cleanup must run exactly once')
  assert.equal(harness.readyReleases(), 1)
  assert.equal(harness.appearanceRegistrations.every((entry) => entry.cleaned), true)

  const next = bridgeInput()
  next.deps = { setPopoverPreviewTabId: () => previews.push('next'), browserTabs: [] } as unknown as ChatCommandBridgeDeps
  const nextOwner = {}
  harness.service.update(nextOwner, next)
  assert.deepEqual(harness.installed.slice(2).map((probe) => probe.webContentsId), [1, 2])
  assert.equal(harness.installed[0]?.getDeps(), first.deps, 'retired callbacks cannot borrow the new owner')
  harness.service.release(nextOwner)
  assert.deepEqual(previews, ['first', 'first', 'next', 'next'])
})

test('chat bridge cleanup reads the latest dependencies from its own lifetime', () => {
  const inputs: ChatCommandBridgeDeps[] = []
  const harness = createHarness((probe) => inputs.push(probe.getDeps()))
  const owner = {}
  harness.service.update(owner, bridgeInput())
  const updated = bridgeInput({ conversationId: 'updated' })
  harness.service.update(owner, updated)
  harness.service.update({}, bridgeInput({ conversationId: 'replacement' }))
  assert.deepEqual(inputs, [updated.deps, updated.deps])
  assert.equal(harness.installed[0]?.getDeps(), updated.deps)
})

test('synchronous ready notifications cannot reinstall a bridge still being installed', () => {
  const harness = createHarness()
  const owner = {}
  const input = bridgeInput({ tabs: [fakeTab(1, 'radius://chat/?id=restored')] })
  const install = harness.runtime.install
  let attempts = 0
  harness.runtime.install = (...args) => {
    const cleanup = install(...args)
    // observeState immediately delivers ready; selecting that conversation
    // synchronously publishes chat state back to this service.
    if (++attempts < 8) harness.service.update(owner, { ...input })
    return cleanup
  }
  harness.service.update(owner, input)
  assert.equal(attempts, 1)
  assert.deepEqual(harness.refreshed, [1])
  harness.service.release(owner)
  assert.equal(harness.installed.every((entry) => entry.cleaned), true)
})

test('release during installation cleans up the returned bridge without resurrecting it', () => {
  const harness = createHarness()
  const owner = {}
  const input = bridgeInput({ tabs: [fakeTab(1, 'radius://chat/')] })
  const install = harness.runtime.install
  harness.runtime.install = (...args) => {
    const cleanup = install(...args)
    harness.service.release(owner)
    return cleanup
  }
  harness.service.update(owner, input)
  assert.equal(harness.installed[0]?.cleaned, true)
  assert.deepEqual(harness.refreshed, [])
})

test('replacement during installation cannot overwrite the replacement bridge', () => {
  const harness = createHarness()
  const firstOwner = {}, nextOwner = {}
  const input = bridgeInput({ tabs: [fakeTab(1, 'radius://chat/')] })
  const next = { ...input, deps: { marker: 'replacement', browserTabs: [] } as unknown as ChatCommandBridgeDeps }
  const install = harness.runtime.install
  let first = true
  harness.runtime.install = (...args) => {
    const cleanup = install(...args)
    if (first) {
      first = false
      harness.service.update(nextOwner, next)
    }
    return cleanup
  }
  harness.service.update(firstOwner, input)
  assert.equal(harness.installed.length, 2)
  assert.equal(harness.installed[0]?.cleaned, true)
  assert.equal(harness.installed[1]?.cleaned, false)
  harness.service.update(nextOwner, next)
  assert.equal(harness.installed.length, 2)
  assert.equal(harness.installed[1]?.getDeps(), next.deps)
  harness.service.release(nextOwner)
  assert.equal(harness.installed.every((entry) => entry.cleaned), true)
})

test('an installation failure leaves no reservation and can be retried', () => {
  const harness = createHarness()
  const owner = {}
  const input = bridgeInput({ tabs: [fakeTab(1, 'radius://chat/')] })
  const install = harness.runtime.install
  harness.runtime.install = () => { throw new Error('install failed') }
  assert.throws(() => harness.service.update(owner, input), /install failed/)
  harness.runtime.install = install
  harness.service.update(owner, input)
  assert.equal(harness.installed.length, 1)
  harness.service.release(owner)
  assert.equal(harness.installed[0]?.cleaned, true)
})

test('retired ready events cannot post appearance into a replacement with the same owner', () => {
  const h = createHarness(), owner = {}
  h.service.update(owner, bridgeInput())
  const retired = h.readyListener()!
  h.service.release(owner)
  h.service.update(owner, bridgeInput())
  for (let index = 0; index < 1000; index++) retired({ browserTabId: 2 })
  assert.deepEqual(h.appearancePosts, [])
  h.readyListener()!({ browserTabId: 2 })
  assert.deepEqual(h.appearancePosts, [2])
  h.service.release(owner)
})

test('bridge cleanup failure still retires all bridges, appearances and the ready subscription', () => {
  const cleaned: number[] = []
  const h = createHarness(probe => {
    cleaned.push(probe.webContentsId)
    if (probe.webContentsId === 1) throw new Error('cleanup failed')
  })
  const owner = {}
  h.service.update(owner, bridgeInput())
  assert.throws(() => h.service.release(owner), /cleanup failed/)
  assert.deepEqual(cleaned, [1, 2])
  assert.equal(h.appearanceRegistrations.every(entry => entry.cleaned), true)
  assert.equal(h.readyReleases(), 1)
  h.service.release(owner)
  assert.deepEqual(cleaned, [1, 2])
})

test('bridge replacement during cleanup retains its own appearances and ready subscription', () => {
  const owner = {}, replacement = {}, superseded = {}
  let replace = true
  const h = createHarness(() => {
    if (replace) { replace = false; h.service.update(replacement, bridgeInput({ conversationId: 'replacement' })) }
  })
  h.service.update(owner, bridgeInput())
  h.service.update(superseded, bridgeInput({ conversationId: 'superseded' }))
  assert.equal(h.installed.length, 4)
  assert.equal(h.installed.slice(0, 2).every(entry => entry.cleaned), true)
  assert.equal(h.installed.slice(2).every(entry => !entry.cleaned), true)
  assert.equal(h.appearanceRegistrations.slice(2).every(entry => !entry.cleaned), true)
  assert.equal(h.readyReleases(), 1)
  h.readyListener()!({ browserTabId: 2 })
  assert.deepEqual(h.appearancePosts, [2])
  h.service.release(replacement)
  assert.equal(h.installed.every(entry => entry.cleaned), true)
  assert.equal(h.appearanceRegistrations.every(entry => entry.cleaned), true)
  assert.equal(h.readyReleases(), 2)
})

test('release during ready subscription cleans the late handle without installing bridges', () => {
  const h = createHarness(), owner = {}, subscribe = h.runtime.subscribeReady
  h.runtime.subscribeReady = listener => {
    const cleanup = subscribe(listener)
    h.service.release(owner)
    return cleanup
  }
  h.service.update(owner, bridgeInput())
  assert.equal(h.readyReleases(), 1)
  assert.equal(h.installed.length, 0)
  assert.equal(h.appearanceRegistrations.length, 0)
})

test('a throwing ready subscription leaves the bridge unbound for a real retry', () => {
  const h = createHarness(), owner = {}, subscribe = h.runtime.subscribeReady
  h.runtime.subscribeReady = () => { throw new Error('subscribe failed') }
  assert.throws(() => h.service.update(owner, bridgeInput()), /subscribe failed/)
  h.runtime.subscribeReady = subscribe
  h.service.update(owner, bridgeInput())
  assert.notEqual(h.readyListener(), null)
  h.service.release(owner)
  assert.equal(h.readyReleases(), 1)
})

test('release during refresh stops the rest of the old refresh batch', () => {
  const h = createHarness(), owner = {}, refresh = h.runtime.refresh
  h.runtime.refresh = id => { refresh(id); h.service.release(owner) }
  h.service.update(owner, bridgeInput())
  assert.deepEqual(h.refreshed, [1])
  assert.equal(h.installed.every(entry => entry.cleaned), true)
})
