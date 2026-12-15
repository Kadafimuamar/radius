import assert from 'node:assert/strict'
import test from 'node:test'

import {
  getOrCreateNativeBrowserShellTabsSource,
  NativeBrowserShellTabsSource,
  type NativeBrowserShellTabsSourceSnapshot,
} from '../../src/renderer/features/native-shell/native-browser-shell-tabs-source.ts'
import { buildRadiusCoreChatPageUrl } from '../../src/shared/chat/chat-url.ts'
import type { BrowserTabDisplayMetadata } from '../../src/renderer/features/tabs/lib/browser-tab-display-metadata.ts'
import { TabWorkspaceModel, type WorkspaceSnapshot } from '../../src/renderer/features/tabs/workspace/tab-workspace-model.ts'
import type { TabManagerSnapshot } from '../../src/renderer/features/tabs/runtime/tab-manager.ts'

function projectionFixture(count: number) {
  let projections = 0
  // Each row merge enumerates its manager record once. Do not count map/ID
  // membership walks as eliminated work; those remain linear.
  const observed = (value: { title?: string } = {}) => new Proxy(Object.freeze(value), {
    ownKeys: target => { projections++; return Reflect.ownKeys(target) },
  })
  const handles = Array.from({ length: count }, (_, index) => ({ id: index + 1, browserTabId: index + 101 }))
  let manager = { tabs: handles, observedStates: new Map(handles.map(handle => [handle, observed()])) }
  let workspace: WorkspaceSnapshot = {
    workspaceRevision: 1, nativeRevision: 1, nativeLayoutRevision: 1,
    orderedTabIds: handles.map(handle => handle.id), displayTabIds: handles.map(handle => handle.id),
    statesById: new Map(handles.map(handle => [handle.id, Object.freeze({ id: handle.id, title: `Tab ${handle.id}`,
      url: `https://example.test/${handle.id}`, highlighted: handle.id === 1, needsAttention: false })])),
    activeTabId: 1, groups: [], sections: [], splits: { slots: [], activeSlotId: null, focusedCellId: null }, cause: null,
  }
  let metadata: Record<number, BrowserTabDisplayMetadata> = {}
  const callbacks = { workspace: new Set<() => void>(), manager: new Set<() => void>(), metadata: new Set<() => void>() }
  const subscribe = (listeners: Set<() => void>) => (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) }
  let reads = 0
  const authority = {
    workspaceModel: { getSnapshot: () => { reads++; return workspace }, subscribe: subscribe(callbacks.workspace) },
    tabManager: { getSnapshot: () => { reads++; return manager as unknown as TabManagerSnapshot }, subscribe: subscribe(callbacks.manager) },
    displayMetadata: { getSnapshot: () => { reads++; return metadata }, subscribe: subscribe(callbacks.metadata) },
  }
  const source = new NativeBrowserShellTabsSource(contextValue())
  const refresh = (kind: keyof typeof callbacks) => { for (const callback of callbacks[kind]) callback() }
  const measure = (action: () => void) => { projections = 0; action(); return projections }
  const initial = measure(() => source.bindAuthority(authority))
  return { source, authority, handles, callbacks, refresh, measure, initial, reads: () => reads,
    workspace: () => workspace,
    setWorkspace: (patch: Partial<WorkspaceSnapshot>) => { workspace = { ...workspace, ...patch }; refresh('workspace') },
    updateManagerTitle: () => {
      manager = { ...manager, observedStates: new Map(manager.observedStates).set(handles[0], observed({ title: 'Observed update' })) }
      refresh('manager')
    },
    updateMetadata: () => { metadata = { ...metadata, 1: { displayTitle: 'Friendly title', displayTitleSource: 'chat' } }; refresh('metadata') },
    replaceHandle: () => {
      const replacement = { ...handles[0] }
      manager = { tabs: [replacement, ...manager.tabs.slice(1)], observedStates: new Map([...manager.observedStates].map(([handle, value]) => [handle === handles[0] ? replacement : handle, value])) }
      refresh('manager')
    },
  }
}

