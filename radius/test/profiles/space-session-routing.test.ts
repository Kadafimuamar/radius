import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { EventEmitter } from 'node:events'
import { spaceForInitialBrowserWindow } from '../../src/main/features/profiles/window-manager/profile-space-selection'
import { SpaceRegistry } from '../../src/main/features/profiles/registry/space-registry'
import { ProfileSpacesController, ProfileSpaceSwitchCancelledError, ProfileSpaceReadinessDeferredError } from '../../src/main/features/profiles/window-manager/profile-spaces-controller'
import { SpaceSessionRouter } from '../../src/main/features/profiles/window-manager/space-session-router'
import { isNewtabUrl } from '../../src/shared/internal-pages/urls'
import { preparedSpaceHasContent } from '../../src/main/features/profiles/window-manager/prepared-space-session'
import { flushBrowserSessionsBeforeQuit } from '../../src/main/windows/browser-session-quit'
import { loadSpaceSessionRouting } from './fixtures/space-session-routing-harness'
import { orderBrowserShellProfileWindowsForStartup, tabSessionSnapshotForProfileWindow, type BrowserShellProfileTabSessionSnapshot, type BrowserShellTabSessionSnapshot } from '../../src/shared/tabs/tab-session'

test('an explicit new window never falls back to another Space within the same Profile', () => {
  const saved: BrowserShellProfileTabSessionSnapshot = { version: 3, lastActiveWindowId: 'space:old:window',
    windows: [{ id: 'space:old:window', updatedAt: 1, activeTabId: 'old', groups: [],
      tabs: [{ id: 'old', url: 'https://example.test/old-space' }] }] }
  assert.equal(tabSessionSnapshotForProfileWindow(saved, 'space:new:window'), null)
  assert.equal(tabSessionSnapshotForProfileWindow(saved, 'missing-legacy-window'), null)
  assert.equal(tabSessionSnapshotForProfileWindow(saved, 'space:old:window')?.tabs[0].id, 'old')
  assert.equal(tabSessionSnapshotForProfileWindow(saved)?.tabs[0].id, 'old', 'legacy profile-only lookups still choose the active window')
})

test('confirmed creation persists one Space and retries selection without duplicating it', async () => {
  const source = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
  const start = source.indexOf('async function createBrowserSpace(')
  const end = source.indexOf('\nfunction beginBrowserSpaceCreation', start)
  assert(start >= 0 && end > start)
  const code = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  let writes = 0, attempts = 0, fail = true
  const profile = { id: 'work', name: 'Work', avatar: '', partition: 'persist:work', createdAtMs: 1 }
  const spaceRegistry = new SpaceRegistry({ profiles: () => [profile], load: () => null, save() { writes++ } })
  spaceRegistry.list(); writes = 0
  const input = { profileId: 'work', name: 'Research', color: 'purple' }
  const window = { id: 1 }
  const outcomes: Array<{ outcome: string; attributes: { reusedDraft?: boolean; rolledBack?: boolean } }> = []
  const beginSpaceOperation = () => ({ finish: (outcome: string, attributes: { reusedDraft?: boolean; rolledBack?: boolean }) => outcomes.push({ outcome, attributes }) })
  const context = vm.createContext({ beginSpaceOperation, ProfileSpaceSwitchCancelledError, spaceRegistry, createdSpaceDrafts: new Map(),
    profileSpaces: { prepareSurface: async () => {} },
    spaceForWindow: () => spaceRegistry.get('work'), getWindowContext: () => ({ mode: 'browser' }),
    refreshNativeProfileSpaces() {}, selectBrowserSpace: async (source: unknown, id: string) => {
      assert.equal(source, window); assert.notEqual(id, 'work'); attempts++
      if (fail) throw new Error('Cannot show window')
    },
    window, input,
  })
  vm.runInContext(code, context)
  await assert.rejects(vm.runInContext('createBrowserSpace(window, input, "draft-1")', context), /Cannot show window/)
  assert.equal(writes, 1)
  assert.equal(spaceRegistry.list().length, 2)
  fail = false
  const created = await vm.runInContext('createBrowserSpace(window, input, "draft-1")', context)
  assert.equal(created.profileId, 'work')
  assert.equal(writes, 1)
  assert.equal(attempts, 2)
  await assert.rejects(vm.runInContext('createBrowserSpace(window, {...input, name:"Different"}, "draft-1")', context), /already created/)
  assert.equal(writes, 1)
  assert.deepEqual(outcomes.map(entry => entry.outcome), ['failed', 'succeeded', 'failed'])
  assert.equal(outcomes[1].attributes.reusedDraft, true)
})

