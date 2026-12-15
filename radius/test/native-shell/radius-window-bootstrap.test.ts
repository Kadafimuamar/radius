import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import type { RadiusWindowBootstrap } from '../../src/renderer/browser-runtime/radius-window-bootstrap'

const executable = ts.transpileModule(readFileSync(new URL('../../src/renderer/browser-runtime/radius-window-bootstrap.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

function fixture(options: { mainOwned?: boolean; alreadyHandedOff?: boolean; synchronousHandoff?: boolean;
  cleanupThrowsAt?: number; detachThrows?: boolean; providerCleanupThrows?: boolean;
  subscribeThrowsAt?: number; authStartThrows?: boolean; unloadDuringProviderStart?: boolean;
  reenterDispose?: boolean; providerBusy?: boolean } = {}) {
  const listeners = Array.from({ length: 5 }, () => new Set<() => void>())
  const reads = [0, 0, 0, 0, 0], subscriptions = [0, 0, 0, 0, 0], removals = [0, 0, 0, 0, 0]
  let bridge: object | null = options.alreadyHandedOff ? {} : null
  let authenticated = true, mode = 'native'
  const events: string[] = []
  const unload = new Set<() => void>()
  let context!: (value: { mode: string }) => void
  const contextPromise = new Promise<{ mode: string }>(resolve => { context = resolve })
  let flush!: (shown: boolean) => void
  const flushPromise = new Promise<boolean>(resolve => { flush = resolve })
  const snapshots = [() => bridge, () => ({ session: { authenticated } }),
    () => ({ currentProfile: { name: 'Profile', partition: 'profile-a' } }),
    () => ({ resolvedTheme: 'light' }), () => ({ mode })]
  const stores = snapshots.map((snapshot, index) => ({
    getSnapshot() { reads[index]++; return snapshot() },
    subscribe(listener: () => void) {
      if (options.subscribeThrowsAt === index) throw new Error('subscribe failed')
      subscriptions[index]++; listeners[index].add(listener)
      if (options.synchronousHandoff && index === 0) { bridge = {}; listener() }
      return () => {
        removals[index]++; listeners[index].delete(listener)
        if (options.cleanupThrowsAt === index) throw new Error('unsubscribe failed')
      }
    },
    start: () => { events.push('auth-start'); if (options.authStartThrows) throw new Error('auth failed') },
    configure: () => events.push('configure'), reportUnavailable() {},
  }))
  class Adapter {
    constructor() { events.push('construct') }
    start() { events.push('start') }
    detach() { events.push('detach'); if (options.detachThrows) throw new Error('detach failed') }
    dispose() {
      events.push('dispose')
      if (options.reenterDispose && events.filter(event => event === 'dispose').length === 1) {
        for (const listener of [...listeners[1]]) listener()
      }
    }
    updatePresentation() { events.push('update') }
    flush() { return flushPromise }
  }
  const modules: Record<string, unknown> = {
    './group-title-provider': { startLocalGroupTitleProvider() {
      events.push('provider-start')
      if (options.unloadDuringProviderStart) for (const listener of [...unload]) listener()
      let paused = false
      return Object.assign(() => { events.push('provider-dispose'); if (options.providerCleanupThrows) throw new Error('provider failed') }, {
        tryPauseForCheckpoint() {
          events.push('provider-pause')
          if (options.providerBusy || paused) return false
          paused = true
          return true
        },
        resumeFromCheckpoint() {
          events.push('provider-resume')
          if (!paused) return false
          paused = false
          return true
        },
      })
    } },
    './appkit-window-adapter': { AppKitWindowAdapter: Adapter },
    '@renderer/features/auth/renderer-auth-session-store': { rendererAuthSessionStore: stores[1] },
    '@renderer/features/profiles/state/renderer-profiles-store': { rendererProfilesStore: stores[2] },
    '@renderer/shared/appearance/renderer-appearance-store': { rendererAppearanceStore: stores[3] },
    '@renderer/shared/appearance/renderer-appearance-application-service': { initializeWindowRendererAppearanceApplication: () => events.push('appearance-start') },
    '@renderer/features/native-shell/native-browser-shell-tabs-bridge': { rendererNativeBrowserShellTabsBridgeStore: stores[0] },
    '@renderer/features/native-shell/native-browser-shell-mode': { rendererNativeBrowserShellModeStore: stores[4] },
    '@renderer/features/native-shell/native-browser-shell-session': { getRendererNativeBrowserShellId: () => 'shell-a', getWindowNativeBrowserShellSessionController: () => ({}) },
    '@shared/profiles/palette': { resolveProfileColor: () => ({ hex: '#123456' }) },
    '@shared/internal-pages/urls': { NEWTAB_URL: 'radius://newtab' },
    '@renderer/features/tabs/runtime/content-web-preferences': { radiusContentWebPreferences: () => ({}) },
  }
  const exports = {} as { startRadiusWindowBootstrap(runtime: object, configuration: object): RadiusWindowBootstrap }
  vm.runInNewContext(executable, {
    exports, console: { warn: () => events.push('warn') },
    require: (name: string) => { assert(name in modules, name); return modules[name] },
    document: { querySelector: () => ({ remove: () => events.push('remove-splash') }) },
    window: {
      browserShell: { getPwaWindowContext: () => contextPromise, platform: { os: 'darwin' },
        getContentViewKeybindingsPreloadPath: () => '/preload', localGroupTitles: {} },
      addEventListener: (name: string, callback: () => void) => { assert.equal(name, 'unload'); unload.add(callback) },
      removeEventListener: (name: string, callback: () => void) => { assert.equal(name, 'unload'); unload.delete(callback) },
    },
  })
  let dispose: RadiusWindowBootstrap = Object.assign(() => {}, {
    tryPauseForCheckpoint: () => false, resumeFromCheckpoint: () => false,
  })
  let startupError: unknown
  try { dispose = exports.startRadiusWindowBootstrap({}, options) }
  catch (error) { startupError = error }
  const emit = (index: number) => { for (const listener of [...listeners[index]]) listener() }
  return { events, reads, subscriptions, removals, listeners, unload, dispose, context, flush, emit, startupError,
    handOff: () => { bridge = {}; emit(0) },
    clearBridge: () => { bridge = null; emit(0) },
    authenticate: (value: boolean) => { authenticated = value; emit(1) },
    setMode: (value: string) => { mode = value; emit(4) } }
}
const settled = () => new Promise<void>(resolve => setImmediate(resolve))

test('compatibility fallback cannot checkpoint a visible application as a service-only host', async () => {
  const f = fixture({ mainOwned: true })
  f.context({ mode: 'browser' }); await settled()
  f.setMode('compatibility')
  assert.equal(f.dispose.tryPauseForCheckpoint(), false)
  assert.equal(f.events.includes('provider-pause'), false, 'refuse before stopping any product owner')
  f.setMode('native')
  assert.equal(f.dispose.tryPauseForCheckpoint(), true)
  assert.equal(f.dispose.resumeFromCheckpoint(), true)
  f.dispose()
})

test('main-owned bootstrap installs no adapter listeners but retains product initialization and naming', async () => {
  const f = fixture({ mainOwned: true })
  assert.deepEqual(f.subscriptions, [0, 0, 0, 0, 0])
  assert(f.events.includes('auth-start') && f.events.includes('appearance-start') && f.events.includes('provider-start'))
  f.context({ mode: 'browser' }); await settled()
  assert(f.events.includes('configure'))
  assert(!f.events.includes('construct'))
  for (let i = 0; i < 100; i++) for (let store = 0; store < 5; store++) f.emit(store)
  assert.deepEqual(f.reads, [0, 0, 0, 0, 0], 'no per-host adapter work on unrelated store changes')
  f.dispose(); f.dispose()
  assert.equal(f.events.filter(event => event === 'provider-dispose').length, 1)
  assert.equal(f.unload.size, 0)
})

test('handoff detaches once and releases every bootstrap listener without stopping transferred chrome', async () => {
  const f = fixture()
  f.context({ mode: 'browser' }); await settled()
  assert.equal(f.events.filter(event => event === 'construct').length, 1)
  assert.deepEqual(f.subscriptions, [1, 1, 1, 1, 1])
  f.handOff()
  assert(f.listeners.every(listeners => listeners.size === 0))
  assert.deepEqual(f.removals, [1, 1, 1, 1, 1])
  const reads = [...f.reads]
  f.clearBridge()
  for (let i = 0; i < 100; i++) for (let store = 0; store < 5; store++) f.emit(store)
  assert.deepEqual(f.reads, reads)
  f.flush(true); await settled()
  assert(!f.events.includes('remove-splash'), 'a detached adapter cannot complete presentation work for its successor')
  f.dispose(); f.dispose()
  assert.equal(f.events.filter(event => event === 'detach').length, 1)
  assert(!f.events.includes('dispose'), 'bootstrap no longer owns the transferred adapter')
  assert.deepEqual(f.removals, [1, 1, 1, 1, 1])
})

test('an already-installed full shell needs no temporary adapter subscriptions', async () => {
  const f = fixture({ alreadyHandedOff: true })
  assert.deepEqual(f.subscriptions, [0, 0, 0, 0, 0])
  f.context({ mode: 'browser' }); await settled()
  assert(f.events.includes('configure'), 'window mode still initializes for the full application')
  assert(!f.events.includes('construct'))
  f.dispose()
})

test('a synchronous handoff during subscribe releases the late-returning cleanup handle', async () => {
  const f = fixture({ synchronousHandoff: true })
  assert(f.listeners.every(listeners => listeners.size === 0))
  assert.deepEqual(f.subscriptions, [1, 0, 0, 0, 0])
  assert.deepEqual(f.removals, [1, 0, 0, 0, 0])
  f.context({ mode: 'browser' }); await settled()
  assert(!f.events.includes('construct'))
  f.dispose()
  assert.deepEqual(f.removals, [1, 0, 0, 0, 0])
})

test('disposing before context or flush settlement prevents late UI work and cleans up once', async () => {
  for (const contextFirst of [false, true]) {
    const f = fixture()
    if (contextFirst) { f.context({ mode: 'browser' }); await settled() }
    for (const listener of [...f.unload]) listener()
    f.dispose()
    f.context({ mode: 'browser' }); f.flush(true); await settled()
    assert.deepEqual(f.removals, [1, 1, 1, 1, 1])
    assert.equal(f.unload.size, 0)
    assert.equal(f.events.filter(event => event === 'dispose').length, contextFirst ? 1 : 0)
    assert(!f.events.includes('remove-splash'))
    assert.equal(f.events.filter(event => event === 'configure').length, contextFirst ? 1 : 0)
  }
})

test('the current lightweight owner still responds to auth, presentation and mode changes', async () => {
  const f = fixture()
  assert(!f.events.includes('construct'), 'context query must finish before presentation')
  f.context({ mode: 'browser' }); await settled()
  f.emit(2); f.emit(3)
  assert.equal(f.events.filter(event => event === 'update').length, 2)
  f.authenticate(false)
  assert.equal(f.events.filter(event => event === 'dispose').length, 1)
  f.authenticate(true)
  assert.equal(f.events.filter(event => event === 'construct').length, 2)
  f.setMode('legacy')
  assert.equal(f.events.filter(event => event === 'dispose').length, 2)
  f.setMode('native')
  assert.equal(f.events.filter(event => event === 'construct').length, 3)
  assert(f.listeners.every(listeners => listeners.size === 1), 'temporary unavailability is not a permanent handoff')
  f.dispose()
  assert.equal(f.events.filter(event => event === 'dispose').length, 3)
  assert(f.listeners.every(listeners => listeners.size === 0))
})

test('dispose releases all listeners and its adapter even when one cleanup throws', async () => {
  const f = fixture({ cleanupThrowsAt: 1 })
  f.context({ mode: 'browser' }); await settled()
  assert.throws(f.dispose, /unsubscribe failed/)
  assert(f.listeners.every(listeners => listeners.size === 0))
  assert.deepEqual(f.removals, [1, 1, 1, 1, 1])
  assert.equal(f.events.filter(event => event === 'dispose').length, 1)
  assert.equal(f.unload.size, 0)
  f.dispose()
  f.flush(true); await settled()
  assert(!f.events.includes('remove-splash'))
})

test('handoff retires subscriptions even when native detach throws', async () => {
  const f = fixture({ detachThrows: true, cleanupThrowsAt: 1 })
  f.context({ mode: 'browser' }); await settled()
  assert.throws(f.handOff, /detach failed/)
  assert(f.listeners.every(listeners => listeners.size === 0))
  assert.deepEqual(f.removals, [1, 1, 1, 1, 1])
  f.dispose()
  assert(!f.events.includes('dispose'), 'a handed-off adapter must not be disposed by its predecessor')
})

test('throwing product provider cleanup still removes the unload listener exactly once', () => {
  const f = fixture({ mainOwned: true, providerCleanupThrows: true })
  assert.throws(f.dispose, /provider failed/)
  assert.equal(f.unload.size, 0)
  f.dispose()
  assert.equal(f.events.filter(event => event === 'provider-dispose').length, 1)
})

test('partial startup failure cleans installed resources and preserves the startup error', async () => {
  for (const options of [{ subscribeThrowsAt: 3, cleanupThrowsAt: 0 }, { authStartThrows: true }]) {
    const f = fixture(options)
    assert.match(String(f.startupError), options.subscribeThrowsAt === 3 ? /subscribe failed/ : /auth failed/)
    assert(f.listeners.every(listeners => listeners.size === 0))
    assert.equal(f.unload.size, 0)
    assert.deepEqual(f.removals, f.subscriptions)
    f.context({ mode: 'browser' }); await settled()
    assert(!f.events.includes('configure'))
  }
})

test('unload during provider installation retires its late handle and stops startup', async () => {
  const f = fixture({ mainOwned: true, unloadDuringProviderStart: true })
  assert.equal(f.events.filter(event => event === 'provider-dispose').length, 1)
  assert(!f.events.includes('auth-start'))
  assert.equal(f.unload.size, 0)
  f.context({ mode: 'browser' }); await settled()
  assert(!f.events.includes('configure'))
  f.dispose()
  assert.equal(f.events.filter(event => event === 'provider-dispose').length, 1)
})

test('presentation loss clears adapter ownership before re-entrant disposal callbacks', async () => {
  const f = fixture({ reenterDispose: true })
  f.context({ mode: 'browser' }); await settled()
  f.authenticate(false)
  assert.equal(f.events.filter(event => event === 'dispose').length, 1)
  f.authenticate(true)
  assert.equal(f.events.filter(event => event === 'construct').length, 2)
  f.dispose()
  assert.equal(f.events.filter(event => event === 'dispose').length, 2)
})

test('managed browser bootstrap pauses inference without disposing its document owner', async () => {
  const options = { mainOwned: true, providerBusy: true }, f = fixture(options)
  assert.equal(f.dispose.tryPauseForCheckpoint(), false, 'context is not known yet')
  f.context({ mode: 'browser' }); await settled()
  assert.equal(f.dispose.tryPauseForCheckpoint(), false, 'inference still owns work')
  options.providerBusy = false
  assert.equal(f.dispose.tryPauseForCheckpoint(), true)
  assert.equal(f.dispose.tryPauseForCheckpoint(), false)
  assert.equal(f.events.filter(event => event === 'provider-dispose').length, 0)
  assert.equal(f.dispose.resumeFromCheckpoint(), true)
  assert.equal(f.dispose.resumeFromCheckpoint(), false)
  assert.equal(f.dispose.tryPauseForCheckpoint(), true)
  f.dispose()
  assert.equal(f.dispose.resumeFromCheckpoint(), false)
  assert.equal(f.dispose.tryPauseForCheckpoint(), false)
  assert.equal(f.events.filter(event => event === 'provider-dispose').length, 1)
})

test('unmanaged and non-browser bootstraps cannot pause as service-only Space hosts', async () => {
  for (const [mainOwned, mode] of [[false, 'browser'], [true, 'page-popup'], [true, 'pwa']] as const) {
    const f = fixture({ mainOwned })
    f.context({ mode }); await settled()
    assert.equal(f.dispose.tryPauseForCheckpoint(), false)
    assert(!f.events.includes('provider-pause'))
    f.dispose()
  }
})