test('real workspace activation changes only the selected pair without relying on a workspace revision cache', () => {
  const f = projectionFixture(500), model = new TabWorkspaceModel(), initial = f.workspace()
  let revision = 1
  model.bindNativeCapabilities({ activateTab: (tabId: number) => ({ success: true, handle: null, activeTabId: tabId,
    acceptedRevision: ++revision, acceptedLayoutRevision: 1 }) } as unknown as Parameters<TabWorkspaceModel['bindNativeCapabilities']>[0])
  model.foldNativeCommit({ revision: 1, layoutRevision: 1, ids: initial.orderedTabIds,
    activeTabId: 1, statesById: initial.statesById }, {}, { publication: 'manual' })
  model.publishCoherent()
  f.source.bindAuthority({ ...f.authority, workspaceModel: model })
  const before = f.source.getSnapshot()
  model.activateTab(500)
  assert.equal(f.measure(() => model.publishCoherent()), 2)
  assert.equal(f.source.getSnapshot().activeTabId, 500)
  assert.equal(f.source.getSnapshot().tabs[0].highlighted, false)
  assert.equal(f.source.getSnapshot().tabs[499].highlighted, true)
  for (let index = 1; index < 499; index++) assert.equal(f.source.getSnapshot().tabs[index], before.tabs[index])
  const accepted = f.source.getSnapshot()
  assert.equal(f.measure(f.updateManagerTitle), 1)
  assert.equal(f.source.getSnapshot().nativeRevision, accepted.nativeRevision)
  assert.equal(f.source.getSnapshot().tabs[0].title, 'Observed update')
})

test('projection preserves handle fallback changes and new React-owned history without synchronous native reads', () => {
  const f = projectionFixture(30)
  assert.equal(f.measure(() => { f.handles[0].browserTabId = 901; f.refresh('manager') }), 1)
  assert.equal(f.source.getSnapshot().tabs[0].browserTabId, 901)
  const current = f.source.getSnapshot(), history = { activeIndex: 0, entries: [{ url: 'https://saved.test/' }] }
  assert.equal(f.measure(() => f.source.publish({ ...current,
    tabs: [{ ...current.tabs[0], navigationHistory: history }, ...current.tabs.slice(1)] })), 1)
  assert.deepEqual(f.source.getSnapshot().tabs[0].navigationHistory, history)
  assert.equal(f.measure(() => f.refresh('manager')), 0)
})

test('projection drops removed records and invalidates authority replacement without retaining historical handles', () => {
  const f = projectionFixture(500)
  const cacheSize = () => (f.source as unknown as { authorityTabProjections: ReadonlyMap<number, unknown> }).authorityTabProjections.size
  assert.equal(cacheSize(), 500)
  f.setWorkspace({ displayTabIds: [1] })
  assert.equal(cacheSize(), 1)
  f.setWorkspace({ displayTabIds: [] })
  assert.equal(cacheSize(), 0)
  const replacement = projectionFixture(30)
  assert.equal(replacement.measure(() => f.source.bindAuthority(replacement.authority)), 30)
  assert.equal(cacheSize(), 30)
  assert.equal(f.source.getSnapshot().tabs.length, 30)
})

test('captured callbacks from an old authority do not read or project its replacement', () => {
  const old = projectionFixture(30), replacement = projectionFixture(500)
  const captured = Object.values(old.callbacks).flatMap(callbacks => [...callbacks])
  old.source.bindAuthority(replacement.authority)
  const before = replacement.reads()
  for (let index = 0; index < 1000; index++) for (const callback of captured) callback()
  assert.equal(replacement.reads(), before)
})

test('rebinding the same authority after replacement does not revive its previous callbacks', () => {
  const first = projectionFixture(30), second = projectionFixture(40)
  const captured = [...first.callbacks.workspace]
  first.source.bindAuthority(second.authority)
  first.source.bindAuthority(first.authority)
  const reads = first.reads()
  for (const callback of captured) callback()
  assert.equal(first.reads(), reads)
  first.refresh('workspace')
  assert.equal(first.reads(), reads + 3)
})

