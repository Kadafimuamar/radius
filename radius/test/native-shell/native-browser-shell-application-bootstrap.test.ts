import assert from 'node:assert/strict'
import test from 'node:test'

import {
  NativeBrowserShellApplicationBootstrap,
} from '../../src/renderer/features/native-shell/native-browser-shell-application-bootstrap.ts'
import {
  NativeBrowserShellTabsBridgeStore,
} from '../../src/renderer/features/native-shell/native-browser-shell-tabs-bridge.ts'
import { RendererNativeBrowserShellModeStore } from '../../src/renderer/features/native-shell/native-browser-shell-mode.ts'
import type { NativeBrowserShellTabsSource } from '../../src/renderer/features/native-shell/native-browser-shell-tabs-source.ts'

function lifecycleFixture() {
  const bridge = new NativeBrowserShellTabsBridgeStore(), mode = new RendererNativeBrowserShellModeStore()
  mode.configure({ isStandaloneWindow: false, platform: 'darwin' })
  const source = {} as NativeBrowserShellTabsSource
  const events: string[] = [], callbacks: Array<() => void> = []
  let onUpdate: (name: string) => void = () => {}, onStop: (name: string) => void = () => {}
  const service = (name: string) => ({
    stop: () => { events.push(`${name}:stop`); onStop(name) },
    update: () => { events.push(`${name}:update`); onUpdate(name) },
  })
  const subscribe = bridge.subscribe.bind(bridge)
  bridge.subscribe = callback => { callbacks.push(callback); return subscribe(callback) }
  const create = () => new NativeBrowserShellApplicationBootstrap(bridge, mode,
    service('application'), service('zoom'), service('browser'), service('tab'), service('product'))
  return { bridge, mode, source, events, callbacks, create,
    update: (callback: typeof onUpdate) => { onUpdate = callback },
    stop: (callback: typeof onStop) => { onStop = callback } }
}

test('disposed application bootstrap ignores late callbacks and cleans up only once', () => {
  const f = lifecycleFixture(), bootstrap = f.create()
  f.bridge.publish({ source: f.source })
  bootstrap.dispose()
  const stopped = f.events.slice()
  for (let i = 0; i < 1000; i++) f.callbacks[0]()
  bootstrap.dispose()
  assert.deepEqual(f.events, stopped)
})

test('disposal during an application update prevents later shortcut restarts', () => {
  const f = lifecycleFixture(), bootstrap = f.create()
  f.events.length = 0
  f.update(name => { if (name === 'application') bootstrap.dispose() })
  f.bridge.publish({ source: f.source })
  assert.deepEqual(f.events.filter(event => event.endsWith(':update')), ['application:update'])
})

test('a reentrant native policy failure cannot be followed by stale shortcut updates', () => {
  const f = lifecycleFixture(), bootstrap = f.create()
  f.events.length = 0
  f.update(name => { if (name === 'application') f.mode.reportUnavailable('lost native controller') })
  f.bridge.publish({ source: f.source })
  assert.deepEqual(f.events.filter(event => event.endsWith(':update')), ['application:update'])
  assert.equal(f.events.at(-1), 'application:stop')
  bootstrap.dispose()
})

test('partially constructed application bootstrap releases subscriptions after an initial update failure', () => {
  const f = lifecycleFixture(), failure = new Error('initial update failed')
  let bridgeCleanups = 0, modeCleanups = 0
  f.bridge.subscribe = callback => { f.callbacks.push(callback); return () => { bridgeCleanups++ } }
  f.mode.subscribe = () => () => { modeCleanups++ }
  f.bridge.publish({ source: f.source })
  f.update(() => { throw failure })
  assert.throws(() => f.create(), error => error === failure)
  assert.equal(bridgeCleanups, 1)
  assert.equal(modeCleanups, 1)
  const stopped = f.events.slice()
  f.callbacks[0]()
  assert.deepEqual(f.events, stopped)
})

