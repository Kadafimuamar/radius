import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { resolveInitialBrowserWindowState } from '../../src/main/windows/window-session-state'
import { configureInternalHostNotifications } from '../../src/main/windows/internal-host-notification-policy'

function declaration(path: string, name: string) {
  const text = readFileSync(new URL(path, import.meta.url), 'utf8')
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const node = source.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === name)
  assert(node, name)
  return ts.transpileModule(node.getText(source).replace(/^export /, ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText
}

class Window extends EventEmitter {
  destroyed = false
  visible = false
  maximized = false
  fullscreen = false
  mode = 'browser'
  bounds = { x: 40, y: 60, width: 1100, height: 760 }
  webContents = Object.assign(new EventEmitter(), { getURL: () => '', isDestroyed: () => this.destroyed })
  constructor(readonly id: number) { super() }
  getNormalBounds() { return { ...this.bounds } }
  getBounds() { return { ...this.bounds } }
  isDestroyed() { return this.destroyed }
  isVisible() { return this.visible }
  isFocused() { return false }
  maximize() { this.maximized = true }
  setFullScreen(value: boolean) { this.fullscreen = value }
  destroy() { this.destroyed = true; this.emit('closed') }
}

function surfaceFixture(enabled = true) {
  const hosts: Window[] = [], observed: Window[] = [], focused: Window[] = [], forgotten: number[] = []
  const ownership = new Map<Window, Window>(), active = new Map<Window, Window>()
  const coordinated: Window[] = []
  let reject = false
  const context = vm.createContext({
    stableProfileWindowEnabled: enabled, appQuitRequested: false, updateRestartWindowCloseGuarded: false, console,
    getWindowContext: (window: Window) => ({ mode: window.mode }),
    profileSpaceHost: (window: Window) => ownership.get(window) ?? window,
    createPresentationWindow: (bounds: Window['bounds']) => {
      const host = new Window(100 + hosts.length); host.bounds = bounds; hosts.push(host); return host
    },
    createProfileSpaceSurface: (host: Window, runtime: Window) => {
      if (reject) throw Error('lease rejected')
      ownership.set(runtime, host); active.set(host, runtime)
    },
    installProfileSurfaceCloseHandler: (host: Window) => coordinated.push(host),
    externalLinkWindowHistory: { observe: (host: Window) => observed.push(host) },
    profileSpaces: { schedulePrewarm: (runtime: Window) => focused.push(runtime) },
    activeProfileSpaceWindow: (host: Window) => active.get(host),
    forgetProfileSpacePresentation: (id: number) => forgotten.push(id),
  })
  const ensure = vm.runInContext(`${declaration('../../src/main/index.ts', 'ensureBrowserPresentationSurface')}\nensureBrowserPresentationSurface`, context)
  return { ensure, hosts, observed, focused, forgotten, ownership, active, coordinated, reject: () => { reject = true } }
}

test('ordinary roots receive independent hosts before shell load, without registering a profile on the host', () => {
  const f = surfaceFixture(), first = new Window(1), second = new Window(2)
  f.ensure(first); f.ensure(second)
  assert.equal(f.hosts.length, 2)
  assert.deepEqual(f.hosts[0].bounds, first.bounds)
  assert.notEqual(f.ownership.get(first), f.ownership.get(second))
  assert.deepEqual(f.coordinated, f.hosts)
  assert.deepEqual(f.observed, f.hosts)
  assert(f.hosts.every(host => !host.visible), 'Creation must never expose an empty presentation window')
  f.hosts[0].emit('focus')
  assert.deepEqual(f.focused, [first])
  f.active.set(f.hosts[0], second)
  f.hosts[0].emit('focus')
  assert.deepEqual(f.focused, [first, second], 'Focus resolves current Space, not the startup runtime')
  f.hosts[0].destroy()
  assert.deepEqual(f.forgotten, [f.hosts[0].id])
})

test('existing NUX and leased Space runtimes never acquire another host', () => {
  const f = surfaceFixture(), runtime = new Window(1), existingHost = new Window(2)
  f.ownership.set(runtime, existingHost)
  f.ensure(runtime)
  assert.equal(f.hosts.length, 0)
  assert.equal(f.ownership.get(runtime), existingHost)
})

for (const mode of ['pwa', 'page-popup']) test(`${mode} retains its own window lifetime`, () => {
  const f = surfaceFixture(), runtime = new Window(1); runtime.mode = mode
  f.ensure(runtime); assert.equal(f.hosts.length, 0)
})

test('diagnostic non-stable-host mode retains its existing window path', () => {
  const f = surfaceFixture(false); f.ensure(new Window(1)); assert.equal(f.hosts.length, 0)
})

test('a failed initial lease closes only the new runtime and never exposes an empty host', () => {
  const f = surfaceFixture(), runtime = new Window(1); f.reject()
  assert.throws(() => f.ensure(runtime), /lease rejected/)
  assert(runtime.destroyed && f.hosts[0].destroyed)
  assert.equal(f.observed.length, 0)
})

function browserFixture(state: { maximize?: boolean; fullscreen?: boolean } = {}) {
  const windows: Window[] = [], shown: Window[] = []
  let notificationsBlocked = false
  const hostSession = {
    setContentSettingsPrefs: (prefs: unknown) => {
      assert.deepEqual(prefs, { defaults: { notifications: 'block' }, clearExceptions: ['notifications'] })
      notificationsBlocked = true
    },
    getContentSettingsPrefs: () => ({ defaults: { notifications: 'block' }, exceptions: {} }),
  }
  const contentSession = {
    setContentSettingsPrefs: () => assert.fail('Website permissions must not be changed'),
    getContentSettingsPrefs: () => assert.fail('Website permissions must not be read'),
  }
  const context = vm.createContext({
    console, process, setTimeout, clearTimeout,
    configureInternalHostNotifications,
    session: { defaultSession: contentSession, fromPartition: () => contentSession },
    createStartupTraceId: () => 'fixture', startupDebug: () => {}, recordStartupReadiness: () => {},
    resolveHostPartition: () => 'persist:browser-shell-host-fixture', readTabSessionWindowState: () => null, readTabSessionSnapshot: () => null,
    initialWindowBoundsOverride: () => null, resolveInitialBrowserWindowState,
    initialTabSessionArguments: () => [], STARTUP_TRACE_ARGUMENT_PREFIX: '--fixture=',
    buildWindowOptions: (bounds: Window['bounds']) => ({ bounds }),
    // W05 adds this construction boundary. These presentation-only cases are
    // foreground roots; its dedicated tests exercise unsupported native APIs.
    assertBrowserTabSessionRestoreSupport: (policy: string) => assert.equal(policy, 'foreground'),
    BrowserWindow: class extends Window {
      constructor() {
        super(windows.length + 1)
        Object.assign(this.webContents, { session: hostSession })
        windows.push(this)
      }
    },
    keepTrafficLightsVisibleInFullscreen: () => {}, syncNativeBrowserTabRestore: () => {},
    assignTabSessionWindowId: () => {}, loadRenderer: () => assert(notificationsBlocked),
    showWindowRespectingActivationMode: (window: Window) => { shown.push(window); window.visible = true },
  })
  const create = vm.runInContext(`${declaration('../../src/main/windows/create-browser-window.ts', 'createBrowserWindow')}\ncreateBrowserWindow`, context)
  const saved = { tabs: [], groups: [], activeTabId: null, window: { bounds: new Window(0).bounds, maximized: state.maximize, fullscreen: state.fullscreen } }
  return { create, saved, windows, shown }
}

for (const state of [{}, { maximize: true }, { fullscreen: true }]) {
  test(`restored presentation state ${JSON.stringify(state)} is applied after leasing, never to the runtime`, async () => {
    const f = browserFixture(state), host = new Window(100)
    let attached = false, prepared = false
    const runtime = f.create({ browserTabSessionWindow: f.saved,
      beforeLoad: (window: Window) => { assert(!window.fullscreen && !window.maximized); attached = true },
      presentationWindow: (window: Window) => attached ? host : window,
      beforeShow: async () => { prepared = true },
    })
    assert.equal(host.maximized, state.maximize === true)
    assert.equal(host.fullscreen, state.fullscreen === true)
    assert(!runtime.maximized && !runtime.fullscreen)
    runtime.emit('ready-to-show')
    assert.equal(f.shown.length, 0, 'Full collection readiness precedes presentation')
    await Promise.resolve()
    assert(prepared)
    assert.deepEqual(f.shown, [host])
    assert.equal(runtime.visible, false)
    runtime.emit('ready-to-show')
    await Promise.resolve()
    assert.deepEqual(f.shown, [host], 'No duplicate show or hidden runtime flash')
  })
}

test('closing the host during readiness never reveals its hidden runtime', async () => {
  const f = browserFixture(), host = new Window(100)
  let complete!: () => void
  const runtime = f.create({ presentationWindow: () => host,
    beforeShow: () => new Promise<void>(resolve => { complete = resolve }),
  })
  runtime.emit('ready-to-show'); host.destroy(); complete(); await Promise.resolve()
  assert.deepEqual(f.shown, [])
})

test('prewarmed runtime never shows an already-leased host', () => {
  const f = browserFixture(), host = new Window(100)
  const runtime = f.create({ show: false, presentationWindow: () => host })
  runtime.emit('ready-to-show')
  assert.deepEqual(f.shown, [])
})
