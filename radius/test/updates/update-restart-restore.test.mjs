/* global Buffer, console, clearImmediate, clearTimeout, process, setImmediate, setTimeout, URL */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { releaseKitProduct } from '@sandbox-technologies/release-kit/desktop'
import * as desktopUpdates from '@sandbox-technologies/release-kit/desktop'
import { createReleaseKitElectronProductUpdates } from '@sandbox-technologies/release-kit/electron'

const require = createRequire(import.meta.url)
const source = path => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8')
const compile = code => ts.transpileModule(code.replaceAll('import.meta.url', JSON.stringify(import.meta.url)), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

function loadModule(path, mocks = {}) {
  const exports = {}
  vm.runInNewContext(compile(source(path)), {
    exports, console, setTimeout, clearTimeout, setImmediate, clearImmediate, process, Buffer,
    setInterval: () => ({ unref() {} }), clearInterval() {},
    require(name) {
      if (name in mocks) return mocks[name]
      if (name.startsWith('node:') || ['fs', 'path'].includes(name)) return require(name)
      assert.fail(`Unexpected dependency: ${name}`)
    },
  }, { filename: path })
  return exports
}

const encoding = loadModule('main/lib/encoding/safe-utf8.ts')
const tabSession = loadModule('shared/tabs/tab-session.ts')
const spaceSelection = loadModule('main/features/profiles/window-manager/profile-space-selection.ts')
const main = ts.createSourceFile('main.ts', source('main/index.ts'), ts.ScriptTarget.Latest, true)
function mainFunction(name) {
  const declaration = main.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name)
  assert.ok(declaration, `Missing production function ${name}`)
  return compile(declaration.getText(main))
}

function nativeCloseCancellationCallback() {
  let callback
  let named
  const visit = node => {
    if (ts.isCallExpression(node) && node.expression.getText(main) === 'observeWindowQuitCancellation') {
      callback = node.arguments[1]
    }
    // Production names the callback so its deferred form can reuse it.
    if (ts.isVariableDeclaration(node) && node.name.getText(main) === 'cancelled' && node.initializer
      && ts.isFunctionDeclaration(node.parent.parent.parent.parent)
      && node.parent.parent.parent.parent.name?.text === 'installWindowQuitCancellationHandler') {
      named = node.initializer
    }
    ts.forEachChild(node, visit)
  }
  visit(main)
  assert.ok(callback, 'Production must observe native window-close cancellation')
  if (ts.isIdentifier(callback)) callback = named
  assert.ok(callback, 'Production must define its native window-close cancellation callback')
  return compile(`(${callback.getText(main)})()`)
}

const oldVersion = '0.1.92-nightly.4'
const nextVersion = '0.1.92-nightly.5'
const snapshot = { version: 3, tabs: [{ id: 'tab-1', url: 'https://example.test/' }], groups: [], activeTabId: 'tab-1' }