for (const stage of ['prepare', 'select', 'claimed'] as const) test(`cancelling creation during ${stage} retires only the unfinished draft`, async () => {
  const source = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
  const start = source.indexOf('async function createBrowserSpace(')
  const end = source.indexOf('\nfunction beginBrowserSpaceCreation', start)
  const code = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const registry = new SpaceRegistry({ profiles: () => [{ id: 'work', name: 'Work', avatar: '', partition: 'persist:work', createdAtMs: 1 }],
    load: () => null, save() {} })
  registry.list()
  const drafts = new Map()
  const aborted = new AbortController()
  let finish!: () => void, entered!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  let stalling = true
  const selected: string[] = [], cancelled: string[] = []
  const outcomes: Array<{ outcome: string; attributes: { reusedDraft?: boolean; rolledBack?: boolean } }> = []
  const beginSpaceOperation = () => ({ finish: (outcome: string, attributes: { reusedDraft?: boolean; rolledBack?: boolean }) => outcomes.push({ outcome, attributes }) })
  const context = vm.createContext({ beginSpaceOperation, ProfileSpaceSwitchCancelledError, spaceRegistry: registry, createdSpaceDrafts: drafts,
    profileSpaces: {
      prepareSurface: async () => { if (stalling && stage === 'prepare') { entered(); await pending } },
      cancelPending: (windowId: number, id: string) => { assert.equal(windowId, 1); cancelled.push(id) },
      discardUnclaimedSpace: () => stage !== 'claimed',
    },
    spaceForWindow: () => registry.get('work'), getWindowContext: () => ({ mode: 'browser' }),
    refreshNativeProfileSpaces() {}, selectBrowserSpace: async (_: unknown, id: string, signal: AbortSignal) => {
      if (stalling) { assert.equal(signal, aborted.signal); entered(); await pending; signal.throwIfAborted() }
      selected.push(id)
    }, window: { id: 1 }, input: { profileId: 'work', name: 'Research', color: 'purple' }, signal: aborted.signal,
  })
  vm.runInContext(code, context)
  const first = vm.runInContext('createBrowserSpace(window, input, "old", signal)', context)
  const rejected = assert.rejects(first, { name: 'AbortError' })
  await started
  const oldId = drafts.get('1:old').space.id
  aborted.abort()
  await rejected // Cancellation must finish even while readiness is unresolved.
  assert.deepEqual(cancelled, [oldId])
  assert.equal(Boolean(registry.get(oldId)), stage === 'claimed')
  assert.equal(drafts.has('1:old'), stage === 'claimed')
  stalling = false
  const newer = await vm.runInContext('createBrowserSpace(window, input, "new")', context)
  finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(selected, [newer.id], 'Old readiness must never select a cancelled Space')
  assert(registry.get(newer.id))
  assert.equal(drafts.get('1:new').completed, true)
  assert.deepEqual(outcomes.map(entry => entry.outcome), ['cancelled', 'succeeded'])
  assert.equal(outcomes[0].attributes.rolledBack, stage !== 'claimed')
})