test('authority acquisition defers synchronous refresh and releases a late subscription after reentry', () => {
  const first = projectionFixture(30), replacement = projectionFixture(40)
  let lateCleanup = 0, managerSubscriptions = 0
  const reads = first.reads()
  first.source.bindAuthority({ ...first.authority,
    workspaceModel: { ...first.authority.workspaceModel, subscribe: refresh => {
      refresh()
      assert.equal(first.reads(), reads, 'Do not read a partially installed authority')
      first.source.bindAuthority(replacement.authority)
      return () => { lateCleanup++ }
    } },
    tabManager: { ...first.authority.tabManager, subscribe: () => { managerSubscriptions++; return () => {} } },
  })
  assert.equal(lateCleanup, 1)
  assert.equal(managerSubscriptions, 0)
  assert.equal(first.source.getSnapshot().tabs.length, 40)
})

test('authority retirement drains all cleanup after errors and preserves a reentrant replacement', () => {
  const first = projectionFixture(30), replacement = projectionFixture(40)
  const disposed: string[] = []
  first.source.bindAuthority({ ...first.authority,
    workspaceModel: { ...first.authority.workspaceModel, subscribe: () => () => {
      disposed.push('workspace')
      first.source.bindAuthority(replacement.authority)
      throw new Error('cleanup failed')
    } },
    tabManager: { ...first.authority.tabManager, subscribe: () => () => { disposed.push('manager') } },
    displayMetadata: { ...first.authority.displayMetadata, subscribe: () => () => { disposed.push('metadata') } },
  })
  assert.throws(() => first.source.bindAuthority(first.authority), /Failed to release native tab authority/)
  assert.deepEqual(disposed, ['workspace', 'manager', 'metadata'])
  assert.equal(first.source.getSnapshot().tabs.length, 40)
  const before = replacement.reads()
  first.source.bindAuthority(replacement.authority)
  assert.equal(replacement.reads(), before, 'The replacement remains installed')
})

test('failed authority subscription releases acquired handles, fences callbacks, and permits retry', () => {
  const first = projectionFixture(30)
  let fail = true, cleaned = 0, stale: (() => void) | undefined
  const authority = { ...first.authority,
    workspaceModel: { ...first.authority.workspaceModel, subscribe: (refresh: () => void) => {
      stale = refresh
      return () => { cleaned++ }
    } },
    tabManager: { ...first.authority.tabManager, subscribe: () => {
      if (fail) throw new Error('subscribe failed')
      return () => {}
    } },
  }
  assert.throws(() => first.source.bindAuthority(authority), /Failed to bind native tab authority/)
  assert.equal(cleaned, 1)
  const reads = first.reads(), failedCallback = stale!
  failedCallback()
  assert.equal(first.reads(), reads)
  fail = false
  first.source.bindAuthority(authority)
  assert.equal(first.reads(), reads + 3)
  failedCallback()
  assert.equal(first.reads(), reads + 3)
})