test('unchanged effective bindings do not update five controllers again', () => {
  const f = lifecycleFixture(), bootstrap = f.create()
  f.bridge.publish({ source: f.source })
  f.events.length = 0
  for (let i = 0; i < 1000; i++) f.callbacks[0]()
  f.mode.configure({ isStandaloneWindow: false, platform: 'darwin', nativeShellPreference: 'native' })
  assert.deepEqual(f.events, [], 'Preference reason alone does not change the applied binding')
  f.mode.configure({ isStandaloneWindow: false, platform: 'darwin', nativeShellPreference: 'native', nativeSplitControlPreference: '0' })
  assert.equal(f.events.filter(event => event.endsWith(':update')).length, 5)
  bootstrap.dispose()
})

test('a reentrant source replacement owns the remaining controller updates', () => {
  const f = lifecycleFixture(), bootstrap = f.create()
  const replacement = {} as NativeBrowserShellTabsSource
  let replaced = false
  f.events.length = 0
  f.update(name => {
    if (name === 'application' && !replaced) { replaced = true; f.bridge.publish({ source: replacement }) }
  })
  f.bridge.publish({ source: f.source })
  assert.deepEqual(f.events, ['application:update', 'application:update', 'browser:update', 'tab:update', 'product:update', 'zoom:update'])
  assert.equal(f.bridge.getSnapshot()?.source, replacement)
  bootstrap.dispose()
})

test('reentrant source activation interrupts an obsolete stop sequence', () => {
  const f = lifecycleFixture(), bootstrap = f.create()
  f.bridge.publish({ source: f.source })
  f.events.length = 0
  let replaced = false
  f.stop(name => {
    if (name === 'browser' && !replaced) { replaced = true; f.bridge.publish({ source: {} as NativeBrowserShellTabsSource }) }
  })
  f.bridge.clear()
  assert.deepEqual(f.events, ['browser:stop', 'application:update', 'browser:update', 'tab:update', 'product:update', 'zoom:update'])
  bootstrap.dispose()
})

test('throwing application cleanup still releases every service and cannot be repeated', () => {
  const f = lifecycleFixture(), bootstrap = f.create(), failure = new Error('stop failed')
  f.bridge.publish({ source: f.source })
  f.events.length = 0
  f.stop(name => { if (name === 'browser') throw failure })
  assert.throws(() => bootstrap.dispose(), error => error === failure)
  assert.deepEqual(f.events, ['browser:stop', 'tab:stop', 'product:stop', 'zoom:stop', 'application:stop'])
  bootstrap.dispose()
  f.callbacks[0]()
  assert.equal(f.events.length, 5)
})

test('failed controller updates are not memoized as a completed binding', () => {
  const f = lifecycleFixture(), bootstrap = f.create(), failure = new Error('update failed')
  f.update(() => { throw failure })
  assert.throws(() => f.bridge.publish({ source: f.source }), error => error === failure)
  f.update(() => {})
  f.events.length = 0
  f.callbacks[0]()
  assert.deepEqual(f.events, ['application:update', 'browser:update', 'tab:update', 'product:update', 'zoom:update'])
  bootstrap.dispose()
})

