import { app, BrowserWindow, ipcMain, session } from 'electron'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SpaceRegistry } from '../../../src/main/features/profiles/registry/space-registry'
import { createSpaceSessionRouter } from '../../../src/main/features/profiles/window-manager/space-session-store'
import { preparedSpaceHasContent } from '../../../src/main/features/profiles/window-manager/prepared-space-session'
import * as store from '../../../src/main/features/tabs/tab-session-store'
import { TAB_SESSION_FLUSH_COMPLETE_CHANNEL, TAB_SESSION_FLUSH_REQUEST_EVENT } from '../../../src/shared/tabs/tab-session'
import type { BrowserShellTabSessionSnapshot } from '../../../src/shared/tabs/tab-session'
import { loadSpaceSessionRouting } from './space-session-routing-harness'

const dir = process.env.RADIUS_SESSION_TEST_DIR!
const report: Record<string, unknown> = { passed: false, electron: process.versions.electron, scenarios: [] }
const events: unknown[] = []
Object.assign(globalThis, { __sessionTestSentry: { addBreadcrumb: (data: unknown) => events.push(data), captureMessage: (message: string, data: unknown) => events.push({ message, data }) } })
app.setPath('userData', join(dir, 'owned-profile'))
app.setActivationPolicy('accessory')
app.on('window-all-closed', () => {})
const timeout = setTimeout(() => finish(new Error('Native read-failure fixture timed out')), 45_000)
function finish(error?: unknown) {
  clearTimeout(timeout)
  report.passed = !error
  if (error) report.error = String(error instanceof Error ? error.stack : error)
  report.events = events
  writeFileSync(join(dir, 'result.json'), JSON.stringify(report, null, 2))
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  app.exit(error ? 1 : 0)
}

