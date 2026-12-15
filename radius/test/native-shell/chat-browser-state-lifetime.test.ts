import assert from 'node:assert/strict'
import test from 'node:test'
import { RendererChatBrowserStateService } from '../../src/renderer/features/tabs/runtime/renderer-chat-browser-state-service'
import type { NativeBrowserShellTabsSourceSnapshot } from '../../src/renderer/features/native-shell/native-browser-shell-tabs-source'

function fixture() {
  const events: string[] = [], callbacks: Record<string, Array<() => void>> = { source: [], profiles: [], favicons: [] }
  const hooks: Record<string, (() => void) | undefined> = {}
  const destroyed = new Map<number, () => void>(), active: unknown[] = [], tabs: unknown[] = []
  let activeTabId = 1
  const emit = (event: string) => { events.push(event); hooks[event]?.() }
  const subscribe = (kind: string, callback: () => void) => {
    callbacks[kind].push(callback)
    emit(`${kind}-subscribe`)
    return () => emit(`${kind}-release`)
  }
  const snapshot = () => ({ activeTabId,
    tabs: [1, 2].map(tabId => ({ tabId, title: `Tab ${tabId}`, url: 'https://example.test/', favicons: [], active: tabId === activeTabId })),
    tabSlots: [], splitLayout: { focusedCellId: null },
  } as unknown as NativeBrowserShellTabsSourceSnapshot)
  const source = {
    getSnapshot() { emit('source-read'); return snapshot() },
    subscribe: (callback: () => void) => subscribe('source', callback),
  }
  // A fourth dependency makes subscription acquisition/cleanup observable;
  // the default service still uses the real shared favicon-cache subscription.
  const service = new RendererChatBrowserStateService({
    getSnapshot() { emit('profile-read'); return { currentProfile: { id: 'profile' } } },
    subscribe: (callback: () => void) => subscribe('profiles', callback),
  } as ConstructorParameters<typeof RendererChatBrowserStateService>[0], {
    removeBrowserTab(id) { emit(`destroy-${id}`); return true },
    syncBrowserTabs(value) { tabs.push(value); emit('sync'); return true },
    setActiveBrowserViewContext() { emit('view'); return true },
    setActiveBrowserTabContext(value) { active.push(value); emit('active'); return true },
  }, {
    registerTabDestroyedCleanup(id, _key, callback) { destroyed.set(id, callback); emit(`register-${id}`) },
    setWindowTitle() { emit('title') },
  }, callback => subscribe('favicons', callback))
  return { service, source, callbacks, hooks, events, destroyed, active, tabs,
    setActive(id: number) { activeTabId = id },
  }
}

test('1,000 retired source/profile/cache callback groups do no work against a replacement binding', () => {
  const f = fixture(), original = {}, replacement = {}
  f.service.bind(original, f.source)
  const old = Object.values(f.callbacks).map(list => list[0]).filter(Boolean)
  f.service.release(original)
  f.service.bind(replacement, f.source)
  f.events.length = 0
  for (let index = 0; index < 1000; index++) for (const callback of old) callback()
  assert.deepEqual(f.events, [])
  f.service.release(replacement)
})

for (const boundary of ['source-read', 'sync', 'register-1', 'title', 'view', 'profile-read']) {
  test(`release during ${boundary} stops the remaining browser-context publication`, () => {
    const f = fixture(), owner = {}
    f.hooks[boundary] = () => { f.service.release(owner); f.events.push('released') }
    f.service.bind(owner, f.source)
    assert.equal(f.events.at(-1), 'released')
    assert.equal(f.events.filter(event => event === 'source-release').length, 1)
    assert.equal(f.events.filter(event => event === 'profiles-release').length, 1)
  })
}

for (const kind of ['source', 'profiles', 'favicons']) {
  test(`reentrant release during ${kind} subscription closes its late handle`, () => {
    const f = fixture(), owner = {}
    f.hooks[`${kind}-subscribe`] = () => { f.service.release(owner) }
    f.service.bind(owner, f.source)
    assert.equal(f.events.filter(event => event === `${kind}-release`).length, 1)
    assert.equal(f.events.includes('source-read'), false)
    assert.equal(f.service.release(owner), false)
  })
}

test('cleanup attempts source/profile/favicon releases despite failures and fences callbacks before cleanup', () => {
  const f = fixture(), owner = {}, failure = new Error('source cleanup failed')
  f.service.bind(owner, f.source)
  f.hooks['source-release'] = () => {
    for (const callbacks of Object.values(f.callbacks)) callbacks[0]?.()
    throw failure
  }
  f.hooks['profiles-release'] = () => { throw new Error('profile cleanup failed') }
  f.events.length = 0
  assert.throws(() => f.service.release(owner), error => error === failure)
  assert.deepEqual(f.events, ['source-release', 'profiles-release', 'favicons-release'])
  assert.equal(f.service.release(owner), false)
})