function harness(t, { ready = false, install = 'accepted', beforeFlush, flushAccepted = true, realSdk = false, fetchPolicy, closeWindows } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'radius-update-restore-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let version = oldVersion
  let activeSpaceId = 'personal'
  let guarded = false
  let sdkOptions
  let prepareCount = 0
  let installCount = 0
  let updates
  const updaterEvents = new Map()
  const emit = (event, ...args) => updaterEvents.get(event)?.(...args)
  const autoUpdater = {
    on: (event, handler) => updaterEvents.set(event, handler),
    setFeedURL() {},
    async checkForUpdates() {},
    quitAndInstall() {
      installCount++
      if (install === 'throws') throw new Error('Installer unavailable')
    },
  }
  const buildMetadata = {
    schemaVersion: 1, appId: 'radiusbrowser', releaseLane: 'nightly', releaseChannel: 'nightly',
    releaseKitUrl: 'https://release-kit.test', updateChecksEnabled: true,
  }
  let current = {
    status: ready ? 'ready-to-install' : 'no-update', canInstall: ready,
    currentVersion: oldVersion, version: nextVersion, buildMetadata, installInProgress: false,
  }
  const app = { isPackaged: true, getVersion: () => version, getPath: () => dir, isReady: () => false, once() {} }
  const window = { id: 1, isDestroyed: () => false }
  const restore = loadModule('main/features/tabs/update-restart-restore.ts', {
    electron: { app }, '@main/lib/encoding/safe-utf8': encoding, '@shared/tabs/tab-session': tabSession,
  })
  const deferred = loadModule('main/lib/persistence/deferred-json-file.ts', {
    '@main/lib/encoding/safe-utf8': encoding,
  })
  const intentPath = join(dir, 'browser-shell/update-restart-restore.json')
  const selectionPath = join(dir, 'browser-shell-spaces.json')
  const select = id => {
    activeSpaceId = id
    encoding.writeJsonAtomic(selectionPath, { version: 2, activeSpaceId: id })
  }
  const readLastActiveSpace = () => JSON.parse(readFileSync(selectionPath, 'utf8')).activeSpaceId
  select(activeSpaceId)
  const restored = []
  const failures = []
  const emptyIntents = []
  const context = vm.createContext({
    ...restore, readLastActiveSpace, startupDebug() {}, recordUpdateRestartReadiness() {},
    flushDeferredJsonWrites: deferred.flushDeferredJsonWrites,
    BrowserWindow: { getAllWindows: () => [window] },
    profileWindowManager: { getWindowProfileId: () => activeSpaceId },
    profileIdShouldPersistBrowserState: () => true,
    profileRegistry: { getProfile: id => ({ id }) },
    profileSpaces: { isInactive: () => false },
    shouldPersistWindowTabSession: () => true,
    getSpaceSessionRouter: () => ({ additionalStartupRoots: () => [] }),
    reserveBrowserSessionRestore() {},
    reportTabSessionFailure: (...args) => { failures.push(args) },
    logUpdateRestartIntentEmpty: counts => { emptyIntents.push(counts) },
    flushTabSessionForWindow: async () => { prepareCount++; await beforeFlush?.(); return flushAccepted },
    getTabSessionWindowId: () => `window-${activeSpaceId}`,
    readTabSessionSnapshot: () => snapshot,
    spaceRegistry: {
      get: id => ({ id, profileId: id }), spaceForSession: id => ({ id }), newWindowSessionId: id => `window-${id}`,
      list: () => ['personal', 'work'].map(id => ({ id, profileId: id })),
    },
    spaceForInitialBrowserWindow: spaceSelection.spaceForInitialBrowserWindow,
    resolveProfileId: () => 'personal',
    readTabSessionWindows: () => [],
    createAndRegisterManagedWindow: ({ profileId }) => restored.push(profileId),
    restoreProfileBrowserWindows: async (id, windows) => { restored.push(id); return windows.length },
  })
  for (const name of ['prepareUpdateRestartBrowserRestore', 'restoreUpdateRestartBrowserWindows', 'restoreInitialBrowserWindows']) {
    vm.runInContext(mainFunction(name), context)
  }
  const publish = patch => { current = { ...current, ...patch }; sdkOptions.onState(current); return current }
  const sdk = {
    start() {}, getState: () => current,
    async download() { return { ok: true, state: publish({ status: 'ready-to-install', canInstall: true }) } },
    install() {
      installCount++
      if (install === 'throws') throw new Error('Installer unavailable')
      if (!current.canInstall || install === 'rejected') return { ok: false, state: current, error: 'No downloaded update is ready to install.' }
      return { ok: true, state: publish({ status: 'installing', canInstall: false, installInProgress: true }) }
    },
  }
  const controller = loadModule('main/lib/updates/update-controller.ts', {
    electron: {
      app, BrowserWindow: { getAllWindows: () => [] }, ipcMain: { handle() {} },
      powerMonitor: { getSystemIdleTime: () => 0 },
    },
    'node:module': { createRequire: () => name => {
      assert.equal(name, 'electron-updater')
      return { autoUpdater }
    } },
    '@sandbox-technologies/release-kit/desktop': desktopUpdates,
    '@sandbox-technologies/release-kit/electron': {
      createReleaseKitElectronProductUpdates(_product, options) {
        sdkOptions = options
        if (!realSdk) return sdk
        updates = createReleaseKitElectronProductUpdates(releaseKitProduct({
          key: 'radiusbrowser', appId: 'radiusbrowser', displayName: 'Radius Browser',
          productName: 'Radius', bundleId: 'com.inspector.radius-test',
          channels: { nightly: { public: true } },
        }), {
          ...options, ui: {}, logger: { info() {}, warn() {} },
          releaseKitClient: {
            fetchPolicy: fetchPolicy ?? (async () => ({ status: 'no-update', channel: 'nightly' })),
            async tryReportEvent() { return { ok: true } },
          },
          startupDelayMs: 60_000, checkIntervalMs: 60_000,
        })
        t.after(() => updates.stop())
        return updates
      },
    },
    '@shared/updates/contracts': {}, '@shared/updates/native-update-presentation': {},
    '@main/features/settings/settings-preferences-store': {
      getNativeSettingsPreferenceOverrides: () => ({}), getNativeSettingsPreferences: () => ({ updateAutomatically: false }),
    },
    '@main/features/settings/general-runtime-policy': loadModule('main/features/settings/general-runtime-policy.ts'),
    '@main/lib/build-metadata': { getRadiusBrowserBuildMetadata: () => buildMetadata },
    // Update behavior, not CI's telemetry switch, is under test here.
    '@main/lib/observability/telemetry-switch': { telemetryDisabled: () => false },
    '@main/lib/install-id': { getInstallId: () => 'test' },
    '@main/lib/observability/operation': { observeOperation: (_name, operation) => operation() },
    '@main/lib/observability/sentry-runtime': { withSentryMain() {} },
    '@main/lib/workos-auth/scoped-vm-session': { resolveActiveScopedVmClaims: () => null },
    './release-kit-product': { radiusReleaseKitProduct: {} },
    './update-progress-window': { syncUpdateProgressWindow() {} },
  })
  controller.setupBrowserShellAutoUpdater({
    beforeInstall: version => context.prepareUpdateRestartBrowserRestore(version),
    cancelInstall: restore.clearUpdateRestartRestoreIntent,
    armRestartWindowCloseGuard: () => { guarded = true; return () => { guarded = false; closeWindows?.cancelled() } },
    ...(closeWindows ? { closeWindowsBeforeInstall: () => closeWindows.closeAll() } : {}),
  })
  if (realSdk && ready) emit('update-downloaded', { version: nextVersion })
  return {
    controller, restore, publish, select, intentPath, context, updates, emit, failures, emptyIntents,
    deferSelect(id) {
      activeSpaceId = id
      deferred.scheduleJsonWrite(selectionPath, { version: 2, activeSpaceId: id })
    },
    vetoRestart() {
      vm.runInNewContext(nativeCloseCancellationCallback(), {
        appQuitLifecycle: { phase: 'idle', cancel: () => false }, appQuitRequested: false,
        quitDiagnostics: { record() {} },
        updateRestartWindowCloseGuarded: guarded,
        cancelBrowserShellUpdateRestart: controller.cancelBrowserShellUpdateRestart,
        createdWindow: window, window, spaceIdsByWindow: new Map([[window.id, 'personal']]),
        profileSpaceHost: () => ({ isDestroyed: () => false, isVisible: () => true }),
        activeProfileSpaceWindow: () => window,
        profileSpaces: { activate() {} }, showWindowRespectingActivationMode() {},
      })
    },
    get guarded() { return guarded }, get prepareCount() { return prepareCount }, get installCount() { return installCount },
    async restart(asVersion = oldVersion) {
      version = asVersion
      restored.length = 0
      await context.restoreInitialBrowserWindows()
      return [...restored]
    },
  }
}

