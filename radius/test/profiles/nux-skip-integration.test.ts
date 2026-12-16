import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { createNuxSkipController } from '../../src/main/features/nux/nux-skip'
import { createNuxImportDrain } from '../../src/main/features/nux/nux-import-drain'
import * as coordinator from '../../src/main/features/nux/nux-import-coordinator'
import * as outcomes from '../../src/main/features/nux/nux-import-outcome'

const source = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('main.ts', source, ts.ScriptTarget.Latest, true)
const declaration = ast.statements.find(node => ts.isVariableStatement(node) && node.declarationList.declarations.some(d => d.name.getText(ast) === 'nativeNuxSkip'))!
const code = ts.transpileModule(`${declaration.getText(ast)}; exports.skip = nativeNuxSkip`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

test('real native Skip input cancels optional modal before entering the async auth gate', async () => {
  const start = source.indexOf("  if (action.type === 'skip-onboarding') {")
  const end = source.indexOf("  if (action.type === 'import-result') {", start)
  const js = ts.transpileModule(`exports.input = async () => { const action = { type: 'skip-onboarding' }; ${source.slice(start, end)} }`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const events: string[] = [], exports = {} as { input: () => Promise<void> }
  runInNewContext(js, { exports,
    nativeNuxAnalytics: { interaction: (action: string) => events.push(action) },
    nativeNuxImportDrain: { cancel: () => events.push('cancel-owned-modal') },
    nativeNuxSkip: { request: async () => { events.push('check-account-and-await-drain') } },
  })
  const pending = exports.input()
  assert.deepEqual(events, ['skip_onboarding_selected', 'cancel-owned-modal', 'check-account-and-await-drain'])
  await pending
})

test('real Skip wiring preserves email verification and uses strict account reads', async () => {
  const updates: unknown[] = []
  const exports = {} as { skip: ReturnType<typeof createNuxSkipController> }
  runInNewContext(code, {
    exports, createNuxSkipController, nativeNuxAuthInFlight: false,
    getWorkOSAuthSession: async (options: { rejectIfUnavailable?: boolean }) => { assert.equal(options.rejectIfUnavailable, true); return { authenticated: false } },
    nativeNuxPendingEmailVerification: { pendingAuthenticationToken: 'synthetic', mode: 'signin', email: 'test@example.invalid' },
    createMacNativeSettingsBridge: () => ({ updateNuxWindow: (data: unknown) => updates.push(data) }),
  })
  await exports.skip.request()
  assert.equal(updates.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(updates[0])), { phase: 'auth', authMode: 'signin', email: 'test@example.invalid', authStep: 'verify-email', busy: false })
})

test('real Skip wiring drains import and cancels optional agent connection before existing handoff', async () => {
  const events: string[] = []
  const exports = {} as { skip: ReturnType<typeof createNuxSkipController> }
  let release!: () => void
  const context = {
    exports, createNuxSkipController, nativeNuxAuthInFlight: false,
    getWorkOSAuthSession: async () => ({ authenticated: true, expiresAt: Date.now() + 60_000 }),
    nativeNuxPendingHarnessConnection: { controller: { abort: () => events.push('abort-agent') } },
    nativeNuxImportSettled: new Promise<void>(resolve => { release = resolve }),
    nativeNuxImportDrain: { skip: async () => { events.push('cancel-owned-import'); await context.nativeNuxImportSettled } },
    createMacNativeSettingsBridge: () => ({ closeBrowserImportDialog: () => events.push('dismiss-chooser') }),
    nativeNuxAnalytics: { markSkipped: () => events.push('marked-skip') },
    handleNativeNuxAction: async (action: { type: string }, options: { skipped: boolean }) => {
      assert.equal(action.type, 'close')
      assert.equal(options.skipped, true)
      events.push('handoff')
    },
  }
  runInNewContext(code, context)
  const pending = exports.skip.request()
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(events, ['abort-agent', 'cancel-owned-import'])
  release(); await pending
  assert.deepEqual(events, ['abort-agent', 'cancel-owned-import', 'marked-skip', 'handoff'])
  assert.equal(context.nativeNuxPendingHarnessConnection, null)
})

test('real Skip wiring does not complete when owned import cleanup fails', async () => {
  const events: string[] = []
  const exports = {} as { skip: ReturnType<typeof createNuxSkipController> }
  runInNewContext(code, {
    exports, createNuxSkipController, nativeNuxAuthInFlight: false,
    getWorkOSAuthSession: async () => ({ authenticated: true, expiresAt: Date.now() + 60_000 }),
    nativeNuxPendingHarnessConnection: null, nativeNuxImportSettled: Promise.resolve(),
    nativeNuxImportDrain: { skip: async () => { throw new Error('Native drain failed') } },
    createMacNativeSettingsBridge: () => ({ closeBrowserImportDialog() {}, showNuxConfirmation: () => events.push('retry') }),
    handleNativeNuxAction: async () => events.push('handoff'),
  })
  await exports.skip.request()
  assert.deepEqual(events, ['retry'])
})

test('real Skip wiring preserves a stale retained account and offers retry without handoff', async () => {
  const events: string[] = []
  const exports = {} as { skip: ReturnType<typeof createNuxSkipController> }
  runInNewContext(code, {
    exports, createNuxSkipController, nativeNuxAuthInFlight: false,
    getWorkOSAuthSession: async () => ({ authenticated: true, expiresAt: Date.now() - 1 }),
    createMacNativeSettingsBridge: () => ({ showNuxConfirmation: () => events.push('retry') }),
    handleNativeNuxAction: () => assert.fail('A stale retained session cannot complete onboarding'),
  })
  await exports.skip.request()
  assert.deepEqual(events, ['retry'])
})

test('Skip during discovery settles the real import action without opening another chooser', async () => {
  const start = source.indexOf("  if (action.type === 'start-import') {")
  const end = source.indexOf("  if (action.type === 'connect-harness') {", start)
  const js = ts.transpileModule(`exports.start = async () => { const action = { type: 'start-import' }; ${source.slice(start, end)} }`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  let skip = false
  let release!: () => void
  let finished = false
  const exports = {} as { start: () => Promise<void> }
  const context = {
    exports, startupNativeNuxPreparation: null, nuxProfileDebug: () => {},
    nativeNuxImportSettled: null, nativeNuxImportedProfileIds: [], nativeNuxPreparedWorkspace: undefined,
    nativeNuxImportDrain: createNuxImportDrain(),
    nativeNuxBootstrapStore: () => ({ imported() {} }),
    nativeNuxImportLifecycle: { begin: async () => ({ isCurrent: () => true, finish: () => { finished = true } }) },
    nativeNuxSkip: { requested: () => skip },
    bridge: { focusNuxWindow: () => true },
    nativeNuxBrowserImportDiscovery: { consume: () => new Promise<void>(resolve => { release = resolve }) },
    require: () => assert.fail('Skip must not load/start another importer after discovery'),
  }
  runInNewContext(js, context)
  const pending = exports.start()
  for (let i = 0; i < 20 && !release; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(typeof release, 'function', 'real action reached discovery')
  skip = true; release(); await pending
  assert.equal(finished, true)
  assert.equal(context.nativeNuxImportSettled, null)
  await context.nativeNuxImportDrain.skip()
})

for (const result of ['cancelled', 'cleanup-failed', 'published-before-skip'] as const) {
  test(`real main import/Skip integration preserves ownership through ${result}`, async () => {
    const start = source.indexOf("  if (action.type === 'start-import') {")
    const end = source.indexOf("  if (action.type === 'connect-harness') {", start)
    const js = ts.transpileModule(`${declaration.getText(ast)}; exports.skip = nativeNuxSkip;
      exports.start = async () => { const action = { type: 'start-import' }; ${source.slice(start, end)} }`, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
    const events: string[] = []
    const lifecycle = coordinator.createNuxImportLifecycle(); lifecycle.startSession()
    const drain = createNuxImportDrain()
    const profile = { id: 'published', name: 'Fixture', partition: 'persist:fixture', createdAtMs: 1 }
    let signal: AbortSignal | undefined
    let isCurrent: (() => boolean) | undefined
    let resolveWizard!: (value: coordinator.BrowserImportWizardOutcome) => void
    let rejectWizard!: (error: Error) => void
    const exports = {} as { start: () => Promise<void>; skip: ReturnType<typeof createNuxSkipController> }
    const context = {
      exports, createNuxSkipController, nativeNuxAuthInFlight: false,
      getWorkOSAuthSession: async () => ({ authenticated: true, expiresAt: Date.now() + 60_000 }),
      nativeNuxPendingHarnessConnection: null, nativeNuxImportDrain: drain,
      createMacNativeSettingsBridge: () => ({ showNuxConfirmation: () => events.push('retry') }),
      handleNativeNuxAction: async () => { events.push('handoff') },
      nativeNuxImportLifecycle: lifecycle, startupNativeNuxPreparation: null, nuxProfileDebug: () => {},
      nativeNuxImportedProfileIds: [] as string[], nativeNuxPreparedWorkspace: undefined,
      nativeNuxBootstrapStore: () => ({ imported: (profiles: typeof profile[]) => { if (profiles.length) events.push('retain-published') } }),
      bridge: { focusNuxWindow: () => true },
      nativeNuxBrowserImportDiscovery: { consume: async () => ({ profiles: [], warnings: [] }) },
      nativeNuxAnalytics: { interaction() {}, stepFailed() {}, markSkipped() {} }, devForceChromeImportAccess: false,
      profileRegistry: { getProfile: () => profile }, spaceRegistry: { list: () => [{ profileId: profile.id }] },
      runBrowserImportLaunch: async () => {}, openProfileWindow: () => {}, refreshApplicationMenu: () => {},
      require: (name: string) => {
        if (name.endsWith('nux-import-coordinator')) return coordinator
        if (name.endsWith('nux-import-outcome')) return outcomes
        if (name.endsWith('browser-import-dialog')) return { runBrowserImportWizardWithOutcome: (options: { skipSignal?: AbortSignal; isCurrent: () => boolean }) => {
          signal = options.skipSignal; isCurrent = options.isCurrent
          return new Promise<coordinator.BrowserImportWizardOutcome>((resolve, reject) => { resolveWizard = resolve; rejectWizard = reject })
        } }
        assert.fail(`Unexpected import ${name}`)
      },
    }
    runInNewContext(js, context)
    const importing = exports.start(); void importing.catch(() => {})
    for (let i = 0; i < 40 && !resolveWizard; i++) await new Promise(resolve => setImmediate(resolve))
    assert.ok(signal, 'real start-import passes the dedicated skip signal')
    const skipping = exports.skip.request()
    for (let i = 0; i < 40 && !signal.aborted; i++) await new Promise(resolve => setImmediate(resolve))
    assert.equal(signal.aborted, true); assert.equal(isCurrent?.(), true, 'Skip does not invalidate publication ownership')
    assert.deepEqual(events, [], 'No handoff before wizard cleanup settles')
    if (result === 'cleanup-failed') {
      rejectWizard(new Error('Synthetic drain failure'))
      await assert.rejects(importing, /did not drain safely/)
    } else {
      resolveWizard(result === 'cancelled'
        ? { profiles: [], outcome: { status: 'cancelled' } }
        : { profiles: [profile], outcome: { status: 'cancelled', importedProfileIds: [profile.id] } })
      await importing
    }
    await skipping
    assert.deepEqual(events, result === 'cleanup-failed' ? ['retry'] : result === 'cancelled' ? ['handoff'] : ['retain-published', 'handoff'])
    assert.deepEqual([...context.nativeNuxImportedProfileIds], result === 'published-before-skip' ? [profile.id] : [])
  })
}