test('a newer binding installed during cleanup supersedes the older bind request', () => {
  const f = fixture(), first = {}, superseded = {}, newest = {}
  f.service.bind(first, f.source)
  f.hooks['source-release'] = () => {
    f.hooks['source-release'] = undefined
    f.service.bind(newest, f.source)
  }
  f.service.bind(superseded, f.source)
  assert.equal(f.service.release(superseded), false)
  assert.equal(f.service.release(newest), true)
  assert.equal(f.events.filter(event => event === 'source-release').length, 2)
  assert.equal(f.events.filter(event => event === 'profiles-release').length, 2)
  assert.equal(f.events.filter(event => event === 'favicons-release').length, 2)
})

test('newer synchronous source publication supersedes the remaining old active context', () => {
  const f = fixture(), owner = {}
  f.service.bind(owner, f.source)
  f.setActive(2)
  f.hooks.sync = () => {
    f.hooks.sync = undefined
    f.setActive(1)
    f.callbacks.source[0]()
  }
  f.callbacks.source[0]()
  assert.equal((f.active.at(-1) as { browserTabId: number }).browserTabId, 1)
  assert.ok((f.tabs.at(-1) as Array<{ tabId: number; active: boolean }>).find(tab => tab.tabId === 1)?.active)
  f.service.release(owner)
})

test('startup failure releases every installed observer without replacing the primary error', () => {
  const f = fixture(), owner = {}, failure = new Error('initial context failed')
  f.hooks.sync = () => { throw failure }
  f.hooks['source-release'] = () => { throw new Error('cleanup failed') }
  assert.throws(() => f.service.bind(owner, f.source), error => error === failure)
  assert.equal(f.events.filter(event => event === 'source-release').length, 1)
  assert.equal(f.events.filter(event => event === 'profiles-release').length, 1)
  assert.equal(f.events.filter(event => event === 'favicons-release').length, 1)
  f.events.length = 0
  for (const callbacks of Object.values(f.callbacks)) callbacks[0]?.()
  assert.deepEqual(f.events, [])
  assert.equal(f.service.release(owner), false)
})

test('native tab-destruction cleanup keeps tab lifetime rather than projection lifetime', () => {
  const f = fixture(), owner = {}
  f.service.bind(owner, f.source)
  const cleanup = f.destroyed.get(2)
  assert.ok(cleanup)
  f.service.release(owner)
  f.events.length = 0
  cleanup()
  assert.deepEqual(f.events, ['destroy-2'])
})

for (const boundary of ['source-subscribe', 'profiles-subscribe', 'favicons-subscribe', 'source-read', 'sync', 'register-1', 'title', 'view', 'profile-read']) {
  test(`replacement during ${boundary} owns the remaining subscriptions and context`, () => {
    const f = fixture(), original = {}, replacement = {}
    f.hooks[boundary] = () => {
      f.hooks[boundary] = undefined
      f.setActive(2)
      f.service.bind(replacement, f.source)
    }
    f.service.bind(original, f.source)
    assert.equal(f.service.release(original), false)
    assert.equal((f.active.at(-1) as { browserTabId: number }).browserTabId, 2)
    f.events.length = 0
    f.callbacks.source[0]()
    assert.deepEqual(f.events, [])
    f.callbacks.source.at(-1)!()
    assert.ok(f.events.includes('active'))
    assert.equal(f.service.release(replacement), true)
  })
}

test('synchronous initial subscription publication retains exactly one subscription per source', () => {
  const f = fixture(), owner = {}
  for (const kind of Object.keys(f.callbacks)) {
    f.hooks[`${kind}-subscribe`] = () => f.callbacks[kind].at(-1)!()
  }
  f.service.bind(owner, f.source)
  for (const kind of Object.keys(f.callbacks)) assert.equal(f.callbacks[kind].length, 1)
  assert.equal((f.active.at(-1) as { browserTabId: number }).browserTabId, 1)
  f.service.release(owner)
  for (const kind of Object.keys(f.callbacks)) {
    assert.equal(f.events.filter(event => event === `${kind}-release`).length, 1)
  }
})

test('repeated binding retains one set of subscriptions and still refreshes live profile/context state', () => {
  const f = fixture(), owner = {}
  f.service.bind(owner, f.source)
  f.setActive(2)
  f.service.bind(owner, f.source)
  for (const kind of Object.keys(f.callbacks)) assert.equal(f.callbacks[kind].length, 1)
  assert.equal((f.active.at(-1) as { browserTabId: number }).browserTabId, 2)
  f.service.release(owner)
})