test('startup restores only the selected Space, even with several windows in the shared Profile', async () => {
  const source = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
  const start = source.indexOf('async function restoreInitialBrowserWindows(')
  const end = source.indexOf('\nasync function ', start + 1)
  assert(start >= 0 && end > start)
  // Parse the declaration range so subsequent non-async declarations are not included.
  const tree = ts.createSourceFile('main.ts', source.slice(start, end), ts.ScriptTarget.Latest, true)
  const declaration = tree.statements[0]
  const code = ts.transpileModule(declaration.getText(tree), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const registry = new SpaceRegistry({ profiles: () => [{ id: 'work', name: 'Work', avatar: '', partition: 'persist:work', createdAtMs: 1 }],
    load: () => null, save() {} })
  const selected = registry.create({ profileId: 'work', name: 'Research', color: 'purple' })
  const ownId = registry.newWindowSessionId(selected.id)
  const windows = [{ id: 'legacy', tabs: [] }, { id: ownId, tabs: [] }]
  const restored: string[] = []
  const context = vm.createContext({ spaceForInitialBrowserWindow, startupDebug() {}, restoreUpdateRestartBrowserWindows: async () => false,
    getSpaceSessionRouter: () => ({ additionalStartupRoots: () => [] }), reserveBrowserSessionRestore() {},
    readLastActiveSpace: () => selected.id, spaceRegistry: registry, resolveProfileId: () => 'work',
    readTabSessionWindows: (id: string) => { assert.equal(id, 'work'); return windows },
    restoreProfileBrowserWindows: async (id: string, rows: typeof windows) => {
      assert.equal(id, 'work'); restored.push(...rows.map(row => row.id))
    }, createAndRegisterManagedWindow() { throw new Error('Should restore the selected Space') },
  })
  vm.runInContext(code, context)
  await vm.runInContext('restoreInitialBrowserWindows()', context)
  assert.deepEqual(restored, [ownId])
})

function mainRestoreFixture(update: boolean) {
  const profiles = ['default', 'work'].map(id => ({ id, name: id, avatar: '', partition: `persist:${id}`, createdAtMs: 1 }))
  const registry = new SpaceRegistry({ profiles: () => profiles, load: () => null, save() {} })
  const rows: BrowserShellProfileTabSessionSnapshot['windows'] = [99, 1, 1, 1, 2, 1].map((count, i) => ({
    id: `legacy-${i}`, updatedAt: i, tabs: Array.from({ length: count }, (_, tab) => ({ id: `tab-${i}-${tab}`, url: `https://example.test/${tab}` })),
    groups: [], activeTabId: `tab-${i}-0`,
  }))
  const roots = Array.from({ length: 5 }, (_, i) => ({ id: registry.newWindowSessionId('work'), updatedAt: i,
    tabs: [{ id: `work-${i}`, url: 'https://work.test' }], groups: [], activeTabId: `work-${i}` }))
  const snapshots = new Map<string, BrowserShellProfileTabSessionSnapshot>([
    ['default', { version: 3, lastActiveWindowId: rows[0].id, windows: rows }],
    ['work', { version: 3, lastActiveWindowId: roots[4].id, windows: roots }],
  ])
  const router = new SpaceSessionRouter({ load: () => null, save() {}, spaces: () => registry.list(),
    readProfile: id => snapshots.get(id) ?? null, spaceForSession: (profile, id) => registry.spaceForSession(profile, id),
    newSessionId: id => registry.newWindowSessionId(id), report() {} })
  const windows: TestWindow[] = [], sessionIds = new Map<number, string>(), windowProfiles = new Map<number, string>()
  class TestWindow extends EventEmitter {
    id = windows.length + 1
    webContents = { getURL: () => 'radius://chat', isDestroyed: () => false }
    snapshot?: BrowserShellTabSessionSnapshot
    constructor(snapshot?: BrowserShellTabSessionSnapshot) { super(); this.snapshot = snapshot; windows.push(this) }
    isDestroyed() { return false }
    isVisible() { return false }
    getNormalBounds() { return { x: 0, y: 0, width: 800, height: 600 } }
  }
  const unpersisted = new Set<number>()
  const context: Record<string, unknown> = {
    console, startupDebug() {}, recordUpdateRestartReadiness() {}, spaceRegistry: registry,
    externalLinkWindowHistory: { observe() {} },
    getSpaceSessionRouter: () => router, getTabSessionWindowId: (id: number) => sessionIds.get(id),
    profileRegistry: { getProfile: (id: string) => profiles.find(p => p.id === id), markOpened() {} },
    profileWindowManager: { getWindowProfileId: (id: number) => windowProfiles.get(id), registerWindow: (profile: string, window: TestWindow) => windowProfiles.set(window.id, profile) },
    BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => windows },
    resolveProfileId: (id?: string) => id ?? 'default', readLastActiveSpace: () => 'work',
    readTabSessionWindows: (id: string) => orderBrowserShellProfileWindowsForStartup(snapshots.get(id)!.windows, snapshots.get(id)!.lastActiveWindowId),
    readTabSessionProfile: (id: string) => snapshots.get(id) ?? null,
    waitForRestoredBrowserWindowExtensions: async () => {},
    consumeUpdateRestartRestoreIntent: () => update ? { createdAt: 1, windows: roots.map(row => ({ profileId: 'work', tabSessionWindowId: row.id, snapshot: row })) } : null,
    profileIdShouldPersistBrowserState: () => true,
    createManagedWindow: (options: { browserTabSessionWindow?: BrowserShellTabSessionSnapshot; tabSessionWindowId: string; beforeLoad(window: TestWindow): void }) => {
      const window = new TestWindow(options.browserTabSessionWindow)
      sessionIds.set(window.id, options.tabSessionWindowId)
      options.beforeLoad(window)
      return window
    },
    refreshApplicationMenu() {}, attachProfileSpacePresentation() {}, profileSpaceHost: (window: TestWindow) => window,
    spaceIdsByWindow: new Map(), speculativeSpaceWindows: new Set(), unpersistedSpaceWindows: unpersisted,
    stableProfileWindowEnabled: true, getWindowContext: () => ({ mode: 'browser' }), isNewtabUrl, preparedSpaceHasContent,
    withProfileNewtabOverride: () => null,
    flushTabSessionForWindow: async () => true,
    deletingProfileId: null, ProfileSpaceReadinessDeferredError,
    ensureBrowserPresentationSurface() {},
  }
  const api = loadSpaceSessionRouting(context)
  const controller = new ProfileSpacesController<TestWindow>({
    spaceId: window => api.spaceForWindow(window)?.id ?? null, hasSpace: id => Boolean(registry.get(id)),
    create: (id, source) => api.createSpaceRuntime(id, source), ready: async () => {}, present: async () => {}, selected() {},
    collection: { ids: () => registry.list().map(space => space.id), create: (id, source) => api.createSpaceRuntime(id, source, true),
      discard() {}, changed() {}, claimed: window => api.claimSpaceSession(window) },
  })
  // vm contexts retain the object; install the controller before executing.
  context.profileSpaces = controller
  return { api, controller, windows, roots, sessionIds, unpersisted, TestWindow, router, registry, context }
}

