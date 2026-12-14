import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { AppQuitLifecycle, observeWindowQuitCancellation } from '../../src/main/windows/app-quit-lifecycle'
import { AppQuitPresentation } from '../../src/main/windows/app-quit-presentation'
import { flushBrowserSessionsBeforeQuit } from '../../src/main/windows/browser-session-quit'
import { observeWindowSessionRetention } from '../../src/main/windows/window-close-session-retention'
import { registerWindowCloseDeferral } from '../../src/main/windows/window-close-deferral'
import { observeWindowCloseDiagnostics } from '../../src/main/windows/window-close-diagnostics'
import { QuitDiagnostics } from '../../src/main/lib/observability/quit-diagnostics'
import { flushDeferredJsonWrites, scheduleJsonSnapshot } from '../../src/main/lib/persistence/deferred-json-file'

const source = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
const tree = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
const names = new Set(['installLastBrowserSurfaceCloseHandler', 'installWindowQuitCancellationHandler',
  'createManagedWindow', 'createPrivateBrowsingWindowForProfile', 'prepareAppQuit'])
const declarations = tree.statements.filter(node => ts.isFunctionDeclaration(node) && names.has(node.name?.text ?? ''))
const registration = tree.statements.find(node => ts.isExpressionStatement(node) &&
  node.getText(tree).startsWith("app.on('browser-window-created'"))
assert(registration)
const code = ts.transpileModule([...declarations, registration].map(node => node.getText(tree)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText
const tick = async () => {
  await new Promise<void>(resolve => setImmediate(resolve))
  await new Promise<void>(resolve => setImmediate(resolve))
}
const closeEvent = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true } })

