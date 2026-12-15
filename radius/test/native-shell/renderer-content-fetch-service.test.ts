import assert from 'node:assert/strict'
import test from 'node:test'

import type { NativeBrowserShellTabsSourceSnapshot } from '../../src/renderer/features/native-shell/native-browser-shell-tabs-source.ts'
import {
  PREFETCH_SETTLE_MS,
  prefetchCandidates,
  RendererContentFetchService,
  type RendererContentFetchDependencies,
} from '../../src/renderer/features/content-fetch/renderer-content-fetch-service.ts'
import type { WireContentFetchOptions } from '../../src/renderer/features/content-fetch/wired-into-tab-manager.ts'

const CHAT_TAB = 9
const CHAT_URL = 'radius://chat/?id=chat-1'

type TestTab = { tabId: number; url: string; title?: string; displayTitle?: string; loading?: boolean; discarded?: boolean }

function snapshotOf(
  tabs: TestTab[],
  visibleTabIds: number[],
  getWebContentsById: (tabId: number) => unknown = () => null,
): NativeBrowserShellTabsSourceSnapshot {
  return {
    activeTabId: visibleTabIds.at(-1) ?? null,
    tabs: tabs.map((tab) => ({ title: '', loading: false, discarded: false, ...tab })),
    tabSlots: [{
      slotId: 'slot-1',
      active: true,
      split: visibleTabIds.length > 1,
      leaves: visibleTabIds.map((tabId) => ({ kind: 'leaf', id: `cell-${tabId}`, tabId })),
    }],
    getWebContentsById,
  } as unknown as NativeBrowserShellTabsSourceSnapshot
}

/** A service wired to a source and timers the test drives by hand. */
function harness(initial: NativeBrowserShellTabsSourceSnapshot) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const source = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const prefetches: Array<{ tabId: string; url: string; reason: 'chat-context' }> = []
  const timers = new Map<number, { callback: () => void; delayMs: number }>()
  let nextTimer = 0
  let wireOptions: WireContentFetchOptions | null = null
  let unwireCount = 0
  const dependencies: RendererContentFetchDependencies = {
    prefetchHint: (request) => { prefetches.push(request) },
    wire: (options) => {
      wireOptions = options
      return () => { unwireCount += 1 }
    },
    setTimer: (callback, delayMs) => {
      nextTimer += 1
      timers.set(nextTimer, { callback, delayMs })
      return nextTimer
    },
    clearTimer: (timer) => { timers.delete(timer as number) },
  }
  const service = new RendererContentFetchService(dependencies)
  const owner = {}
  service.bind(owner, source)
  return {
    service,
    owner,
    source,
    prefetches,
    timers,
    listeners,
    wire: () => wireOptions,
    unwireCount: () => unwireCount,
    update: (next: NativeBrowserShellTabsSourceSnapshot) => {
      snapshot = next
      for (const listener of listeners) listener()
    },
    /** Let the settle delay elapse. */
    settle: () => {
      const pending = [...timers.values()]
      timers.clear()
      for (const timer of pending) timer.callback()
    },
  }
}

const PAGE: TestTab = { tabId: 1, url: 'https://one.test/', title: 'One' }
const CHAT: TestTab = { tabId: CHAT_TAB, url: CHAT_URL, title: 'Chat' }

test('content fetch service resolves live tabs for page reads', () => {
  const secondHandle = { executeJavaScript: async () => 'second' }
  const h = harness(snapshotOf(
    [PAGE, { tabId: 2, url: 'https://two.test/', title: 'Two', displayTitle: 'Second tab' }],
    [1],
    (tabId) => (tabId === 2 ? secondHandle : null),
  ))

  assert.equal(h.wire()?.getWebContentsById(2), secondHandle)
  assert.deepEqual(h.wire()?.getCurrentState?.(2), { url: 'https://two.test/', title: 'Second tab' })

  assert.equal(h.service.release({}), false)
  assert.equal(h.service.release(h.owner), true)
  assert.equal(h.unwireCount(), 1)
  assert.equal(h.listeners.size, 0)
  assert.equal(h.timers.size, 0, 'a pending prefetch is cancelled with the binding')
  assert.equal(h.wire()?.getWebContentsById(2), null)
})

test('a page nobody is chatting beside is not read ahead', () => {
  const h = harness(snapshotOf([PAGE, CHAT], [1]))
  h.settle()

  h.update(snapshotOf([{ ...PAGE, url: 'https://one.test/next' }, CHAT], [1]))
  h.settle()

  assert.deepEqual(h.prefetches, [])
})