test('rejected install then profile switch restores the latest profile on ordinary restart', async t => {
  const h = harness(t)
  assert.equal((await h.controller.installBrowserShellUpdate()).ok, false)
  h.select('work')
  assert.deepEqual(await h.restart(), ['work'])
  assert.equal(h.prepareCount, 0, 'an unavailable update must not prepare a restart snapshot')
})

test('update preparation drains deferred selection before saving its restart snapshot', async t => {
  const h = harness(t, { ready: true, beforeFlush: () => {
    assert.equal(h.context.readLastActiveSpace(), 'work')
  } })
  h.deferSelect('work')
  assert.equal(h.context.readLastActiveSpace(), 'personal', 'runtime save starts deferred')
  assert.equal((await h.controller.installBrowserShellUpdate()).ok, true)
  assert.equal(h.prepareCount, 1)
  assert.deepEqual(await h.restart(nextVersion), ['work'])
})

test('failed deferred persistence cannot authorize update installation', async t => {
  const h = harness(t, { ready: true })
  h.context.flushDeferredJsonWrites = async () => { throw Error('Deferred selection write failed') }
  await assert.rejects(h.controller.installBrowserShellUpdate(), /Deferred selection write failed/)
  assert.equal(h.prepareCount, 0)
  assert.equal(h.installCount, 0)
  assert.equal(existsSync(h.intentPath), false)
  assert.equal(h.guarded, false)
})

test('a failed Space flush preserves the last saved snapshot and does not veto restart', async t => {
  const h = harness(t, { ready: true, flushAccepted: false })
  assert.equal((await h.controller.installBrowserShellUpdate()).ok, true)
  assert.equal(h.installCount, 1)
  assert.equal(existsSync(h.intentPath), true)
  assert.equal(h.guarded, true)
})