for (const update of [false, true]) test(`${update ? 'update' : 'ordinary'} startup uses the real main routing path and preserves the foreground 99-tab session`, async () => {
  const f = mainRestoreFixture(update)
  await f.api.restoreInitialBrowserWindows()
  const rootWindows = [...f.windows]
  await Promise.all(rootWindows.map(window => f.controller.prepareAllSpaces(window)))
  const foreground = rootWindows.at(-1)!
  const selected = await f.controller.switchTo(foreground, 'default')
  assert.equal(selected.window.snapshot?.tabs.length, 99)
  assert.equal(f.sessionIds.get(selected.window.id), 'legacy-0')
  assert.equal(f.windows.length, rootWindows.length * 2, 'every restored surface prepares both Spaces at startup')
  assert.equal(new Set(f.windows.map(window => f.sessionIds.get(window.id))).size, f.windows.length)
  // Later demand still restores each surface's own session, without stealing
  // the foreground surface's already claimed 99-tab window.
  await Promise.all(rootWindows.map(window => f.controller.prepareSpace(window, 'default')))
  assert.equal(f.windows.length, rootWindows.length * 2)
  assert.equal(selected.window.snapshot?.tabs.length, 99)
})

for (const update of [false, true]) test(`${update ? 'update' : 'ordinary'} recovery restores saved selected-Space tabs omitted from initial roots`, async () => {
  const f = mainRestoreFixture(update)
  const omitted = f.roots[0]
  if (update) f.context.consumeUpdateRestartRestoreIntent = () => ({ createdAt: 1, windows: f.roots.slice(1).map(row => ({
    profileId: 'work', tabSessionWindowId: row.id, snapshot: row,
  })) })
  else f.context.readTabSessionWindows = () => f.roots.slice(1)
  await f.api.restoreInitialBrowserWindows()
  const recovered = f.windows.find(window => f.sessionIds.get(window.id) === omitted.id)
  assert(recovered, 'The saved selected-Space session needs its recovered root')
  assert.deepEqual(recovered.snapshot?.tabs, omitted.tabs, 'A saved recovery root cannot be replaced by an empty placeholder')
})