test('a loaded page beside a chat is hinted once, after its updates settle', () => {
  const h = harness(snapshotOf([PAGE, CHAT], [1, CHAT_TAB]))

  assert.deepEqual(h.prefetches, [], 'nothing is sent before the settle delay')
  assert.deepEqual([...h.timers.values()].map((timer) => timer.delayMs), [PREFETCH_SETTLE_MS])

  // A burst of updates is one read, not one per update.
  h.update(snapshotOf([{ ...PAGE, title: 'One (1)' }, CHAT], [1, CHAT_TAB]))
  h.update(snapshotOf([{ ...PAGE, title: 'One (2)' }, CHAT], [1, CHAT_TAB]))
  assert.equal(h.timers.size, 1)
  h.settle()

  assert.deepEqual(h.prefetches, [{ tabId: 'tab:1', url: 'https://one.test/', reason: 'chat-context' }])

  h.update(snapshotOf([{ ...PAGE, title: 'One (3)' }, CHAT], [1, CHAT_TAB]))
  h.settle()
  assert.equal(h.prefetches.length, 1, 'the same page is not hinted again while it stays on screen')
})

test('a page is hinted when it finishes loading, not while it loads', () => {
  const h = harness(snapshotOf([{ ...PAGE, loading: true }, CHAT], [1, CHAT_TAB]))
  h.settle()
  assert.deepEqual(h.prefetches, [])

  h.update(snapshotOf([PAGE, CHAT], [1, CHAT_TAB]))
  h.settle()
  assert.deepEqual(h.prefetches.map((hint) => hint.url), ['https://one.test/'])
})

test('a navigation is a new page, and a page that comes back is hinted again', () => {
  const h = harness(snapshotOf([PAGE, CHAT], [1, CHAT_TAB]))
  h.settle()

  h.update(snapshotOf([{ ...PAGE, url: 'https://one.test/next' }, CHAT], [1, CHAT_TAB]))
  h.settle()
  assert.deepEqual(h.prefetches.map((hint) => hint.url), ['https://one.test/', 'https://one.test/next'])

  h.update(snapshotOf([{ ...PAGE, url: 'https://one.test/next' }, CHAT], [CHAT_TAB]))
  h.settle()
  h.update(snapshotOf([{ ...PAGE, url: 'https://one.test/next' }, CHAT], [1, CHAT_TAB]))
  h.settle()
  assert.deepEqual(h.prefetches.map((hint) => hint.url), [
    'https://one.test/',
    'https://one.test/next',
    'https://one.test/next',
  ])
})

test('only web pages are read ahead', () => {
  const h = harness(snapshotOf([
    { tabId: 1, url: 'radius://settings/' },
    { tabId: 2, url: 'file:///Users/someone/notes.html' },
    { tabId: 3, url: 'about:blank' },
    { tabId: 4, url: 'https://four.test/', discarded: true },
    { tabId: 5, url: 'https://five.test/' },
    CHAT,
  ], [1, 2, 3, 4, 5, CHAT_TAB]))
  h.settle()

  assert.deepEqual(h.prefetches.map((hint) => hint.tabId), ['tab:5'])
})

test('content fetch service replaces stale owners and their extraction resolver', () => {
  const resolvers: WireContentFetchOptions[] = []
  let unwireCount = 0
  const service = new RendererContentFetchService({
    prefetchHint: () => {},
    wire: (options) => {
      resolvers.push(options)
      return () => { unwireCount += 1 }
    },
    setTimer: () => 0,
    clearTimer: () => {},
  })
  const oldOwner = {}
  const currentOwner = {}
  const oldHandle = { executeJavaScript: async () => 'old' }
  const currentHandle = { executeJavaScript: async () => 'current' }
  const createSource = (handle: typeof oldHandle) => ({
    getSnapshot: () => ({
      activeTabId: null,
      tabs: [],
      getWebContentsById: () => handle,
    } as unknown as NativeBrowserShellTabsSourceSnapshot),
    subscribe: () => () => {},
  })

  service.bind(oldOwner, createSource(oldHandle))
  service.bind(currentOwner, createSource(currentHandle))

  assert.equal(unwireCount, 1)
  assert.equal(resolvers[0]?.getWebContentsById(1), null)
  assert.equal(resolvers[1]?.getWebContentsById(1), currentHandle)
  assert.equal(service.release(oldOwner), false)
  assert.equal(service.release(currentOwner), true)
  assert.equal(unwireCount, 2)
})

test('released source notifications and timer callbacks cannot schedule or read a replacement lifetime', () => {
  const h = harness(snapshotOf([PAGE, CHAT], [1, CHAT_TAB]))
  const oldNotify = [...h.listeners][0]
  const oldTimer = [...h.timers.values()][0].callback
  assert(h.service.release(h.owner))
  for (let i = 0; i < 1000; i++) oldNotify()
  assert.equal(h.timers.size, 0)
  let reads = 0
  h.service.bind({}, { getSnapshot: () => { reads++; return snapshotOf([PAGE, CHAT], [1, CHAT_TAB]) }, subscribe: () => () => {} })
  oldTimer()
  assert.equal(reads, 0)
  assert.equal(h.prefetches.length, 0)
})