test('installer rejection after preparation cancels the restore snapshot and close guard', async t => {
  const h = harness(t, { ready: true, install: 'rejected' })
  assert.equal((await h.controller.installBrowserShellUpdate()).ok, false)
  assert.equal(existsSync(h.intentPath), false)
  assert.equal(h.guarded, false)
})

test('asynchronous install failure cancels the snapshot before a later profile switch', async t => {
  const h = harness(t, { ready: true })
  assert.equal((await h.controller.installBrowserShellUpdate()).ok, true)
  assert.equal(existsSync(h.intentPath), true)
  h.publish({ status: 'error', canInstall: true, installInProgress: false, error: 'Installer failed' })
  assert.equal(existsSync(h.intentPath), false)
  assert.equal(h.guarded, false)
  h.select('work')
  assert.deepEqual(await h.restart(), ['work'])
})

test('a thrown install error cancels the snapshot and close guard', async t => {
  const h = harness(t, { ready: true, install: 'throws' })
  await assert.rejects(h.controller.installBrowserShellUpdate(), /Installer unavailable/)
  assert.equal(existsSync(h.intentPath), false)
  assert.equal(h.guarded, false)
})

test('abandoned install cannot restore its snapshot when the app version has not changed', async t => {
  const h = harness(t, { ready: true })
  await h.controller.installBrowserShellUpdate()
  h.context.restoreProfileBrowserWindows = () => { assert.fail('Abandoned update must use ordinary startup') }
  assert.deepEqual(await h.restart(), ['personal'])
  // Startup took the ordinary branch, not the embedded update snapshot branch.
  assert.equal(h.restore.consumeUpdateRestartRestoreIntent(), null)
  assert.equal(existsSync(h.intentPath), false)
})

test('a newer selection wins even if the intended update was subsequently installed', async t => {
  const h = harness(t, { ready: true })
  await h.controller.installBrowserShellUpdate()
  h.select('work')
  assert.deepEqual(await h.restart(nextVersion), ['work'])
})

test('an update restart with no window to restore logs it instead of reporting a write failure', async t => {
  const h = harness(t, { ready: true })
  // RADIUS-BT: by quit-for-update the window has no saved snapshot left to name.
  h.context.readTabSessionSnapshot = () => null
  assert.equal((await h.controller.installBrowserShellUpdate()).ok, true)
  assert.equal(existsSync(h.intentPath), false)
  assert.equal(h.failures.length, 0)
  // Objects built inside the vm context have another realm's prototype.
  assert.deepEqual(h.emptyIntents.map(counts => ({ ...counts })), [{ windowCount: 1, inactive: 0, withoutSessionId: 0, withoutSnapshot: 1 }])
})

test('successful update restores the captured session once', async t => {
  const h = harness(t, { ready: true })
  await h.controller.installBrowserShellUpdate()
  // Distinguish embedded snapshot restoration from the ordinary launch path.
  h.context.readTabSessionWindows = () => { assert.fail('Valid update must use its captured snapshot') }
  assert.deepEqual(await h.restart(nextVersion), ['personal'])
  assert.equal(existsSync(h.intentPath), false)
})

test('legacy unbound snapshots cannot override the latest selected profile', async t => {
  const h = harness(t)
  encoding.writeJsonAtomic(h.intentPath, {
    version: 3, createdAt: Date.now(), windows: [{ profileId: 'personal', tabSessionWindowId: 'window-personal', snapshot }],
  })
  h.select('work')
  assert.deepEqual(await h.restart(), ['work'])
})

test('download-and-install also cancels its snapshot on failure', async t => {
  const h = harness(t, { install: 'rejected' })
  assert.equal((await h.controller.downloadBrowserShellUpdate()).ok, false)
  assert.equal(existsSync(h.intentPath), false)
})

test('an update invalidated while flushing cannot install or leave a restore snapshot', async t => {
  const h = harness(t, { ready: true, beforeFlush: () => h.publish({ status: 'error', canInstall: false }) })
  assert.equal((await h.controller.installBrowserShellUpdate()).ok, false)
  assert.equal(existsSync(h.intentPath), false)
  assert.equal(h.installCount, 0)
})

test('concurrent install requests prepare and start the update only once', async t => {
  const h = harness(t, { ready: true })
  await Promise.all([h.controller.installBrowserShellUpdate(), h.controller.installBrowserShellUpdate()])
  assert.equal(h.prepareCount, 1)
  assert.equal(h.installCount, 1)
})