test('the actual persistence gate excludes untouched placeholders and promotes user/background work', async () => {
  const f = mainRestoreFixture(false)
  const window = new f.TestWindow()
  const blank: BrowserShellTabSessionSnapshot = { version: 3,
    tabs: [{ id: 'new', url: 'radius://chat/', metadata: { radius: { coreSurface: { surfaceName: 'chat' }, tabExtras: { profileId: 'work' } } } }],
    groups: [], activeTabId: 'new', layout: { slots: [{ id: 'slot', root: { id: 'leaf', kind: 'leaf', tabId: 'new' } }], activeSlotId: 'slot', focusedCellId: 'leaf' } }
  f.unpersisted.add(window.id)
  assert.equal(f.api.shouldPersistWindowTabSession(window), true, 'Prepared windows must receive the final flush')
  assert.equal(f.api.shouldSkipPreparedSpaceSnapshot(window, blank), true)
  assert.equal(f.api.shouldSkipPreparedSpaceSnapshot(window, { ...blank, tabs: [{ id: 'new', url: 'https://example.test/' }] }), false)
  assert.equal(f.api.shouldSkipPreparedSpaceSnapshot(window, { ...blank, tabs: [blank.tabs[0], { ...blank.tabs[0], id: 'another' }] }), false)
  assert.equal(f.api.shouldSkipPreparedSpaceSnapshot(window, { ...blank, tabs: [{ ...blank.tabs[0], metadata: { radius: { chat: { conversationId: 'existing' } } } }] }), false)
  f.api.claimSpaceSession(window)
  assert.equal(f.api.shouldSkipPreparedSpaceSnapshot(window, blank), false)
  // Restored hidden sessions were never classified as unsaved placeholders.
  assert.equal(f.api.shouldSkipPreparedSpaceSnapshot(new f.TestWindow(blank), blank), false)
})