test('application bootstrap reconciles policy with source identity outside React', () => {
  const bridge = new NativeBrowserShellTabsBridgeStore()
  const mode = new RendererNativeBrowserShellModeStore()
  mode.configure({
    isStandaloneWindow: false,
    nativeSplitControlPreference: '1',
    platform: 'darwin',
  })
  const updates: NativeBrowserShellTabsSource[] = []
  const zoomUpdates: NativeBrowserShellTabsSource[] = []
  let stops = 0
  let zoomStops = 0
  let browserShortcutUpdates = 0
  let browserShortcutStops = 0
  let tabShortcutUpdates = 0
  let tabShortcutStops = 0
  let productShortcutUpdates = 0
  let productShortcutStops = 0
  const bootstrap = new NativeBrowserShellApplicationBootstrap(bridge, mode, {
    stop: () => { stops += 1 },
    update: (binding) => { updates.push(binding.tabsSource) },
  }, {
    stop: () => { zoomStops += 1 },
    update: (source) => { zoomUpdates.push(source as NativeBrowserShellTabsSource) },
  }, {
    stop: () => { browserShortcutStops += 1 },
    update: () => { browserShortcutUpdates += 1 },
  }, {
    stop: () => { tabShortcutStops += 1 },
    update: () => { tabShortcutUpdates += 1 },
  }, {
    stop: () => { productShortcutStops += 1 },
    update: () => { productShortcutUpdates += 1 },
  })
  const source = {} as NativeBrowserShellTabsSource
  const replacement = {} as NativeBrowserShellTabsSource
  assert.equal(updates.length, 0)
  assert.equal(stops, 1)
  assert.equal(zoomStops, 1)
  assert.equal(browserShortcutStops, 1)
  assert.equal(tabShortcutStops, 1)
  assert.equal(productShortcutStops, 1)

  bridge.publish({ source })
  assert.deepEqual(updates, [source])
  assert.deepEqual(zoomUpdates, [source])
  assert.equal(browserShortcutUpdates, 1)
  assert.equal(tabShortcutUpdates, 1)
  assert.equal(productShortcutUpdates, 1)
  assert.equal(stops, 1)

  bridge.publish({ source: replacement })
  assert.deepEqual(updates, [source, replacement])
  assert.deepEqual(zoomUpdates, [source, replacement])
  assert.equal(browserShortcutUpdates, 2)
  assert.equal(tabShortcutUpdates, 2)
  assert.equal(productShortcutUpdates, 2)

  bridge.clear(replacement)
  assert.equal(stops, 2)
  assert.equal(zoomStops, 2)
  assert.equal(browserShortcutStops, 2)
  assert.equal(tabShortcutStops, 2)
  assert.equal(productShortcutStops, 2)

  bootstrap.dispose()
  assert.equal(stops, 3)
  assert.equal(zoomStops, 3)
  assert.equal(browserShortcutStops, 3)
  assert.equal(tabShortcutStops, 3)
  assert.equal(productShortcutStops, 3)
})

test('application bootstrap stops the controller when native policy becomes unavailable', () => {
  const bridge = new NativeBrowserShellTabsBridgeStore()
  const mode = new RendererNativeBrowserShellModeStore()
  mode.configure({ isStandaloneWindow: false, platform: 'darwin' })
  const source = {} as NativeBrowserShellTabsSource
  bridge.publish({ source })
  let updates = 0
  let stops = 0
  let zoomUpdates = 0
  let zoomStops = 0
  let browserShortcutUpdates = 0
  let browserShortcutStops = 0
  let tabShortcutUpdates = 0
  let tabShortcutStops = 0
  let productShortcutUpdates = 0
  let productShortcutStops = 0
  const bootstrap = new NativeBrowserShellApplicationBootstrap(bridge, mode, {
    stop: () => { stops += 1 },
    update: () => { updates += 1 },
  }, {
    stop: () => { zoomStops += 1 },
    update: () => { zoomUpdates += 1 },
  }, {
    stop: () => { browserShortcutStops += 1 },
    update: () => { browserShortcutUpdates += 1 },
  }, {
    stop: () => { tabShortcutStops += 1 },
    update: () => { tabShortcutUpdates += 1 },
  }, {
    stop: () => { productShortcutStops += 1 },
    update: () => { productShortcutUpdates += 1 },
  })
  assert.equal(updates, 1)
  assert.equal(zoomUpdates, 1)
  assert.equal(browserShortcutUpdates, 1)
  assert.equal(tabShortcutUpdates, 1)
  assert.equal(productShortcutUpdates, 1)
  mode.reportUnavailable('native addon missing')
  assert.equal(stops, 1)
  assert.equal(zoomStops, 1)
  assert.equal(browserShortcutStops, 1)
  assert.equal(tabShortcutStops, 1)
  assert.equal(productShortcutStops, 1)

  bootstrap.dispose()
  assert.equal(stops, 2)
  assert.equal(zoomStops, 2)
  assert.equal(browserShortcutStops, 2)
  assert.equal(tabShortcutStops, 2)
  assert.equal(productShortcutStops, 2)
})