for (const manual of [false, true]) {
  for (const fails of [false, true]) {
    test(`${manual ? 'manual' : 'background'} check ${fails ? 'failure' : 'completion'} preserves an accepted install snapshot`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      let completeCheck
      const h = harness(t, {
        ready: true, realSdk: true,
        fetchPolicy: () => new Promise((resolve, reject) => {
          completeCheck = () => fails ? reject(new Error('Policy service unavailable')) : resolve({ status: 'no-update', channel: 'nightly' })
        }),
      })
      assert.equal((await h.controller.installBrowserShellUpdate()).ok, true)
      const checking = manual
        ? h.controller.checkForBrowserShellUpdatesManually({ showNativePrompt: false })
        : h.updates.check()
      assert.equal(existsSync(h.intentPath), true, 'checking must retain the captured snapshot')
      assert.equal(h.guarded, true)
      completeCheck()
      await checking
      assert.equal(existsSync(h.intentPath), true, 'a check result does not end an accepted installation')
      assert.equal(h.guarded, true)
      t.mock.timers.tick(250)
      assert.equal(h.installCount, 1)
      h.context.readTabSessionWindows = () => { assert.fail('Update must restore its captured snapshot') }
      assert.deepEqual(await h.restart(nextVersion), ['personal'])
    })
  }
}

test('a late native check result cannot recapture an accepted update session', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness(t, { ready: true, realSdk: true })
  await h.controller.installBrowserShellUpdate()
  h.emit('checking-for-update')
  h.emit('update-available', { version: '0.1.92-nightly.6' })
  h.emit('update-downloaded', { version: '0.1.92-nightly.6' })
  await h.controller.installBrowserShellUpdate()
  assert.equal(h.prepareCount, 1, 'an accepted install already owns its restart snapshot')
  assert.equal(h.guarded, true)
  t.mock.timers.tick(250)
  assert.equal(h.installCount, 1)
  h.context.readTabSessionWindows = () => { assert.fail('Update must restore the original snapshot') }
  assert.deepEqual(await h.restart(nextVersion), ['personal'])
})

test('a check already in flight can fail after installation is accepted', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let failCheck
  const h = harness(t, {
    realSdk: true,
    fetchPolicy: () => new Promise((_resolve, reject) => { failCheck = reject }),
  })
  const checking = h.controller.checkForBrowserShellUpdatesManually({ showNativePrompt: false })
  h.emit('update-downloaded', { version: nextVersion })
  await h.controller.installBrowserShellUpdate()
  failCheck(new Error('Policy service unavailable'))
  await checking
  assert.equal(existsSync(h.intentPath), true)
  assert.equal(h.guarded, true)
  t.mock.timers.tick(250)
  assert.equal(h.installCount, 1)
  h.context.readTabSessionWindows = () => { assert.fail('Update must restore its captured snapshot') }
  assert.deepEqual(await h.restart(nextVersion), ['personal'])
})

test('real delayed installer failure clears the snapshot and permits a later install', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness(t, { ready: true, realSdk: true, install: 'throws' })
  await h.controller.installBrowserShellUpdate()
  t.mock.timers.tick(250)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(h.installCount, 1)
  assert.equal(existsSync(h.intentPath), false)
  assert.equal(h.guarded, false)
  h.select('work')
  assert.deepEqual(await h.restart(), ['work'])
  await h.controller.installBrowserShellUpdate()
  assert.equal(h.prepareCount, 2)
  t.mock.timers.tick(250)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(h.installCount, 2)
})

test('native updater failure cancels a queued install as well as its snapshot', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness(t, { ready: true, realSdk: true })
  await h.controller.installBrowserShellUpdate()
  h.emit('error', new Error('Native installer failed'))
  assert.equal(existsSync(h.intentPath), false)
  assert.equal(h.guarded, false)
  t.mock.timers.tick(100)
  h.emit('update-downloaded', { version: nextVersion })
  await h.controller.installBrowserShellUpdate()
  t.mock.timers.tick(150)
  assert.equal(h.installCount, 0, 'a failed installation must not subsequently quit without its snapshot')
  t.mock.timers.tick(100)
  assert.equal(h.installCount, 1, 'only the new installation should run')
  assert.equal(existsSync(h.intentPath), true)
})

