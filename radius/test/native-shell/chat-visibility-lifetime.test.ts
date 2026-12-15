import assert from 'node:assert/strict'
import test from 'node:test'
import { RendererChatPageVisibilityService } from '../../src/renderer/features/tabs/runtime/renderer-chat-page-visibility-service'
import type { NativeBrowserShellTabsSourceSnapshot } from '../../src/renderer/features/native-shell/native-browser-shell-tabs-source'

function fixture(count = 2) {
  const calls = { reads: 0, handles: 0, findVisits: 0, splitVisits: 0, sourceReleased: 0, readyReleased: 0 }
  const sent: Array<{ tabId: number; active: boolean; inSplitPane: boolean }> = []
  const listeners: Array<() => void> = [], readyListeners: Array<(request: { browserTabId: number }) => void> = []
  const timers: Array<() => void> = [], cancelled: unknown[] = []
  const hooks: Record<string, (() => void) | undefined> = {}
  let activeTabId = 1
  const contents = Array.from({ length: count }, (_, index) => ({
    id: index + 1, url: 'radius://chat/', loading: false,
    internalPages: {
      send(_channel: string, payload: unknown) {
        hooks.send?.()
        sent.push({ tabId: index + 1, ...payload as { active: boolean; inSplitPane: boolean } })
        hooks.afterSend?.()
      },
      whenReady: undefined as undefined | (() => Promise<unknown>),
    },
  }))
  const tabs = contents.map(wc => ({ tabId: wc.id, url: wc.url, loading: false }))
  const find = tabs.find.bind(tabs)
  tabs.find = (predicate, thisArg) => find((value, index, values) => {
    calls.findVisits++
    return predicate.call(thisArg, value, index, values)
  })
  const snapshot = {
    get activeTabId() { return activeTabId }, tabs,
    tabSlots: tabs.map(tab => ({ get split() { calls.splitVisits++; return tab.tabId === 1 }, leaves: [{ tabId: tab.tabId }] })),
    getWebContentsById(id: number) { calls.handles++; hooks.handle?.(); return contents[id - 1] ?? null },
  } as unknown as NativeBrowserShellTabsSourceSnapshot
  const source = {
    getSnapshot() { calls.reads++; hooks.read?.(); return { ...snapshot, activeTabId } },
    subscribe(listener: () => void) {
      listeners.push(listener); hooks.subscribe?.()
      return () => { calls.sourceReleased++; hooks.sourceRelease?.() }
    },
  }
  const owner = {}
  const service = new RendererChatPageVisibilityService({
    available: () => true,
    subscribeReady(listener) {
      readyListeners.push(listener); hooks.readySubscribe?.()
      return () => { calls.readyReleased++; hooks.readyRelease?.() }
    },
  }, {
    schedule(callback) {
      timers.push(callback); hooks.schedule?.()
      return callback as unknown as ReturnType<typeof setTimeout>
    },
    cancel(timer) { cancelled.push(timer); hooks.cancel?.() },
  })
  return { service, owner, source, snapshot, contents, calls, sent, listeners, readyListeners, timers, cancelled, hooks,
    setActive(id: number) { activeTabId = id },
    resetCounts() { calls.reads = calls.handles = calls.findVisits = calls.splitVisits = 0 },
  }
}

for (const count of [1, 30, 70, 500]) {
  test(`${count} loaded chat tabs use one snapshot and one linear split/handle pass per refresh`, () => {
    const f = fixture(count)
    f.service.bind(f.owner, f.source)
    assert.equal(f.sent.length, count)
    assert.equal(f.calls.reads, 1)
    assert.equal(f.calls.handles, count)
    assert.equal(f.calls.findVisits, 0)
    assert.equal(f.calls.splitVisits, count)
    assert.equal(f.sent[0].inSplitPane, true)
    assert.ok(f.sent.slice(1).every(payload => payload.inSplitPane === false))
    f.resetCounts()
    f.listeners[0]()
    assert.equal(f.sent.length, count, 'Unchanged visibility does not send another message')
    assert.deepEqual({ reads: f.calls.reads, handles: f.calls.handles, findVisits: f.calls.findVisits,
      splitVisits: f.calls.splitVisits }, { reads: 1, handles: count, findVisits: 0, splitVisits: count })
    f.service.release(f.owner)
  })
}

test('1,000 retired source and ready callbacks do no work against a replacement owner', () => {
  const f = fixture(500)
  f.service.bind(f.owner, f.source)
  const sourceCallback = f.listeners[0], readyCallback = f.readyListeners[0]
  f.service.release(f.owner)
  const replacement = {}
  f.service.bind(replacement, f.source)
  const sent = f.sent.length, timers = f.timers.length
  f.resetCounts()
  for (let index = 0; index < 1000; index++) { sourceCallback(); readyCallback({ browserTabId: 1 }) }
  assert.equal(f.calls.reads, 0)
  assert.equal(f.calls.handles, 0)
  assert.equal(f.sent.length, sent)
  assert.equal(f.timers.length, timers)
  f.service.release(replacement)
})

for (const boundary of ['subscribe', 'readySubscribe']) {
  test(`a release inside ${boundary} retires the late subscription handle`, () => {
    const f = fixture()
    f.hooks[boundary] = () => { f.service.release(f.owner) }
    f.service.bind(f.owner, f.source)
    assert.equal(f.calls.sourceReleased, 1)
    assert.equal(f.calls.readyReleased, boundary === 'subscribe' ? 0 : 1)
    assert.equal(f.calls.reads, 0)
    assert.equal(f.service.release(f.owner), false)
  })
}