for (const count of [1, 30, 40, 70, 500]) {
  test(`authority projection only rebuilds changed rows at ${count} tabs`, t => {
    const f = projectionFixture(count), counts: Record<string, number> = { initial: f.initial }
    const original = f.source.getSnapshot()
    counts.unchanged = f.measure(() => {
      for (let index = 0; index < 3; index++) for (const kind of ['workspace', 'manager', 'metadata'] as const) f.refresh(kind)
    })
    assert.equal(f.source.getSnapshot(), original)
    counts.activation = f.measure(() => f.setWorkspace({ activeTabId: count, workspaceRevision: 2 }))
    assert.equal(f.source.getSnapshot().activeTabId, count)
    assert.equal(f.source.getSnapshot().tabs[count - 1].active, true)
    counts.managerUpdate = f.measure(f.updateManagerTitle)
    assert.equal(f.source.getSnapshot().tabs[0].title, 'Observed update')
    counts.metadataUpdate = f.measure(f.updateMetadata)
    assert.equal(f.source.getSnapshot().tabs[0].displayTitle, 'Friendly title')
    const priorTabs = new Map(f.source.getSnapshot().tabs.map(tab => [tab.tabId, tab]))
    counts.reorder = f.measure(() => f.setWorkspace({ displayTabIds: [...f.workspace().displayTabIds].reverse() }))
    assert.deepEqual(f.source.getSnapshot().tabs.map(tab => tab.tabId), [...priorTabs.keys()].reverse())
    assert(f.source.getSnapshot().tabs.every(tab => tab === priorTabs.get(tab.tabId)))
    counts.equivalentPublish = f.measure(() => {
      const current = f.source.getSnapshot()
      f.source.publish({ ...current, tabs: current.tabs.map(tab => ({ ...tab })) })
    })
    let notifications = 0
    const off = f.source.subscribe(() => { notifications++ })
    const beforeHandle = f.source.getSnapshot()
    counts.handleReplacement = f.measure(f.replaceHandle)
    assert.equal(notifications, 1, 'Equal projected fields still retarget consumers to the new handle')
    assert.equal(f.source.getSnapshot(), beforeHandle)
    off()
    t.diagnostic(JSON.stringify({ count, projections: counts }))
    assert.deepEqual(counts, { initial: count, unchanged: 0, activation: count > 1 ? 2 : 0,
      managerUpdate: 1, metadataUpdate: 1, reorder: 0, equivalentPublish: 0, handleReplacement: 1 })
  })
}

function contextValue(
  overrides: Partial<NativeBrowserShellTabsSourceSnapshot> = {},
): NativeBrowserShellTabsSourceSnapshot {
  return {
    workspaceRevision: 1,
    nativeRevision: 2,
    nativeLayoutRevision: 3,
    tabs: [],
    tabGroups: [],
    tabGroupSections: [],
    projectsById: {},
    tabSlots: [],
    splitLayout: { slots: [], activeSlotId: null, focusedCellId: null },
    activeTabId: null,
    ...overrides,
  } as unknown as NativeBrowserShellTabsSourceSnapshot
}

test('native tabs source publishes a read-only projection without becoming tab authority', () => {
  const initial = contextValue()
  const source = new NativeBrowserShellTabsSource(initial)
  let notifications = 0
  const unsubscribe = source.subscribe(() => {
    notifications += 1
  })

  assert.equal(source.getSnapshot().nativeRevision, 2)
  assert.equal(source.publish(initial), false)
  assert.equal(notifications, 0)

  const next = contextValue({ nativeRevision: 4, activeTabId: 42 })
  assert.equal(source.publish(next), true)
  assert.equal(notifications, 1)
  assert.equal(source.getSnapshot().nativeRevision, 4)
  assert.equal(source.getSnapshot().activeTabId, 42)

  unsubscribe()
  assert.equal(source.publish(contextValue({ nativeRevision: 5 })), true)
  assert.equal(notifications, 1)
})

test('unbound site controls reject instead of reporting disabled settings or successful writes', async () => {
  const source = new NativeBrowserShellTabsSource(contextValue())
  const commands = source.getSnapshot()
  await assert.rejects(commands.getAdsBlocked(), /unavailable/)
  await assert.rejects(commands.getAutoPipEnabled(), /unavailable/)
  await assert.rejects(commands.setAdsBlocked(true), /unavailable/)
  await assert.rejects(commands.setAutoPipEnabled(true), /unavailable/)
})

test('native tabs source keeps stable command identities and fences released owners', async () => {
  const source = new NativeBrowserShellTabsSource(contextValue({
    addTab: async () => 1,
  }))
  const command = source.getSnapshot().addTab
  const staleOwner = {}
  const currentOwner = {}

  source.bind(staleOwner, contextValue({ addTab: async () => 2 }))
  source.bind(currentOwner, contextValue({ addTab: async () => 3 }))
  assert.equal(source.getSnapshot().addTab, command)
  assert.equal(source.release(staleOwner), false)
  assert.equal(await command(), 3)

  assert.equal(source.release(currentOwner), true)
  assert.equal(await command(), null)
})