test('same-owner rebind does not let an old extraction resolver access the new source', () => {
  const h = harness(snapshotOf([PAGE], [1], () => ({ executeJavaScript: async () => 'old' })))
  const old = h.wire()!
  h.service.bind(h.owner, { getSnapshot: () => snapshotOf([PAGE], [1], () => ({ executeJavaScript: async () => 'new' })),
    subscribe: () => () => {} })
  assert.equal(old.getWebContentsById(1), null)
  assert.equal(old.getCurrentState?.(1), null)
})

test('late subscription cleanup and failed binding cannot retain extraction or prefetch work', () => {
  let unwired = 0, unsubscribed = 0, timers = 0
  const owner = {}
  const service = new RendererContentFetchService({ prefetchHint() {},
    wire: () => () => { unwired++ }, setTimer: () => { timers++; return 1 }, clearTimer() {} })
  service.bind(owner, { getSnapshot: () => snapshotOf([PAGE], [1]), subscribe() {
    service.release(owner)
    return () => { unsubscribed++ }
  } })
  assert.equal(unwired, 1)
  assert.equal(unsubscribed, 1)
  assert.equal(timers, 0)
  const failure = new Error('subscription failed')
  assert.throws(() => service.bind(owner, { getSnapshot: () => snapshotOf([PAGE], [1]), subscribe() { throw failure } }),
    error => error === failure)
  assert.equal(unwired, 2)
  assert.equal(service.release(owner), false)
})

test('split prefetch resolves visible identities in one bounded scan, preserving pane order', () => {
  for (const count of [1, 30, 40, 70, 200, 500]) {
    let reads = 0
    const tabs = Array.from({ length: count }, (_, i) => ({
      get tabId() { reads++; return i + 1 },
      url: i === count - 1 ? CHAT_URL : `https://page-${i + 1}.test/`,
    })) as NativeBrowserShellTabsSourceSnapshot['tabs']
    const visible = Array.from({ length: count }, (_, i) => count - i)
    const snapshot = { activeTabId: count, tabs,
      tabSlots: [{ active: true, leaves: visible.map(tabId => ({ tabId })) }] } as unknown as NativeBrowserShellTabsSourceSnapshot
    assert.deepEqual(prefetchCandidates(snapshot).map(tab => tab.tabId), visible.slice(1))
    assert(reads <= count * 2, `${count} tabs required ${reads} identity reads`)
  }
})

test('an obsolete timer cannot publish or clear a newer timer on the same binding', () => {
  const h = harness(snapshotOf([PAGE, CHAT], [1, CHAT_TAB]))
  const old = [...h.timers.values()][0].callback
  h.update(snapshotOf([{ ...PAGE, title: 'Updated' }, CHAT], [1, CHAT_TAB]))
  old()
  assert.equal(h.prefetches.length, 0)
  assert.equal(h.timers.size, 1)
  h.settle()
  assert.equal(h.prefetches.length, 1)
})

test('cleanup releases every handle despite errors and retains a reentrant replacement owner', () => {
  const owner = {}, replacement = {}, callbacks: WireContentFetchOptions[] = []
  let unsubscribed = 0, unwired = 0, failClear = true
  const failure = new Error('timer cleanup failed')
  const service = new RendererContentFetchService({ prefetchHint() {},
    wire(options) { callbacks.push(options); return () => { unwired++ } },
    setTimer: () => 1,
    clearTimer() { if (failClear) { failClear = false; throw failure } },
  })
  const next = { getSnapshot: () => snapshotOf([PAGE], [1]), subscribe: () => () => { unsubscribed++ } }
  service.bind(owner, { getSnapshot: next.getSnapshot, subscribe: () => () => {
    unsubscribed++
    service.bind(replacement, next)
  } })
  assert.throws(() => service.release(owner), error => error === failure)
  assert.equal(unsubscribed, 1)
  assert.equal(unwired, 1)
  assert.equal(callbacks[0].getCurrentState?.(1), null)
  assert.deepEqual(callbacks[1].getCurrentState?.(1), { url: PAGE.url, title: PAGE.title })
  assert.equal(service.release(replacement), true)
  assert.equal(unsubscribed, 2)
  assert.equal(unwired, 2)
})

test('release during a prefetch hint prevents remaining hints from a stale snapshot', () => {
  const owner = {}, hints: string[] = []
  let tick!: () => void
  const service = new RendererContentFetchService({
    prefetchHint(request) { hints.push(request.tabId); service.release(owner) },
    wire: () => () => {}, setTimer(callback) { tick = callback; return 1 }, clearTimer() {},
  })
  service.bind(owner, { getSnapshot: () => snapshotOf([PAGE, { ...PAGE, tabId: 2 }, CHAT], [1, 2, CHAT_TAB]),
    subscribe: () => () => {} })
  tick()
  assert.deepEqual(hints, ['tab:1'])
})
