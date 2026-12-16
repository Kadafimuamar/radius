import { PRODUCT_ANALYTICS_NUX_STEPS } from '../../src/shared/product-analytics/contracts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { browserPromptsSuppressed, suppressBrowserPrompts } from '../../src/main/features/browser-surfaces/browser-prompt-suppression'
import { defaultSpaceLook, parseSpaceLook, type SpaceLook } from '../../src/shared/profiles/space-look'
import { nuxInitialBrowserSession } from '../../src/main/features/nux/nux-bootstrap-profile'

const ts: typeof import('typescript') = createRequire(import.meta.url)('typescript')
const main = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
function functions(source: string, names: string[]): string {
  const file = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true)
  return names.map(name => {
    const fn = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name)
    assert.ok(fn, name)
    return fn.getText(file)
  }).join('\n')
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { resolve, promise }
}
function harness() {
  const events: string[] = []
  const host = { id: 1, isDestroyed: () => false, webContents: {} }
  const target = { id: 2, isDestroyed: () => false, webContents: {}, getNativeWindowHandle: () => Buffer.alloc(8) }
  const state = {
    exports: {} as { complete: (bridge: unknown) => Promise<void>; prepare: () => Promise<unknown> },
    startupNativeNuxPreparation: null,
    console: { warn: () => {} },
    startupNativeNuxBrowserWindow: host as typeof host | null,
    startupNativeNuxInProgress: true,
    startupNativeNuxAuthOnly: false,
    startupNativeNuxCompletionPending: false,
    startupNativeNuxCloseRequestedAsCompletion: false,
    startupNativeNuxGettingStartedSeeded: false,
    activeProfileSpaceWindow: () => host,
    resolveProfileId: () => 'imported-profile',
    nativeNuxAppearanceSpace: () => ({ id: 'imported-space' }),
    spaceRegistry: { get: () => ({ id: 'imported-space' }), list: () => [] },
    spaceForWindow: () => ({ id: 'original-space' }),
    stableProfileWindowEnabled: true,
    profileSpaces: {
      switchTo: async (_source?: unknown, _id?: string) => {
        await state.waitForSelectedSpace()
        events.push('switch-in-same-host')
        return { window: target }
      },
      prepareSpace: async () => { await state.waitForSelectedSpace(); return host },
      prepareAllSpaces: async () => { events.push('prepare-collection') },
    },
    waitForNativeBrowserShell: async () => {},
    waitForSelectedSpace: async () => { events.push('native-ready') },
    profileSpaceHost: () => host,
    populateNativeGettingStartedTabGroup: () => { events.push('seed'); return true },
    disposeNativeNuxPasswordSetup: () => { events.push('dispose') },
    nativeNuxImportLifecycle: { invalidate: () => { events.push('invalidate') } },
    nativeNuxPendingHarnessConnection: null,
    nativeNuxAnalytics: { stepFailed: () => { events.push('failed') } },
  }
  const code = ts.transpileModule(`${functions(main, ['prepareStartupNativeNuxBrowser', 'completeStartupNativeNuxInBrowserWindow'])}\nexports.complete = completeStartupNativeNuxInBrowserWindow; exports.prepare = prepareStartupNativeNuxBrowser`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  runInNewContext(code, state)
  const bridge = {
    updateNuxWindow: (_data: unknown) => true,
    showNuxConfirmation: () => { events.push('error'); return 0 },
    completeNuxInBrowserWindow: () => { events.push('fade'); return true },
    focusNuxWindow: () => { events.push('focus') },
  }
  return { state, events, bridge, complete: () => state.exports.complete(bridge) }
}

test('prepare the real native browser before fading; duplicate Return cannot complete twice', async () => {
  const h = harness(), pending = deferred()
  h.state.waitForSelectedSpace = async () => { h.events.push('native-ready'); await pending.promise }
  const first = h.complete()
  await new Promise(setImmediate)
  await h.complete()
  assert.equal(h.events.includes('fade'), false)
  pending.resolve(); await first
  assert.ok(h.events.indexOf('native-ready') < h.events.indexOf('fade'))
  assert.ok(h.events.indexOf('seed') < h.events.indexOf('fade'))
  await h.complete()
  assert.equal(h.events.filter(event => event === 'fade').length, 1)
  assert.equal(h.state.startupNativeNuxCloseRequestedAsCompletion, true)
})

test('returning auth handoff preserves the active Space and never seeds education tabs', async () => {
  const h = harness()
  h.state.startupNativeNuxAuthOnly = true
  await h.complete()
  assert.ok(h.events.includes('fade'))
  assert.ok(!h.events.includes('switch-in-same-host'))
  assert.ok(!h.events.includes('seed'))
})

test('final click consumes the prewarmed browser without repeating switch or readiness work', async () => {
  const h = harness()
  await h.state.exports.prepare()
  const preparationEvents = [...h.events]
  assert.equal(preparationEvents.includes('seed'), false, 'Speculation does not create education tabs')
  await h.complete()
  assert.deepEqual(h.events.slice(preparationEvents.length), ['seed', 'fade', 'dispose', 'invalidate'])
})

test('onboarding reveals the imported Space even while another Space is waiting for its sidebar', async () => {
  const h = harness(), currentSidebar = deferred(), unrelatedSidebar = deferred()
  h.state.waitForNativeBrowserShell = () => currentSidebar.promise
  h.state.profileSpaces.prepareAllSpaces = () => unrelatedSidebar.promise
  const completion = h.complete()
  try {
    await new Promise(setImmediate)
    assert.equal(h.events.includes('switch-in-same-host'), false)
    currentSidebar.resolve()
    await new Promise(setImmediate)
    assert.ok(h.events.includes('switch-in-same-host'))
    assert.ok(h.events.includes('fade'))
  } finally {
    currentSidebar.resolve()
    unrelatedSidebar.resolve()
    await completion
  }
})

test('a newer Space selection supersedes in-flight preparation and is the only one presented', async () => {
  const h = harness(), pending = deferred()
  h.state.waitForSelectedSpace = async () => { await pending.promise }
  const first = h.state.exports.prepare()
  await new Promise(setImmediate)
  h.state.nativeNuxAppearanceSpace = () => ({ id: 'second-space' })
  const second = h.state.exports.prepare()
  pending.resolve()
  assert.equal(await first, null)
  assert.ok(await second)
  const beforeClick = [...h.events]
  await h.complete()
  assert.equal(h.events.filter(event => event === 'switch-in-same-host').length, 2)
  assert.deepEqual(h.events.slice(beforeClick.length), ['seed', 'fade', 'dispose', 'invalidate'])
})

test('committed theme changes refresh preparation even for the same selected Space', async () => {
  const h = harness()
  let color = '#112233'
  h.state.nativeNuxAppearanceSpace = () => ({ id: 'imported-space', color })
  await h.state.exports.prepare()
  color = '#445566'
  await h.state.exports.prepare()
  assert.equal(h.events.filter(event => event === 'native-ready').length, 2)
  await h.complete()
  assert.equal(h.events.filter(event => event === 'native-ready').length, 2)
})

test('failed speculative preparation is retried by completion', async () => {
  const h = harness()
  h.state.waitForSelectedSpace = async () => { throw new Error('window not ready') }
  await assert.rejects(h.state.exports.prepare(), /not ready/)
  assert.equal(h.state.startupNativeNuxPreparation, null)
  h.state.waitForSelectedSpace = async () => {}
  await h.complete()
  assert.equal(h.events.includes('fade'), true)
})

test('failed native completion keeps the actual overlay available and permits retry', async () => {
  const h = harness()
  h.bridge.completeNuxInBrowserWindow = () => false
  await h.complete()
  assert.ok(h.events.includes('error'))
  assert.equal(h.state.startupNativeNuxCompletionPending, false)
  assert.equal(h.state.startupNativeNuxPreparation, null)
})

test('failed returning-auth handoff enables Open Radius without another authentication', async () => {
  const h = harness()
  h.state.startupNativeNuxAuthOnly = true
  const updates: unknown[] = []
  h.bridge.updateNuxWindow = data => { updates.push(JSON.parse(JSON.stringify(data))); return true }
  h.bridge.completeNuxInBrowserWindow = () => false
  await h.complete()
  assert.deepEqual(updates.at(-1), { phase: 'auth', authHandoffReady: true, busy: false,
    error: 'You’re signed in. Try Open Radius again.' })
  assert.equal(h.state.startupNativeNuxCompletionPending, false)
  h.bridge.completeNuxInBrowserWindow = () => { h.events.push('fade'); return true }
  await h.complete()
  assert.equal(h.events.filter(event => event === 'fade').length, 1)
})

for (const type of ['set-default-browser', 'close', 'show-stamp']) {
  test(`final choice ${type} opens the prepared browser without an intermediate page`, async () => {
    const h = harness()
    const bridge = { ...h.bridge, updateNuxWindow: () => { throw new Error('No intermediate page') } }
    const exports = {} as { handle: (action: { type: string }) => Promise<void> }
    const state = {
      ...h.state, exports,
      createMacNativeSettingsBridge: () => bridge,
      trackNativeNuxInteraction: () => {},
      setDefaultBrowser: () => { h.events.push('set-default'); return { success: false } },
      refreshApplicationMenu: () => { h.events.push('refresh-menu') },
      completeStartupNativeNuxInBrowserWindow: h.complete,
    }
    const code = ts.transpileModule(`${functions(main, ['handleNativeNuxAction'])}\nexports.handle = handleNativeNuxAction`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
    runInNewContext(code, state)
    await exports.handle({ type })
    assert.equal(h.events.includes('set-default'), type === 'set-default-browser')
    assert.equal(h.events.filter(event => event === 'fade').length, 1)
    assert.equal(h.state.startupNativeNuxCloseRequestedAsCompletion, true)
    if (type === 'set-default-browser') {
      assert.ok(h.events.indexOf('set-default') < h.events.indexOf('fade'))
      state.startupNativeNuxCompletionPending = true
      await exports.handle({ type })
      assert.equal(h.events.filter(event => event === 'set-default').length, 1)
    }
  })
}

test('native host mismatch is an error, not a second-window presentation or completion', async () => {
  const h = harness()
  h.state.profileSpaceHost = () => ({ id: 99, isDestroyed: () => false, webContents: {} })
  await h.complete()
  assert.deepEqual(h.events.slice(-3), ['failed', 'error', 'focus'])
  assert.equal(h.events.includes('fade'), false)
  assert.equal(h.state.startupNativeNuxCloseRequestedAsCompletion, false)
  assert.equal(h.state.startupNativeNuxCompletionPending, false)
})

test('window close during readiness discards late completion', async () => {
  const h = harness(), pending = deferred()
  h.state.waitForSelectedSpace = async () => { await pending.promise }
  const finishing = h.complete(); await new Promise(setImmediate)
  h.state.startupNativeNuxBrowserWindow = null
  pending.resolve(); await finishing
  assert.equal(h.events.includes('fade'), false)
  assert.equal(h.events.includes('seed'), false)
})

test('readiness failure leaves setup available for retry without recording completion', async () => {
  const h = harness()
  h.state.waitForSelectedSpace = async () => { throw new Error('not ready') }
  await h.complete()
  assert.equal(h.events.includes('fade'), false)
  assert.equal(h.state.startupNativeNuxCloseRequestedAsCompletion, false)
  h.state.waitForSelectedSpace = async () => {}
  await h.complete()
  assert.equal(h.events.filter(event => event === 'fade').length, 1)
})

test('education follows the imported Space even while the pre-import host still has focus', async () => {
  const h = harness()
  h.state.resolveProfileId = () => 'old-bootstrap-profile'
  h.state.spaceRegistry.get = () => ({ id: 'old-bootstrap-space' })
  let selected: string | undefined
  h.state.profileSpaces.switchTo = async (_source?: unknown, id?: string) => {
    selected = id
    return { window: { id: 2, isDestroyed: () => false, webContents: {}, getNativeWindowHandle: () => Buffer.alloc(8) } }
  }
  await h.complete()
  assert.equal(selected, 'imported-space')
  assert.equal(h.events.filter(event => event === 'seed').length, 1)
})

test('startup installs a view before load and never opens a standalone NUX panel', () => {
  const startup = functions(main, ['playStartupNativeNux'])
  assert.match(startup, /show: false/)
  assert.match(startup, /beforeLoad:[\s\S]*createProfileSpaceSurface\(host, window\)[\s\S]*showNuxInBrowserWindow\(host.getNativeWindowHandle\(\)/)
  assert.doesNotMatch(startup, /bridge.showNuxWindow\(/)
  assert.match(startup, /const completed = nativeCompleted && startupNativeNuxCloseRequestedAsCompletion/)
  assert.match(startup, /nativeNuxBrowserImportDiscovery.prewarm\(\)/)
  assert.doesNotMatch(startup.slice(0, startup.indexOf('const finish =')), /nativeNuxBrowserImportDiscovery.reset\(\)/,
    'Startup retains launch-time discovery instead of starting a fresh scan at the chooser')
  const restore = functions(main, ['restoreStartupNuxOrInitialBrowserWindows'])
  assert.match(restore, /getWindowContext\(window\).mode === 'browser'\)\) return/)
})

for (const mode of ['onboarding', 'reauth'] as const) for (const outcome of ['complete', 'cancel', 'unavailable', 'throw', 'closed'] as const) {
  test(`actual startup NUX prompt suppression lifecycle: ${mode}, ${outcome}`, async () => {
    const nativeCompleted = outcome === 'complete'
    const events: string[] = []
    let onClose: ((completed: boolean) => void) | undefined
    const window = Object.assign(new EventEmitter(), {
      isDestroyed: () => false, getNativeWindowHandle: () => Buffer.alloc(8),
    }) as unknown as BrowserWindow
    let current = true
    const state = {
      exports: {} as { start: (mode: 'onboarding' | 'reauth') => Promise<boolean> },
      console: { warn: () => {} },
      suppressBrowserPrompts,
      startupNativeNuxAuthOnly: false,
      isProfileSpacePresentationHost: () => true,
      forgetProfileSpacePresentation: () => {},
      showWindowRespectingActivationMode: () => {},
      createMacNativeSettingsBridge: () => ({
        isAvailable: () => true,
        showNuxInBrowserWindow: (_handle: Buffer, _data: unknown, callbacks: { onClose: (completed: boolean) => void }) => {
          const data = _data as { phase: string; authenticationOnly: boolean; authMode?: string }
          assert.equal(data.phase, mode === 'reauth' ? 'auth' : 'splash')
          assert.equal(data.authenticationOnly, mode === 'reauth')
          if (mode === 'reauth') assert.equal(data.authMode, 'signin')
          assert.equal(browserPromptsSuppressed(window), true, 'guard installed before native attachment')
          onClose = callbacks.onClose; events.push('attach-before-load')
          if (outcome === 'throw') throw new Error('fixture attach failed')
          return outcome !== 'unavailable'
        },
        closeNuxWindow: () => {},
        focusNuxWindow: () => { events.push('show-nux') },
      }),
      nativeNuxImportLifecycle: { startSession: () => () => current, invalidate: () => { current = false } },
      nativeNuxSkip: { reset() {} },
      stableProfileWindowEnabled: true,
      createPresentationWindow: () => window,
      createProfileSpaceSurface: () => {},
      focusActiveProfileSpace: () => { events.push('restore-browser-focus') },
      activeProfileSpaceWindow: () => window,
      profileSpaces: { schedulePrewarm: () => { events.push('prewarm-spaces') } },
      installProfileSurfaceCloseHandler: () => {},
      externalLinkWindowHistory: { observe: () => {} },
      nuxProfileDebug: () => {},
      nativeNuxBootstrapStore: () => ({ complete: () => {}, read: () => ({ owner: { id: 'profile', createdAtMs: 1 } }) }),
      nuxInitialBrowserSession,
      profileRegistry: { getProfile: () => ({ id: 'profile', createdAtMs: 1 }) },
      startupNativeNuxPreparation: null,
      createNativeNuxPasswordSetup: () => ({ snapshot: () => ({}) }),
      markNativeNuxStartupStarted: () => { assert.equal(mode, 'onboarding', 'reauth must not restart the completion marker') },
      markNativeNuxStartupCompleted: () => { events.push('persist-completed') },
      retireCompletedNuxBootstrapProfile: async (host: unknown) => {
        assert.equal(host, window); events.push('retire-bootstrap')
      },
      markNativeNuxGettingStartedTabsSeeded: () => {},
      startupNativeNuxInProgress: false, startupNativeNuxCloseRequestedAsCompletion: false,
      startupNativeNuxCompletionPending: false, startupNativeNuxGettingStartedSeeded: false,
      startupNativeNuxBrowserWindow: null,
      nativeNuxAnalytics: { start: () => {}, finish: () => {}, stepFailed: () => {} },
      nativeNuxBrowserImportDiscovery: { reset: () => {}, prewarm: () => {} },
      nativeNuxPendingHarnessConnection: null, nativeNuxPendingEmailVerification: null, nativeNuxExternalOAuthRequestId: undefined,
      startWorkOSAuthCallbackRouting: () => { events.push('start-auth-routing') },
      disposeNativeNuxPasswordSetup: () => {},
      nativeNuxInitialColor: () => '#112233', nativeNuxInitialLook: () => defaultSpaceLook(), nativeNuxAgentHarnesses: () => [], nativeNuxAssets: () => ({}),
      nativeNuxWorkspace: () => ({ selectedSpaceID: '', spaces: [] }),
      readLastActiveSpace: () => null, resolveProfileId: () => 'profile',
      spaceRegistry: { get: () => ({ id: 'profile', profileId: 'profile' }) }, readTabSessionWindows: () => [],
      createAndRegisterManagedWindow: (options: { show: boolean; browserTabSessionWindow?: { tabs: Array<{ url: string }> }; beforeLoad: (window: unknown) => void }) => {
        assert.equal(browserPromptsSuppressed(window), true, 'guard installed before any runtime can load')
        assert.deepEqual(options.browserTabSessionWindow?.tabs.map(tab => tab.url), ['about:blank'],
          'The actual startup path must not load an interactive Chat underneath onboarding')
        assert.equal(options.show, false); options.beforeLoad(window); events.push('load-browser'); return window
      },
    }
    const code = ts.transpileModule(`${functions(main, ['playStartupNativeNux'])}\nexports.start = playStartupNativeNux`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
    runInNewContext(code, state)
    const completion = state.exports.start(mode)
    if (outcome === 'unavailable' || outcome === 'throw') {
      assert.equal(await completion, false)
      assert.equal(browserPromptsSuppressed(window), false, 'failed attachment cannot leave the browser blocked')
      return
    }
    assert.deepEqual(events, ['attach-before-load', 'load-browser', 'show-nux', 'start-auth-routing'])
    assert.equal(browserPromptsSuppressed(window), true)
    state.startupNativeNuxCloseRequestedAsCompletion = true
    assert.equal(browserPromptsSuppressed(window), true, 'completion click must not unblock during the fade')
    if (outcome === 'closed') window.emit('closed')
    else { assert.ok(onClose); onClose(nativeCompleted) }
    assert.equal(await completion, nativeCompleted)
    assert.equal(browserPromptsSuppressed(window), false)
    assert.equal(events.includes('persist-completed'), nativeCompleted && mode === 'onboarding')
    assert.equal(events.includes('restore-browser-focus'), nativeCompleted)
    assert.equal(events.includes('prewarm-spaces'), nativeCompleted)
    assert.equal(events.includes('retire-bootstrap'), nativeCompleted && mode === 'onboarding')
    assert.equal(state.startupNativeNuxBrowserWindow, null)
    assert.equal(state.startupNativeNuxInProgress, false)
    await new Promise(setImmediate)
    assert.equal(events.includes('uncover'), false, 'The actual overlay fades; no snapshot cover exists')
  })
}

for (const outcome of ['complete', 'unavailable', 'throw', 'replaced'] as const) {
  test(`actual dev NUX replay prompt suppression lifecycle: ${outcome}`, () => {
    const host = Object.assign(new EventEmitter(), { getNativeWindowHandle: () => Buffer.alloc(8) }) as unknown as BrowserWindow
    const runtime = { id: 2 }
    const closes: (() => void)[] = []
    let generation = 0
    const setup = { snapshot: () => ({}) }
    const state = {
      exports: {} as { replay: (section: string) => void },
      nativeNuxExternalOAuthRequestId: undefined as string | undefined,
      console: { warn() {} }, suppressBrowserPrompts,
      nativeNuxSkip: { reset() {} },
      nativeNuxImportLifecycle: {
        startSession: () => { const own = ++generation; return () => own === generation },
        invalidate: () => { generation++ },
      },
      createNativeNuxPasswordSetup: () => setup,
      nativeNuxPasswordSetup: setup, nativeNuxPasswordSetupAvailable: false,
      disposeNativeNuxPasswordSetup: () => {},
      nativeNuxBrowserImportDiscovery: { reset() {}, prewarm() {} },
      focusedBrowserShellWindowForShortcut: () => runtime,
      profileSpaceHost: (source: unknown) => { assert.equal(source, runtime); return host },
      nativeNuxInitialColor: () => '#112233', nativeNuxInitialLook: () => defaultSpaceLook(),
      nativeNuxWorkspace: () => ({}), nativeNuxAgentHarnesses: () => [], nativeNuxAssets: () => ({}),
      createMacNativeSettingsBridge: () => ({
        showNuxInBrowserWindow: (_handle: unknown, _data: unknown, callbacks: { onClose: () => void }) => {
          assert.equal(browserPromptsSuppressed(host), true)
          closes.push(callbacks.onClose)
          if (outcome === 'throw') throw new Error('fixture attach failed')
          return outcome !== 'unavailable'
        },
        focusNuxWindow() {},
      }),
    }
    const code = ts.transpileModule(`${functions(main, ['replayNuxFromDevMenu'])}\nexports.replay = replayNuxFromDevMenu`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
    runInNewContext(code, state)
    if (outcome === 'throw') assert.throws(() => state.exports.replay('splash'), /fixture attach failed/)
    else state.exports.replay('splash')
    if (outcome === 'complete' || outcome === 'replaced') {
      assert.equal(browserPromptsSuppressed(host), true)
      if (outcome === 'replaced') {
        state.exports.replay('splash')
        closes[0]()
        assert.equal(browserPromptsSuppressed(host), true, 'stale close cannot uncover newer replay')
      }
      closes.at(-1)!()
    }
    assert.equal(browserPromptsSuppressed(host), false)
    assert.equal(host.listenerCount('closed'), 0)
  })
}

test('color parser only accepts full hex and appearance telemetry cannot close NUX', () => {
  const bridge = readFileSync(new URL('../../src/main/features/settings/native-settings-bridge.ts', import.meta.url), 'utf8')
  const exports = {} as { parse: (json: string) => { type: string; color?: string; look?: SpaceLook; spaceLooks?: Record<string, SpaceLook> } }
  const code = ts.transpileModule(`${functions(bridge, ['parseNativeNuxAction'])}\nexports.parse = parseNativeNuxAction`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  runInNewContext(code, { exports, PRODUCT_ANALYTICS_NUX_STEPS, parseSpaceLook, requiredString: (v: unknown) => typeof v === 'string' ? v : '' })
  assert.equal(exports.parse(JSON.stringify({ type: 'set-nux-color', color: '#aa33ff' })).color, '#AA33FF')
  for (const color of ['red', '#fff', '#000000 extra', null, 42])
    assert.equal(exports.parse(JSON.stringify({ type: 'set-nux-color', color })).type, 'analytics-ignored')
  assert.equal(exports.parse(JSON.stringify({ type: 'analytics-step-viewed', step: 'appearance' })).type, 'analytics-step-viewed')
  const look = { ...defaultSpaceLook(), colors: [{ hex: '#aabbcc', x: .2, y: .4 }, { hex: '#ddeeff', x: .8, y: .6 }], grain: .42, drawings: 'browser' }
  assert.deepEqual(exports.parse(JSON.stringify({ type: 'set-nux-color', color: '#aabbcc', look })).look, parseSpaceLook(look))
  assert.deepEqual(JSON.parse(JSON.stringify(exports.parse(JSON.stringify({ type: 'set-nux-color', color: '#aabbcc', spaceLooks: { one: look, two: look } })).spaceLooks)), { one: parseSpaceLook(look), two: parseSpaceLook(look) })
  for (const spaceLooks of [null, [], { one: {} }, { '': look }, Object.fromEntries(Array.from({ length: 65 }, (_, i) => [String(i), look]))]) {
    assert.equal(exports.parse(JSON.stringify({ type: 'set-nux-color', color: '#aabbcc', spaceLooks })).type, 'analytics-ignored')
  }
  for (const invalid of [{}, { ...look, grain: 2 }, { ...look, colors: [] }, { ...look, colors: [{ hex: '#aabbcc', x: -1, y: .3 }] }])
    assert.equal(exports.parse(JSON.stringify({ type: 'set-nux-color', color: '#aabbcc', look: invalid })).type, 'analytics-ignored',
      'Malformed full-look payloads cannot fall back to a partial color-only write')
})

test('color commit uses the Space look and advances only after persistence succeeds', async () => {
  const source = functions(main, ['handleNativeNuxAction'])
  const colorOnly = source.slice(0, source.indexOf("  if (action.type === 'password-setup')")) + '\n}'
  const code = ts.transpileModule(`${colorOnly}\nexports.commit = handleNativeNuxAction`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const events: string[] = []
  let patch: { look: SpaceLook } | undefined
  const state = {
    exports: {} as { commit: (action: unknown) => Promise<void> },
    parseSpaceLook, defaultSpaceLook,
    console: { warn: () => {} },
    nativeNuxAnalytics: {
      interaction: (name: string) => { assert.equal(name, 'appearance_applied'); events.push('appearance-applied') },
      stepFailed: (name: string, reason: string) => {
        assert.equal(name, 'appearance_applied')
        assert.equal(reason, 'appearance_save_failed')
        events.push('appearance-failed')
      },
    },
    createMacNativeSettingsBridge: () => ({ updateNuxWindow: (value: { phase: string; nuxColorError?: string }) => {
      assert.equal(value.phase, 'appearance'); assert.ok(value.nuxColorError); events.push('error')
    } }),
    nativeNuxPasswordSetup: { sessionId: 'fixture-session' }, nativeNuxPasswordSetupAvailable: true,
    resolveProfileId: () => 'fixture-profile',
    nativeNuxAppearanceSpace: () => ({ id: 'fixture-space', profileId: 'fixture-profile', look: { grain: .4, glass: false, appearance: 'dark' } }),
    nativeNuxAppearanceSpaces: () => [{ id: 'fixture-space' }, { id: 'second-space' }],
    spaceRegistry: {
      get: () => ({ id: 'fixture-space', look: { grain: .4, glass: false, appearance: 'dark' } }),
      update: (id: string, value: NonNullable<typeof patch>) => { assert.equal(id, 'fixture-space'); patch = value; events.push('persist') },
      updateLooks: (looks: Record<string, SpaceLook>) => {
        assert.deepEqual(Object.keys(looks), ['fixture-space', 'second-space'])
        assert.equal(looks['fixture-space'].grain, .2)
        assert.equal(looks['fixture-space'].transparency, .65)
        assert.equal(looks['second-space'].glass, true)
        assert.equal(looks['second-space'].appearance, 'dark', 'Unexposed settings remain unchanged')
        events.push('persist-batch')
      },
    },
    refreshNativeProfileSpaces: () => {}, refreshSettingsWindow: () => {},
    prewarmStartupNativeNuxBrowser: () => {},
    handleNativeNuxPasswordSetupAction: async (action: { operation: string; sessionId: string }) => {
      assert.equal(action.operation, 'show'); assert.equal(action.sessionId, 'fixture-session'); events.push('show-passwords')
    },
  }
  runInNewContext(code, state)
  await state.exports.commit({ type: 'set-nux-color', color: '#aabbcc' })
  assert.deepEqual(events, ['persist', 'appearance-applied', 'show-passwords'])
  assert.ok(patch)
  assert.equal(patch.look.grain, .4); assert.equal(patch.look.glass, false)
  assert.equal(patch.look.appearance, 'dark'); assert.equal(patch.look.colors[0].hex, '#AABBCC')
  const look: SpaceLook = { ...defaultSpaceLook(), appearance: 'light', glass: true, transparency: .65, grain: .2,
    shiftWithTabs: true, takeSiteColor: true, drawings: 'life',
    colors: [{ hex: '#112233', x: .1, y: .2 }, { hex: '#445566', x: .6, y: .7 }] }
  events.length = 0
  await state.exports.commit({ type: 'set-nux-color', color: '#112233', look })
  assert.deepEqual(events, ['persist', 'appearance-applied', 'show-passwords'])
  assert.deepEqual(patch.look, look, 'Every control from the actual Settings editor persists, including gradient positions and texture')
  events.length = 0
  await state.exports.commit({ type: 'set-nux-color', color: '#112233', spaceLooks: { 'fixture-space': look, 'second-space': look } })
  assert.deepEqual(events, ['persist-batch', 'appearance-applied', 'show-passwords'])
  events.length = 0
  await state.exports.commit({ type: 'set-nux-color', color: '#112233', spaceLooks: { 'foreign-space': look } })
  assert.deepEqual(events, ['appearance-failed', 'error'], 'Unknown spaces cannot be written or advance onboarding')
  events.length = 0
  await state.exports.commit({ type: 'set-nux-color', color: '#112233', look: { ...look, transparency: -1 } })
  assert.deepEqual(events, [], 'Main revalidates a full look before persistence or navigation')
  events.length = 0
  state.spaceRegistry.update = () => { throw new Error('disk full') }
  await state.exports.commit({ type: 'set-nux-color', color: '#aabbcc' })
  assert.deepEqual(events, ['appearance-failed', 'error'])
  events.length = 0
  await state.exports.commit({ type: 'set-nux-color', color: 'red' })
  assert.deepEqual(events, [])
})