test('adjacent pane focus uses the current command owner and stops after release', async () => {
  const calls: string[] = []
  const source = new NativeBrowserShellTabsSource(contextValue({ focusAdjacentSplitPane: async () => {} }))
  const focus = source.getSnapshot().focusAdjacentSplitPane
  const owner = {}
  await focus('next')
  source.bind(owner, contextValue({ focusAdjacentSplitPane: async direction => { calls.push(direction) } }))
  assert.equal(source.getSnapshot().focusAdjacentSplitPane, focus)
  await focus('previous')
  await focus('next')
  source.release(owner)
  await focus('next')
  assert.deepEqual(calls, ['previous', 'next'])
})

test('native tabs source forwards the focused split close command through its stable port', async () => {
  const calls: string[] = []
  const source = new NativeBrowserShellTabsSource(contextValue({
    closeSplitCell: async (cellId) => {
      calls.push(`initial:${cellId}`)
      return { closed: false }
    },
  }))
  const closeSplitCell = source.getSnapshot().closeSplitCell
  const owner = {}

  source.bind(owner, contextValue({
    closeSplitCell: async (cellId) => {
      calls.push(`bound:${cellId}`)
      return { closed: true }
    },
  }))

  assert.equal(source.getSnapshot().closeSplitCell, closeSplitCell)
  assert.deepEqual(await closeSplitCell('cell-42'), { closed: true })
  assert.deepEqual(calls, ['bound:cell-42'])

  source.release(owner)
  assert.deepEqual(await closeSplitCell('cell-43'), { closed: false, reason: 'runtime-unbound' })
  assert.deepEqual(calls, ['bound:cell-42'])
})

test('native tabs source notifies when live command ownership binds or releases', async () => {
  const source = new NativeBrowserShellTabsSource(contextValue())
  const owner = {}
  let notifications = 0
  source.subscribe(() => { notifications += 1 })

  assert.equal(source.bind(owner, contextValue({ addTab: async () => 7 })), true)
  assert.equal(notifications, 1)
  assert.equal(await source.getSnapshot().addTab(), 7)

  assert.equal(source.release(owner), true)
  assert.equal(notifications, 2)
  assert.equal(await source.getSnapshot().addTab(), null)
})

test('native split resize has a stable synchronous port with native result and owner fencing', () => {
  const calls: Array<readonly [string, readonly number[]]> = []
  const source = new NativeBrowserShellTabsSource(contextValue({ setSplitSizes: () => null }))
  const resize = source.getSnapshot().setSplitSizes
  assert.equal(typeof resize, 'function')
  const firstOwner = {}
  const currentOwner = {}
  const accepted = { nativeResult: { acceptedRevision: 9, acceptedLayoutRevision: 5 } } as
    NonNullable<ReturnType<NativeBrowserShellTabsSourceSnapshot['setSplitSizes']>>
  source.bind(firstOwner, contextValue({ setSplitSizes: () => null }))
  source.bind(currentOwner, contextValue({ setSplitSizes: (id, sizes) => {
    calls.push([id, sizes])
    return id === 'split-current' ? accepted : null
  } }))
  const before = source.getSnapshot()
  const sizes = [0.4, 0.6] as const
  assert.equal(source.getSnapshot().setSplitSizes, resize)
  assert.equal(source.release(firstOwner), false)
  assert.equal(resize('split-current', sizes), accepted)
  assert.equal(calls[0]?.[1], sizes)
  assert.equal(resize('split-stale', sizes), null)
  assert.equal(source.getSnapshot(), before, 'Only the native snapshot fold may update projection')
  assert.equal(source.release(currentOwner), true)
  assert.equal(resize('split-current', sizes), null)
  assert.deepEqual(calls.map(([id]) => id), ['split-current', 'split-stale'])
})