function fixture() {
  const windows: TestWindow[] = []
  const profiles = new Map<number, string>()
  const spaces = new Map<number, string>()
  const flushed: number[] = [], activated: number[] = [], shown: number[] = []
  const removedSessions: string[] = []
  const runtimeWindows: number[] = []
  const counts = { confirmation: 0, preparation: 0, storageFlush: 0, cleanup: 0, cancelled: 0, nativeQuit: 0, updateCancelled: 0 }
  const app = new EventEmitter() as EventEmitter & { quit(): void }
  class TestWindow extends EventEmitter {
    id = windows.length + 1
    webContents = Object.assign(new EventEmitter(), { id: this.id, isDestroyed: () => this.destroyed, getOSProcessId: () => 100 })
    destroyed = false
    visible = false
    constructor() { super(); windows.push(this); app.emit('browser-window-created', {}, this) }
    isDestroyed() { return this.destroyed }
    isVisible() { return this.visible }
    isMinimized() { return false }
    hide() { this.visible = false }
    showInactive() { this.visible = true }
  }
  const presentation = new AppQuitPresentation<TestWindow>()
  const context = vm.createContext({
    process: { env: {} },
    // This fixture evaluates window/quit registration without booting the
    // independent browser runtime (covered by the window-session suites).
    startBrowserWindowRuntime: (window: TestWindow) => { runtimeWindows.push(window.id) },
    app, queueMicrotask, observeWindowQuitCancellation, observeWindowSessionRetention, observeWindowCloseDiagnostics,
    quitDiagnostics: new QuitDiagnostics({ emit() {}, snapshot: () => ({}), flush: async () => true }),
    appQuitRequested: false, updateRestartWindowCloseGuarded: false, updateRestartCloseGeneration: 0, startupNativeNuxInProgress: false,
    deletingSpaceIds: new Set(), changingSpaceProfileIds: new Set(), spaceIdsByWindow: spaces,
    BrowserWindow: { getAllWindows: () => windows.filter(window => !window.destroyed) },
    profileSpaceHost: (window: TestWindow) => window,
    activeProfileSpaceWindow: (window: TestWindow) => window,
    profileSpaces: { activeWindowFor: (window: TestWindow) => window,
      activate: (window: TestWindow) => { activated.push(window.id); return [] } },
    profileWindowManager: { getWindowProfileId: (id: number) => profiles.get(id),
      unregisterWindow: (id: number) => profiles.delete(id),
      registerWindow: (id: string, window: TestWindow) => profiles.set(window.id, id) },
    profileRegistry: { getProfile: (id: string) => ({ id, partition: `persist:${id}` }) },
    resolveProfileId: (id: string) => id ?? 'ordinary',
    createBrowserWindow: (options: { profileId: string, beforeLoad(window: TestWindow): void,
      onClosed?(id: number, details: { tabSessionWindowId: string }): void }) => {
      const window = new TestWindow()
      options.beforeLoad(window)
      window.once('closed', () => options.onClosed?.(window.id, { tabSessionWindowId: `session-${window.id}` }))
      profiles.set(window.id, options.profileId)
      if (!options.profileId.startsWith('private')) spaces.set(window.id, `space-${window.id}`)
      return window
    },
    registerPrivateBrowsingWindow() {}, unregisterPrivateBrowsingWindow() {},
    installBrowserShellWindowOpenRouting() {}, installProfileSurfaceCloseHandler() {},
    installBackingWindowExposureGuard() {},
    forgetProfileSpacePresentation: () => null,
    speculativeSpaceWindows: new Set(), unpersistedSpaceWindows: new Set(), createdSpaceDrafts: new Map(),
    getSpaceSessionRouter: () => ({ forget() {} }),
    removeTabSessionWindow: (_profileId: string, sessionId: string) => { removedSessions.push(sessionId); return null },
    recordRecentlyClosedWindow() {}, cleanupTabTearOutState() {}, cleanupTabSwitcherSessionsForWindow() {},
    closeNativeBrowserSurfaceForWindow() {}, spaceCreationRequests: new Map(),
    startupDebug() {}, startupWindowLifecycleSummary() {}, startupWindowLifecycleSnapshot() {}, refreshApplicationMenu() {},
    cancelBrowserShellUpdateRestart: () => { counts.updateCancelled++; context.updateRestartWindowCloseGuarded = false },
    showWindowRespectingActivationMode: (window: TestWindow) => { shown.push(window.id); window.showInactive() },
    flushBrowserSessionsBeforeQuit, flushDeferredJsonWrites,
    shouldPersistWindowTabSession: (window: TestWindow) => spaces.has(window.id),
    profileIdShouldPersistBrowserState: (id: string) => !id.startsWith('private'),
    flushTabSessionForWindow: async (window: TestWindow) => { flushed.push(window.id); return true },
    flushSessionsStorage: () => { counts.storageFlush++ }, liveWindowSessions: () => [],
    reportTabSessionFailure: () => assert.fail('Unexpected flush failure'), console,
  })
  const lifecycle = new AppQuitLifecycle({
    confirm: async () => { counts.confirmation++; return true },
    prepare: async () => { counts.preparation++; await context.prepareAppQuit() },
    closingWindows: () => presentation.begin(windows),
    cleanup: async () => { counts.cleanup++ },
    requested: () => { context.appQuitRequested = true },
    cancelled: () => { counts.cancelled++; context.appQuitRequested = false; presentation.cancel() },
    requestQuit: () => app.quit(), failed: error => assert.fail(String(error)),
  })
  context.appQuitLifecycle = lifecycle
  context.profileSpaces.forget = () => {}
  app.quit = () => {
    const event = closeEvent()
    lifecycle.beforeQuit(event)
    if (!event.defaultPrevented) counts.nativeQuit++
  }
  vm.runInContext(code, context)
  return { app, lifecycle, counts, windows, context, flushed, activated, shown, removedSessions, runtimeWindows,
    privateWindow: () => context.createPrivateBrowsingWindowForProfile({ id: 'private-fixture', partition: 'private-fixture' }) as TestWindow,
    ordinaryWindow: () => context.createManagedWindow({ profileId: 'ordinary' }) as TestWindow,
    utilityWindow: () => new TestWindow(),
  }
}