test('quit and update flush prepared Spaces so a pending background mutation cannot miss the save debounce', async () => {
  const f = mainRestoreFixture(false)
  const research = f.registry.create({ profileId: 'work', name: 'Research', color: 'purple' })
  await f.api.restoreInitialBrowserWindows()
  await Promise.all(f.windows.filter(window => f.roots.some(root => root.id === f.sessionIds.get(window.id)))
    .map(window => f.controller.prepareSpace(window, research.id)))
  const prepared = f.windows.find(window => f.api.spaceForWindow(window)?.id === research.id)!
  assert(f.unpersisted.has(prepared.id))
  const flushed: number[] = []
  const failures: string[] = []
  const restartPhases: string[] = []
  let metadataFlushes = 0
  Object.assign(f.context, {
    flushDeferredJsonWrites: async () => { metadataFlushes++ },
    recordUpdateRestartReadiness: (phase: string) => restartPhases.push(phase),
    quitDiagnostics: { setPhase() {}, record() {}, step<T>(_name: string, work: () => T) { return work() } },
    flushTabSessionForWindow: async (window: { id: number }) => { flushed.push(window.id); return true },
    reportTabSessionFailure: (operation: string) => failures.push(operation),
    clearUpdateRestartRestoreIntent() {}, writeUpdateRestartRestoreIntent: () => true,
    readTabSessionSnapshot: () => null, flushBrowserSessionsBeforeQuit,
    flushSessionsStorage() {}, liveWindowSessions: () => [],
  })
  await f.api.prepareUpdateRestartBrowserRestore('next')
  assert.equal(metadataFlushes, 1, 'update restart must persist the latest selected Space')
  assert.deepEqual(restartPhases, ['prepare', 'flushed', 'intent-written'])
  assert(flushed.includes(prepared.id), 'Update flush must not skip a pending prepared-space mutation')
  flushed.length = 0
  await f.api.prepareAppQuit()
  assert.equal(metadataFlushes, 2, 'ordinary quit must flush runtime metadata too')
  assert(flushed.includes(prepared.id), 'Ordinary quit must flush the same pending mutation')
  assert.equal(failures.length, 0)
})

test('a Space page still on the sign-in screen is not a startup persistence failure', async () => {
  const f = mainRestoreFixture(false), failures: string[] = [], logged: unknown[] = []
  Object.assign(f.context, {
    profileSpaces: { prepareSurface: async () => { throw new ProfileSpaceReadinessDeferredError() } },
    reportTabSessionFailure: (operation: string) => failures.push(operation),
    console: { error: (...args: unknown[]) => logged.push(args) },
  })
  f.api.createAndRegisterManagedWindow({ profileId: 'work' })
  await Promise.resolve()
  assert.deepEqual(failures, [])
  assert.deepEqual(logged, [])
})

test('asynchronous Space collection startup failure reaches Sentry once, through the Space lifecycle operation', async () => {
  // The real controller reports a rejected collection as a failed
  // prepare-collection operation; beginSpaceOperation sends that to Sentry
  // (see test/observability/space-lifecycle.test.ts). Startup must not report it
  // again as a tab-session persistence failure (RADIUS-9Y, #1345).
  const f = mainRestoreFixture(false), failures: string[] = [], logged: unknown[] = []
  const outcomes: Array<[string, string]> = []
  const spaces = new ProfileSpacesController<InstanceType<typeof f.TestWindow>>({
    beginOperation: operation => ({ finish: outcome => { outcomes.push([operation, outcome]) } }),
    spaceId: window => f.api.spaceForWindow(window)?.id ?? null, hasSpace: id => Boolean(f.registry.get(id)),
    create: (id, source) => f.api.createSpaceRuntime(id, source),
    ready: async () => { throw new Error('Native Space unavailable') }, present: async () => {}, selected() {},
    collection: { ids: () => f.registry.list().map(space => space.id), create: (id, source) => f.api.createSpaceRuntime(id, source, true),
      discard() {}, changed() {}, claimed: window => f.api.claimSpaceSession(window) },
  })
  Object.assign(f.context, {
    profileSpaces: spaces,
    reportTabSessionFailure: (operation: string) => failures.push(operation),
    console: { error: (...args: unknown[]) => logged.push(args) },
  })
  f.api.createAndRegisterManagedWindow({ profileId: 'work' })
  for (let i = 0; i < 20 && !logged.length; i++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(outcomes, [['prepare-collection', 'failed']])
  assert.deepEqual(failures, [], 'not duplicated as a tab-session persistence failure')
  assert.equal(logged.length, 1)
})