test('native tabs source identity follows workspace authority instead of React lifetime', () => {
  const firstAuthority = {}
  const secondAuthority = {}
  const initial = contextValue()

  const first = getOrCreateNativeBrowserShellTabsSource(firstAuthority, initial)
  const repeated = getOrCreateNativeBrowserShellTabsSource(
    firstAuthority,
    contextValue({ nativeRevision: 99 }),
  )
  const second = getOrCreateNativeBrowserShellTabsSource(secondAuthority, initial)

  assert.equal(repeated, first)
  assert.notEqual(second, first)
  assert.equal(repeated.getSnapshot().nativeRevision, 2)
})

test('native tabs source follows workspace and manager authority without a React publish', () => {
  const handleOne = { id: 1 }
  let historyReads = 0
  const handleTwo = {
    id: 2,
    navigationHistory: {
      getActiveIndex: () => { historyReads++; return 1 },
      getAllEntries: () => { historyReads++; return [
        { url: 'https://two.test/first', title: 'First' },
        { url: 'https://two.test/current', title: 'Current' },
      ] },
    },
  }
  let workspaceSnapshot = {
    workspaceRevision: 7,
    nativeRevision: 5,
    nativeLayoutRevision: 3,
    orderedTabIds: [1, 2],
    displayTabIds: [2, 1],
    statesById: new Map([
      [1, { id: 1, title: 'One', url: 'https://one.test', pinned: false }],
      [2, { id: 2, title: 'Two', url: 'https://two.test', pinned: true }],
    ]),
    activeTabId: 2,
    groups: [],
    sections: [],
    splits: {
      slots: [
        { id: 'slot-2', root: { kind: 'leaf', id: 'cell-2', tabId: 2 } },
        { id: 'slot-1', root: { kind: 'leaf', id: 'cell-1', tabId: 1 } },
      ],
      activeSlotId: 'slot-2',
      focusedCellId: 'cell-2',
    },
    cause: null,
  }
  let managerSnapshot = {
    tabs: [handleOne, handleTwo],
    observedStates: new Map([
      [handleOne, { title: 'One observed' }],
      [handleTwo, { title: 'Two observed', canGoBack: true }],
    ]),
  }
  const workspaceListeners = new Set<() => void>()
  const managerListeners = new Set<() => void>()
  const workspaceModel = {
    getSnapshot: () => workspaceSnapshot,
    subscribe: (listener: () => void) => {
      workspaceListeners.add(listener)
      return () => workspaceListeners.delete(listener)
    },
  }
  const tabManager = {
    getSnapshot: () => managerSnapshot,
    subscribe: (listener: () => void) => {
      managerListeners.add(listener)
      return () => managerListeners.delete(listener)
    },
  }
  const source = getOrCreateNativeBrowserShellTabsSource(
    workspaceModel,
    contextValue({
      ready: true,
      tabs: [{
        tabId: 2,
        navigationHistory: {
          activeIndex: 0,
          entries: [{ url: 'https://stale.test' }],
        },
      } as NativeBrowserShellTabsSourceSnapshot['tabs'][number]],
    }),
    { workspaceModel, tabManager } as Parameters<NativeBrowserShellTabsSource['bindAuthority']>[0],
  )

  assert.equal(source.getSnapshot().workspaceRevision, 7)
  assert.deepEqual(source.getSnapshot().tabs.map((tab) => tab.tabId), [2, 1])
  assert.equal(source.getSnapshot().tabs[0]?.title, 'Two observed')
  assert.equal(source.getSnapshot().tabs[0]?.active, true)
  assert.equal(source.getSnapshot().tabs[0]?.pinned, true)
  assert.equal(source.getSnapshot().tabs[0]?.canGoBack, true)
  assert.deepEqual(source.getSnapshot().tabs[0]?.navigationHistory, {
    activeIndex: 0,
    entries: [{ url: 'https://stale.test' }],
  })
  assert.equal(historyReads, 0, 'shell projection must not synchronously fetch navigation history')

  let publications = 0
  source.subscribe(() => { publications++ })
  const accepted = source.getSnapshot()
  for (const listener of workspaceListeners) listener()
  for (const listener of managerListeners) listener()
  assert.equal(publications, 0, 'equivalent authorities must not publish')
  assert.equal(source.getSnapshot(), accepted)
  const owner = {}
  source.bind(owner, source.getSnapshot())
  publications = 0
  source.bind(owner, source.getSnapshot())
  assert.equal(publications, 0, 'an equivalent source rebind must not publish')
  assert.equal(source.getSnapshot().tabs, accepted.tabs)
  assert.equal(source.getSnapshot().tabSlots, accepted.tabSlots)

  workspaceSnapshot = {
    ...workspaceSnapshot,
    workspaceRevision: 8,
    nativeRevision: 6,
    displayTabIds: [1, 2],
    activeTabId: 1,
  }
  for (const listener of workspaceListeners) listener()
  assert.equal(source.getSnapshot().nativeRevision, 6)
  assert.deepEqual(source.getSnapshot().tabs.map((tab) => tab.tabId), [1, 2])
  assert.equal(source.getSnapshot().tabs[0]?.active, true)

  const afterReorder = source.getSnapshot()
  managerSnapshot = {
    ...managerSnapshot,
    observedStates: new Map([
      [handleOne, { title: 'One updated', loading: true }],
      [handleTwo, { title: 'Two observed', canGoBack: true }],
    ]),
  }
  for (const listener of managerListeners) listener()
  assert.equal(source.getSnapshot().tabs[0]?.title, 'One updated')
  assert.equal(source.getSnapshot().tabs[0]?.loading, true)
  assert.equal(source.getSnapshot().tabs[1], afterReorder.tabs[1], 'unchanged tabs retain identity through a page update')
  const beforeHandleReplacement = source.getSnapshot()
  publications = 0
  const replacementHandle = { ...handleOne }
  managerSnapshot = {
    ...managerSnapshot,
    tabs: [replacementHandle, handleTwo],
    observedStates: new Map([...managerSnapshot.observedStates].map(([handle, state]) => (
      [handle === handleOne ? replacementHandle : handle, state]
    ))),
  }
  for (const listener of managerListeners) listener()
  assert.equal(publications, 1, 'replacing a handle must retarget even when IDs are equal')
  assert.equal(source.getSnapshot(), beforeHandleReplacement, 'equal state survives a handle replacement')
  assert.equal(historyReads, 0, 'selection and observed-state updates must remain native-read-free')
})

