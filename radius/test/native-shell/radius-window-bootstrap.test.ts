import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const executable = ts.transpileModule(readFileSync(new URL('../../src/renderer/browser-runtime/radius-window-bootstrap.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

function fixture(options: { mainOwned?: boolean; alreadyHandedOff?: boolean; synchronousHandoff?: boolean } = {}) {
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
      subscriptions[index]++; listeners[index].add(listener)
      if (options.synchronousHandoff && index === 0) { bridge = {}; listener() }
      return () => { removals[index]++; listeners[index].delete(listener) }
    },
    start: () => events.push('auth-start'), configure: () => events.push('configure'), reportUnavailable() {},
  }))
  class Adapter {
    constructor() { events.push('construct') }
    start() { events.push('start') }
    detach() { events.push('detach') }
    dispose() { events.push('dispose') }
    updatePresentation() { events.push('update') }
    flush() { return flushPromise }
  }
  const modules: Record<string, unknown> = {
    './group-title-provider': { startLocalGroupTitleProvider() {
      events.push('provider-start')
      return () => events.push('provider-dispose')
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
  const exports = {} as { startRadiusWindowBootstrap(runtime: object, configuration: object): () => void }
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
  const dispose = exports.startRadiusWindowBootstrap({}, options)
  const emit = (index: number) => { for (const listener of [...listeners[index]]) listener() }
  return { events, reads, subscriptions, removals, listeners, unload, dispose, context, flush, emit,
    handOff: () => { bridge = {}; emit(0) },
    clearBridge: () => { bridge = null; emit(0) },
    authenticate: (value: boolean) => { authenticated = value; emit(1) },
    setMode: (value: string) => { mode = value; emit(4) } }
}
const settled = () => new Promise<void>(resolve => setImmediate(resolve))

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