for (const boundary of ['read', 'handle']) {
  test(`release during a native ${boundary} cannot publish old visibility`, () => {
    const f = fixture()
    f.hooks[boundary] = () => { f.service.release(f.owner) }
    f.service.bind(f.owner, f.source)
    assert.equal(f.sent.length, 0)
    assert.equal(f.calls.sourceReleased, 1)
    assert.equal(f.calls.readyReleased, 1)
    assert.equal(f.calls.handles, boundary === 'handle' ? 1 : 0)
  })
}

test('release during a visibility send prevents remaining tabs and readiness work', () => {
  const f = fixture()
  let readiness = 0
  for (const wc of f.contents) wc.internalPages.whenReady = () => { readiness++; return new Promise(() => {}) }
  f.hooks.send = () => { f.service.release(f.owner) }
  f.service.bind(f.owner, f.source)
  assert.equal(f.sent.length, 1)
  assert.equal(readiness, 0)
})

test('cleanup failure releases every subscription and timer before propagating the first error', () => {
  const f = fixture(), failure = new Error('source unsubscribe failed')
  f.service.bind(f.owner, f.source)
  f.readyListeners[0]({ browserTabId: 1 })
  f.hooks.sourceRelease = () => { throw failure }
  assert.throws(() => f.service.release(f.owner), error => error === failure)
  assert.equal(f.calls.readyReleased, 1)
  assert.deepEqual(f.cancelled, f.timers)
  f.resetCounts()
  f.listeners[0]()
  f.readyListeners[0]({ browserTabId: 1 })
  for (const timer of f.timers) timer()
  assert.equal(f.calls.reads, 0)
  assert.equal(f.service.release(f.owner), false)
})

test('a binding installed by old cleanup survives an older outer bind request', () => {
  const f = fixture(), replacement = {}, superseded = {}
  f.service.bind(f.owner, f.source)
  f.hooks.sourceRelease = () => {
    f.hooks.sourceRelease = undefined
    f.service.bind(replacement, f.source)
  }
  f.service.bind(superseded, f.source)
  assert.equal(f.service.release(superseded), false)
  assert.equal(f.service.release(replacement), true)
  assert.equal(f.calls.sourceReleased, 2)
  assert.equal(f.calls.readyReleased, 2)
})

test('an old readiness promise cannot send into a new binding of the same WebContents', async () => {
  const f = fixture(1), finishes: Array<() => void> = []
  f.contents[0].internalPages.whenReady = () => new Promise<void>(resolve => { finishes.push(resolve) })
  f.service.bind(f.owner, f.source)
  f.service.release(f.owner)
  const replacement = {}
  f.service.bind(replacement, f.source)
  const sent = f.sent.length
  finishes[0](); await Promise.resolve()
  assert.equal(f.sent.length, sent)
  assert.equal(f.timers.length, 0)
  finishes[1](); await Promise.resolve()
  assert.equal(f.sent.length, sent + 1)
  assert.equal(f.timers.length, 1)
  f.service.release(replacement)
})

test('a timer returned after reentrant release is cancelled, never retained', () => {
  const f = fixture(1)
  f.service.bind(f.owner, f.source)
  f.hooks.schedule = () => { f.service.release(f.owner) }
  f.readyListeners[0]({ browserTabId: 1 })
  assert.deepEqual(f.cancelled, f.timers)
  f.resetCounts()
  f.timers[0]()
  assert.equal(f.calls.reads, 0)
})

test('a failed visibility send stays retryable instead of caching undelivered state', () => {
  const f = fixture(1)
  f.service.bind(f.owner, f.source)
  f.setActive(0)
  const failure = new Error('send failed')
  f.hooks.send = () => { throw failure }
  assert.throws(() => f.listeners[0](), error => error === failure)
  f.hooks.send = undefined
  f.listeners[0]()
  assert.equal(f.sent.at(-1)?.active, false)
  f.service.release(f.owner)
})

test('a newer synchronous native refresh supersedes the remainder of an older projection', () => {
  const f = fixture(2)
  f.service.bind(f.owner, f.source)
  f.setActive(2)
  f.hooks.afterSend = () => {
    f.hooks.afterSend = undefined
    f.setActive(1)
    f.listeners[0]()
  }
  f.listeners[0]()
  const latest = new Map(f.sent.map(payload => [payload.tabId, payload]))
  assert.equal(latest.get(1)?.active, true)
  assert.equal(latest.get(2)?.active, false)
  f.service.release(f.owner)
})

test('failed startup retires installed callbacks while preserving the startup error', () => {
  const f = fixture(), failure = new Error('initial visibility failed')
  f.hooks.send = () => { throw failure }
  f.hooks.sourceRelease = () => { throw new Error('cleanup failed') }
  assert.throws(() => f.service.bind(f.owner, f.source), error => error === failure)
  assert.equal(f.calls.sourceReleased, 1)
  assert.equal(f.calls.readyReleased, 1)
  f.resetCounts()
  f.listeners[0]()
  f.readyListeners[0]({ browserTabId: 1 })
  assert.equal(f.calls.reads, 0)
  assert.equal(f.service.release(f.owner), false)
})