test('native tabs source follows semantic display metadata without a React projection', () => {
  const chatUrl = buildRadiusCoreChatPageUrl('chat-1')
  const workspaceSnapshot: WorkspaceSnapshot = {
    workspaceRevision: 1,
    nativeRevision: 1,
    nativeLayoutRevision: 1,
    orderedTabIds: [1],
    displayTabIds: [1],
    statesById: new Map([[1, {
      id: 1,
      title: 'Chromium title',
      url: chatUrl,
      metadata: { radius: { tab: { titleOverride: 'User title' } } },
    }]]),
    activeTabId: 1,
    groups: [],
    sections: [],
    splits: {
      slots: [{ id: 'slot-1', root: { kind: 'leaf', id: 'cell-1', tabId: 1 } }],
      activeSlotId: 'slot-1',
      focusedCellId: 'cell-1',
    },
    cause: null,
  }
  const workspaceModel = {
    getSnapshot: () => workspaceSnapshot,
    subscribe: () => () => {},
  }
  const tabManager = {
    // Workspace state supplies the browser title/URL; metadata must also work
    // before a live native handle has been adopted into this renderer.
    getSnapshot: () => ({
      tabs: [],
      observedStates: new Map(),
    }),
    subscribe: () => () => {},
  }
  let displayMetadataSnapshot: Record<number, BrowserTabDisplayMetadata> = {
    1: {
      displayTitle: 'Conversation title',
      displayTitleSource: 'chat' as const,
      faviconStatus: 'streaming' as const,
      faviconTheme: 'dark' as const,
      hoverPreviewText: 'Latest answer',
      chatIndicators: { worktree: true, pullRequest: 'pending' as const, pullRequestCount: 1, tooltip: 'Checks running' },
    },
  }
  const displayMetadataListeners = new Set<() => void>()
  const displayMetadata = {
    getSnapshot: () => displayMetadataSnapshot,
    subscribe: (listener: () => void) => {
      displayMetadataListeners.add(listener)
      return () => displayMetadataListeners.delete(listener)
    },
  }
  const source = new NativeBrowserShellTabsSource(contextValue())
  let notifications = 0
  source.subscribe(() => { notifications += 1 })
  source.bindAuthority({
    displayMetadata,
    tabManager,
    workspaceModel,
  })

  assert.equal(source.getSnapshot().tabs[0]?.displayTitle, 'User title')
  assert.equal(source.getSnapshot().tabs[0]?.displayTitleSource, 'user')
  assert.equal(source.getSnapshot().tabs[0]?.faviconStatus, 'streaming')
  assert.equal(source.getSnapshot().tabs[0]?.hoverPreviewText, 'Latest answer')
  assert.equal(source.getSnapshot().tabs[0]?.chatIndicators?.worktree, true)
  assert.equal(source.getSnapshot().tabs[0]?.chatIndicators?.pullRequest, 'pending')
  assert.match(source.getSnapshot().tabs[0]?.favicons[0] ?? '', /^data:image\/svg\+xml/)

  const notificationsBeforeMetadataChange = notifications
  displayMetadataSnapshot = {
    1: {
      displayTitle: 'Updated conversation',
      displayTitleSource: 'chat' as const,
      faviconStatus: 'done' as const,
      faviconTheme: 'dark' as const,
      hoverPreviewText: 'Completed answer',
      chatIndicators: { worktree: true, pullRequest: 'merged' as const, pullRequestCount: 1, tooltip: 'Merged' },
    },
  }
  for (const listener of displayMetadataListeners) listener()

  assert.ok(notifications > notificationsBeforeMetadataChange)
  assert.equal(source.getSnapshot().tabs[0]?.displayTitle, 'User title')
  assert.equal(source.getSnapshot().tabs[0]?.faviconStatus, 'done')
  assert.equal(source.getSnapshot().tabs[0]?.hoverPreviewText, 'Completed answer')
  assert.equal(source.getSnapshot().tabs[0]?.chatIndicators?.pullRequest, 'merged')
})