app.whenReady().then(async () => {
  assert.equal(process.versions.electron, process.env.RADIUS_EXPECTED_ELECTRON_VERSION)
  const profiles = ['default', 'work'].map(id => ({ id, name: id, avatar: '', partition: `persist:read-failure-${id}`, createdAtMs: 1 }))
  const profileRegistry = { getProfile: (id: string) => profiles.find(p => p.id === id), getDefaultProfileId: () => 'default', markOpened() {} }
  Object.assign(globalThis, { __sessionTestProfileRegistry: profileRegistry })
  const registry = new SpaceRegistry({ profiles: () => profiles, load: () => null, save() {} })
  const native = session.fromPartition(profiles[0].partition)
  const windowProfiles = new Map<number, string>(), spaceIds = new Map<number, string>()
  const renderer = readFileSync(join(dir, 'renderer.cjs'), 'utf8')
  let api: ReturnType<typeof loadSpaceSessionRouting>
  store.registerTabSessionHandlers(id => windowProfiles.get(id) ?? null, {
    shouldSkipWindowSnapshot: (window, snapshot) => api.shouldSkipPreparedSpaceSnapshot(window, snapshot),
    didPersistWindow: window => api.didPersistWindowTabSession(window),
  })
  const scenarios: Array<Record<string, unknown>> = []
  for (const failure of ['native-error', 'invalid-snapshot', 'api-unavailable', 'empty']) {
    const makeSaved = (id: string, count: number, offset: number): Electron.BrowserTabSessionWindow => ({ id, updatedAt: 1, groups: [], activeTabId: `${id}-0`,
      tabs: Array.from({ length: count }, (_, i) => ({ id: `${id}-${i}`, browserTabId: offset + i,
        url: `data:text/html,<title>${id} tab ${i}</title>`, restoreDisposition: i ? 'on-demand' : 'immediate' })),
    })
    const own = makeSaved('legacy-owned', 3, 200), other = makeSaved('legacy-other-surface', 4, 300)
    if (failure === 'empty') native.clearBrowserTabSession()
    else native.setBrowserTabSession({ version: 3, windows: [own, other], lastActiveWindowId: other.id })
    const rootRef = { profileId: 'work', spaceId: 'work', sessionId: registry.newWindowSessionId('work'), durable: true }
    const ownRef = { profileId: 'default', spaceId: 'default', sessionId: own.id, durable: true }
    const otherRef = { ...ownRef, sessionId: other.id }
    const associationsPath = join(app.getPath('userData'), 'browser-shell-space-sessions.json')
    const initialAssociations = JSON.stringify({ version: 1, surfaces: failure === 'empty' ? [[rootRef]] : [[rootRef, ownRef], [otherRef]] })
    writeFileSync(associationsPath, initialAssociations)
    const loads = new Map<number, Promise<unknown>>()
    const created: BrowserWindow[] = []
    const context: Record<string, unknown> = { ...store, console, performance, ipcMain, setTimeout, clearTimeout,
      profileSpaces: { claim() {} }, hasNativeBrowserShellMounted: () => true,
      TAB_SESSION_FLUSH_COMPLETE_CHANNEL, TAB_SESSION_FLUSH_REQUEST_EVENT,
      spaceSessionRouter: undefined, createSpaceSessionRouter, spaceRegistry: registry, profileRegistry,
      profileWindowManager: { getWindowProfileId: (id: number) => windowProfiles.get(id),
        registerWindow: (id: string, window: BrowserWindow) => windowProfiles.set(window.id, id) },
      BrowserWindow, resolveProfileId: (id?: string) => id ?? 'default', startupDebug() {},
      spaceIdsByWindow: spaceIds, speculativeSpaceWindows: new Set(), unpersistedSpaceWindows: new Set(),
      stableProfileWindowEnabled: true, getWindowContext: () => ({ mode: 'browser' }), preparedSpaceHasContent,
      profileSpaceHost: (window: BrowserWindow) => window, refreshApplicationMenu() {},
      attachProfileSpacePresentation: (source: BrowserWindow, target: BrowserWindow) => {
        assert.equal(target.setBrowserWindowPresentationHost(source), true)
      },
      createManagedWindow: (options: { profileId: string; browserTabSessionWindow?: BrowserShellTabSessionSnapshot; tabSessionWindowId: string; beforeLoad(window: BrowserWindow): void }) => {
        const profile = profileRegistry.getProfile(options.profileId)!
        const window = new BrowserWindow({ show: false, width: 800, height: 600, profilePersistentTabs: false,
          browserTabSessionWindow: options.browserTabSessionWindow,
          browserTabSessionOptions: { partition: profile.partition, maxTabs: options.browserTabSessionWindow?.tabs.length || 1 },
          webPreferences: { partition: profile.partition, contentviewTag: true, nodeIntegration: true, contextIsolation: false, sandbox: false } })
        created.push(window)
        store.assignTabSessionWindowId(window.id, options.tabSessionWindowId)
        options.beforeLoad(window)
        loads.set(window.id, window.loadURL('data:text/html,<title>Owned read-failure fixture</title>')
          .then(() => window.webContents.executeJavaScript(renderer)))
        return window
      },
    }
    api = loadSpaceSessionRouting(context, join(process.env.RADIUS_SESSION_TEST_ROOT!, 'src/main/index.ts'), ['getSpaceSessionRouter', 'requestTabSessionFlush', 'flushTabSessionForWindow'])
    const source = new BrowserWindow({ show: false, width: 800, height: 600 })
    windowProfiles.set(source.id, 'work'); spaceIds.set(source.id, 'work')
    store.assignTabSessionWindowId(source.id, rootRef.sessionId)
    const initialSnapshot = store.readTabSessionProfile('default', true)
    const descriptor = Object.getOwnPropertyDescriptor(native, 'getBrowserTabSession')
    const original = native.getBrowserTabSession
    let faultReadCount = 0
    if (failure !== 'empty') Object.defineProperty(native, 'getBrowserTabSession', { configurable: true, value: failure === 'api-unavailable' ? undefined : () => {
      faultReadCount++
      if (failure === 'native-error') throw new Error('Injected transient native read failure')
      return { malformed: true }
    } })
    let target: BrowserWindow | undefined, rejected: unknown
    try { target = api.createSpaceRuntime('default', source, true) }
    catch (error) { rejected = error }
    finally {
      if (descriptor) Object.defineProperty(native, 'getBrowserTabSession', descriptor)
      else { delete (native as unknown as Record<string, unknown>).getBrowserTabSession; assert.equal(native.getBrowserTabSession, original) }
    }
    const createdDuringFailure = created.length
    if (target) {
      await loads.get(target.id)
      api.claimSpaceSession(target)
      assert.equal(await api.flushTabSessionForWindow(target), true)
    }
    const afterFailure = store.readTabSessionProfile('default', true)
    const preserved = failure === 'empty' || JSON.stringify(afterFailure) === JSON.stringify(initialSnapshot)
    const associationsPreserved = failure === 'empty' || JSON.stringify(JSON.parse(readFileSync(associationsPath, 'utf8'))) === initialAssociations
    if (!target) { target = api.createSpaceRuntime('default', source, true); await loads.get(target.id) }
    const scenario = { failure, rejected: rejected ? String(rejected) : null, faultReadCount, createdDuringFailure,
      preserved, associationsPreserved, nativeTabsAfterRetry: target.getBrowserTabs().length,
      targetSessionId: store.getTabSessionWindowId(target.id),
      savedTabsAfterFailure: afterFailure?.windows.find(window => window.id === own.id)?.tabs.length ?? 0,
      otherSurfaceTabs: afterFailure?.windows.find(window => window.id === other.id)?.tabs.length ?? 0 }
    scenarios.push(scenario)
    report.scenarios = scenarios
    for (const window of [...created, source]) window.destroy()
  }
  for (const scenario of scenarios) {
    if (scenario.failure === 'empty') {
      assert.equal(scenario.rejected, null)
      assert.equal(scenario.nativeTabsAfterRetry, 1, 'Confirmed empty profile gets its normal placeholder')
    } else {
      assert(scenario.rejected, `${scenario.failure}: unknown saved state must reject restoration`)
      assert.equal(scenario.createdDuringFailure, 0, 'No replacement runtime may own the unreadable session ID')
      assert.equal(scenario.preserved, true)
      assert.equal(scenario.associationsPreserved, true)
      assert.equal(scenario.nativeTabsAfterRetry, 3)
      assert.equal(scenario.targetSessionId, 'legacy-owned')
      assert.equal(scenario.otherSurfaceTabs, 4, 'Never steal the last-active session from another surface')
    }
  }
}).then(() => finish(), finish)