test('native updater failure after quitAndInstall clears the snapshot', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness(t, { ready: true, realSdk: true })
  await h.controller.installBrowserShellUpdate()
  t.mock.timers.tick(250)
  assert.equal(h.installCount, 1)
  h.emit('error', new Error('Native installer failed'))
  assert.equal(existsSync(h.intentPath), false)
  assert.equal(h.guarded, false)
  h.select('work')
  assert.deepEqual(await h.restart(), ['work'])
})

test('native window veto disarms update restart, preserves download and allows an explicit retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness(t, { ready: true, realSdk: true })
  await h.controller.installBrowserShellUpdate()
  t.mock.timers.tick(250)
  assert.equal(h.installCount, 1)
  h.vetoRestart()
  assert.equal(h.guarded, false, 'Native veto must release the Radius restart-close guard')
  assert.equal(existsSync(h.intentPath), false)
  assert.equal(h.updates.getState().installInProgress, false)
  assert.equal(h.updates.getState().canInstall, true, 'A veto must not discard the verified download')
  h.select('work')
  await h.controller.installBrowserShellUpdate()
  assert.equal(h.prepareCount, 2, 'Retry must save the currently selected profile again')
  t.mock.timers.tick(250)
  assert.equal(h.installCount, 2)
  assert.equal(h.guarded, true)
})

test('a native veto before delayed install fires cancels the old timer and ordinary close is a no-op', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness(t, { ready: true, realSdk: true })
  h.vetoRestart()
  assert.equal(h.updates.getState().canInstall, true)
  await h.controller.installBrowserShellUpdate()
  h.vetoRestart()
  t.mock.timers.tick(250)
  assert.equal(h.installCount, 0)
  assert.equal(h.guarded, false)
  assert.equal(existsSync(h.intentPath), false)
})

/** Radius's window closer with one window that is still closing, as a Space
 * host is while it closes its runtimes. */
function closingWindows() {
  const { UpdateRestartWindowClose } = loadModule('main/windows/update-restart-window-close.ts')
  let closes = 0
  const closer = new UpdateRestartWindowClose(() => [{ isDestroyed: () => false, close() { closes++ } }])
  return { closer, closes: () => closes }
}
const settled = () => new Promise(resolve => setImmediate(resolve))

test('update restart asks the updater only after every window has closed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const windows = closingWindows()
  const h = harness(t, { ready: true, realSdk: true, closeWindows: windows.closer })
  await h.controller.installBrowserShellUpdate()
  t.mock.timers.tick(250)
  await settled()
  assert.equal(windows.closes(), 1, 'Radius closes its own windows')
  assert.equal(h.installCount, 0, 'The updater must not run its own close pass over a deferring Space host')
  assert.equal(h.guarded, true)
  assert.equal(h.updates.getState().installInProgress, true)

  assert.equal(windows.closer.allClosed(), true, 'window-all-closed belongs to the restart, not an ordinary quit')
  await settled()
  assert.equal(h.installCount, 1, 'With no window left the updater is asked exactly once')
  assert.equal(h.guarded, true, 'The quit that follows is still the update restart')
  assert.equal(existsSync(h.intentPath), true)
})

test('a veto while update restart windows are closing never reaches the updater', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const windows = closingWindows()
  const h = harness(t, { ready: true, realSdk: true, closeWindows: windows.closer })
  await h.controller.installBrowserShellUpdate()
  t.mock.timers.tick(250)
  await settled()
  h.vetoRestart()
  await settled()
  assert.equal(h.installCount, 0)
  assert.equal(h.guarded, false)
  assert.equal(existsSync(h.intentPath), false)
  assert.equal(h.updates.getState().canInstall, true, 'A veto must not discard the verified download')
  assert.equal(windows.closer.allClosed(), false, 'Closing the last window later is an ordinary quit')
  const { getNativeUpdatePresentation, getNativeSidebarUpdatePresentation } = loadModule('shared/updates/native-update-presentation.ts')
  const cancelled = h.controller.getBrowserShellUpdateState()
  assert.match(cancelled.message, /Restart cancelled/)
  assert.equal(getNativeUpdatePresentation(cancelled).detail, cancelled.message)
  assert.equal(getNativeSidebarUpdatePresentation(cancelled).tooltip, cancelled.message)

  await h.controller.installBrowserShellUpdate()
  t.mock.timers.tick(250)
  await settled()
  assert.equal(windows.closes(), 2, 'An explicit retry runs a fresh close pass')
  assert.equal(windows.closer.allClosed(), true)
  await settled()
  assert.equal(h.installCount, 1)
})