test('native tabs source preserves every changing presentation field and metadata', () => {
  const initialTab = {
    tabId: 7, browserTabId: 107, materialized: false,
    metadata: { project: { id: 'before' } }, topEdgeColor: '#000000',
  } as NativeBrowserShellTabsSourceSnapshot['tabs'][number]
  const source = new NativeBrowserShellTabsSource(contextValue({ tabs: [initialTab] }))
  let publications = 0
  source.subscribe(() => { publications++ })
  for (const patch of [
    { materialized: true }, { topEdgeColor: '#ffffff' },
    { metadata: { project: { id: 'after' } } },
    { favicons: ['https://example.test/favicon.ico'] },
    { mediaCapture: { capturingAudio: true } },
    { displayTitle: 'Changed title' }, { loadProgress: 0.5 },
  ]) {
    const before = publications
    const value = source.getSnapshot()
    const updated = { ...value.tabs[0], ...patch } as typeof initialTab
    source.publish({ ...value, tabs: [updated] })
    assert.equal(publications, before + 1)
    assert.deepEqual(source.getSnapshot().tabs[0], updated)
    const accepted = source.getSnapshot()
    source.publish({ ...accepted, tabs: [structuredClone(updated)] })
    assert.equal(publications, before + 1, 'equivalent cloned data must not publish')
    assert.equal(source.getSnapshot(), accepted)
  }
})