test('ordinary and private constructors both start the independent native runtime', () => {
  const f=fixture(), ordinary=f.ordinaryWindow(), privateWindow=f.privateWindow()
  assert.deepEqual(f.runtimeWindows,[ordinary.id,privateWindow.id])
})

test('quit preparation commits pending runtime metadata before native close voting', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'radius-quit-metadata-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'selection.json')
  const f = fixture()
  f.ordinaryWindow()
  let snapshots = 0
  scheduleJsonSnapshot(path, () => { snapshots++; return { activeSpaceId: 'research' } })
  assert.equal(snapshots, 0)
  await f.context.prepareAppQuit()
  assert.equal(snapshots, 1)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { activeSpaceId: 'research' })
  assert.equal(f.counts.storageFlush, 1)
})

test('a late coordinated close reply cannot cancel a newer update restart generation', async () => {
  const f = fixture(), window = f.ordinaryWindow()
  f.context.updateRestartWindowCloseGuarded = true
  f.context.updateRestartCloseGeneration = 1
  let finish!: (accepted: boolean) => void
  const event = closeEvent()
  event.preventDefault()
  window.emit('close', event)
  registerWindowCloseDeferral(event, new Promise<boolean>(resolve => { finish = resolve }))
  await tick()
  f.context.updateRestartCloseGeneration = 2
  finish(false)
  await tick()
  assert.equal(f.counts.updateCancelled, 0)
  assert.equal(f.context.updateRestartWindowCloseGuarded, true)
})

test('transaction cancellation from an earlier yes voter does not activate its inactive Space', async () => {
  const f = fixture()
  const inactive = f.ordinaryWindow(), active = f.ordinaryWindow(), host = f.utilityWindow()
  host.visible = true
  f.context.profileSpaceHost = () => host
  f.context.activeProfileSpaceWindow = () => active
  f.app.quit()
  await tick()
  inactive.emit('browser-window-close-cancelled')
  await tick()
  assert.equal(f.lifecycle.phase, 'idle')
  assert.deepEqual(f.activated, [active.id])
  assert.equal(host.visible, true)
})

for (const veto of ['browser-window-close-cancelled', 'will-prevent-unload'] as const) {
  test(`a ${veto} in another window must not erase an already-closing quit session`, async () => {
    const f = fixture()
    const ordinary = f.ordinaryWindow(), privateWindow = f.privateWindow()
    f.app.quit()
    await tick()
    ordinary.emit('close', closeEvent())
    if (veto === 'will-prevent-unload') privateWindow.webContents.emit(veto, closeEvent())
    else privateWindow.emit(veto)
    await tick()
    assert.equal(f.lifecycle.phase, 'idle', 'The genuine private veto still cancels quit')
    assert.equal(f.context.appQuitRequested, false)
    assert.equal(f.counts.cleanup, 0)
    ordinary.destroyed = true
    ordinary.emit('closed')
    assert.deepEqual(f.removedSessions, [], 'A pending quit close retains its saved session after another window vetoes')
    f.app.quit()
    await tick()
    assert.equal(f.counts.confirmation, 2)
    assert.equal(f.counts.preparation, 2)
  })
}

test('a managed survivor explicitly closed after its own veto removes its saved session normally', async () => {
  const f = fixture()
  const ordinary = f.ordinaryWindow()
  f.privateWindow()
  f.app.quit(); await tick()
  ordinary.emit('close', closeEvent())
  ordinary.emit('browser-window-close-cancelled')
  await tick()
  assert.equal(f.context.appQuitRequested, false)
  const later = closeEvent()
  ordinary.emit('close', later)
  assert.equal(later.defaultPrevented, false)
  ordinary.destroyed = true; ordinary.emit('closed')
  assert.deepEqual(f.removedSessions, [`session-${ordinary.id}`])
})

for (const ordinarySpaces of [1, 4]) test(`private native veto resets quit; retry flushes ${ordinarySpaces} newly opened ordinary Spaces`, async () => {
  const f = fixture()
  const privateWindow = f.privateWindow()
  privateWindow.emit('close', closeEvent())
  await tick()
  assert.equal(f.lifecycle.phase, 'voting', 'Intercepted last-close must reach native voting, not cancel itself')
  assert.equal(f.context.appQuitRequested, true)
  assert.equal(f.counts.preparation, 1)
  assert.deepEqual(f.flushed, [], 'Private browsing must not acquire persistence')
  privateWindow.emit('browser-window-close-cancelled')
  await tick()
  assert.equal(f.lifecycle.phase, 'idle')
  assert.equal(f.context.appQuitRequested, false)
  assert.equal(f.counts.cancelled, 1)
  assert.equal(f.counts.cleanup, 0)
  assert.deepEqual(f.activated, [], 'Private windows do not belong to the Space controller')
  assert.deepEqual(f.shown, [], 'A previously hidden private window must stay hidden')
  const ordinary = Array.from({ length: ordinarySpaces }, () => f.ordinaryWindow())
  f.app.quit()
  await tick()
  assert.equal(f.counts.confirmation, 2)
  assert.equal(f.counts.preparation, 2)
  assert.equal(f.counts.storageFlush, 2)
  assert.deepEqual(f.flushed, ordinary.map(window => window.id))
  assert.equal(f.lifecycle.phase, 'voting')
})

test('constructors release quit observers and the independent managed-session retention observer', () => {
  const f = fixture()
  for (const window of [f.privateWindow(), f.ordinaryWindow(), f.utilityWindow()]) {
    const observers = f.context.spaceIdsByWindow.has(window.id) ? 3 : 2
    assert.equal(window.listenerCount('browser-window-close-cancelled'), observers)
    assert.equal(window.webContents.listenerCount('will-prevent-unload'), observers)
    window.destroyed = true
    window.emit('closed')
    assert.equal(window.listenerCount('browser-window-close-cancelled'), 0)
    assert.equal(window.webContents.listenerCount('will-prevent-unload'), 0)
  }
})

test('a visible private window is restored by quit presentation without a Space activation', async () => {
  const f = fixture()
  const window = f.privateWindow()
  window.visible = true
  window.emit('close', closeEvent())
  await tick()
  assert.equal(window.visible, false)
  window.emit('browser-window-close-cancelled')
  await tick()
  assert.equal(window.visible, true)
  assert.equal(f.lifecycle.phase, 'idle')
  assert.equal(f.context.appQuitRequested, false)
  assert.deepEqual(f.activated, [])
  assert.deepEqual(f.shown, [])
})

test('ordinary multiwindow close remains ordinary; a quit veto still recovers the managed Space', async () => {
  const f = fixture()
  const first = f.ordinaryWindow(), second = f.ordinaryWindow()
  const close = closeEvent()
  first.emit('close', close)
  await tick()
  assert.equal(close.defaultPrevented, false)
  assert.equal(f.counts.preparation, 0)
  f.app.quit()
  await tick()
  second.emit('browser-window-close-cancelled')
  await tick()
  assert.equal(f.context.appQuitRequested, false)
  assert.equal(f.lifecycle.phase, 'idle')
  assert.deepEqual(f.activated, [second.id])
  assert.deepEqual(f.shown, [second.id])
  assert.equal(f.counts.cancelled, 1, 'Managed windows must not retain a duplicate observer')
})

test('private shell veto and update-restart veto reset lifecycle without creating a Space', async () => {
  const f = fixture()
  const window = f.privateWindow()
  f.app.quit()
  await tick()
  window.webContents.emit('will-prevent-unload', closeEvent())
  await tick()
  assert.equal(f.lifecycle.phase, 'idle')
  f.context.updateRestartWindowCloseGuarded = true
  window.emit('browser-window-close-cancelled')
  await tick()
  assert.equal(f.counts.updateCancelled, 1)
  assert.equal(f.context.updateRestartWindowCloseGuarded, false)
  assert.deepEqual(f.activated, [])
})
