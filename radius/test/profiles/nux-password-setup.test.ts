import { PRODUCT_ANALYTICS_NUX_ACTIONS, PRODUCT_ANALYTICS_NUX_STEPS } from '../../src/shared/product-analytics/contracts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { NuxPasswordSetup } from '../../src/main/features/nux/nux-password-setup'
import * as importCoordinator from '../../src/main/features/nux/nux-import-coordinator'
import * as importOutcomes from '../../src/main/features/nux/nux-import-outcome'
import { createNuxImportResultPage } from '../../src/main/features/nux/nux-import-result-page'
import { createNuxImportDrain } from '../../src/main/features/nux/nux-import-drain'
import { parseNuxPasswordSetupAction, type NuxPasswordSetupAction } from '../../src/shared/nux/password-setup'
import { deferred } from '../passwords/provider-test-fixtures'

function action(setup: NuxPasswordSetup, operation: NuxPasswordSetupAction['operation']): NuxPasswordSetupAction {
  return { type: 'password-setup', sessionId: setup.sessionId, operation }
}
function open(options: ConstructorParameters<typeof NuxPasswordSetup>[0] = {}) {
  const setup = new NuxPasswordSetup({ ...options, sessionId: 'synthetic-session' })
  setup.handle(action(setup, 'show'))
  return setup
}

test('one Apple import page is explicitly unavailable, never a provider chooser', () => {
  const setup = open()
  const snapshot = setup.snapshot()
  assert.equal(snapshot.schemaVersion, 2)
  assert.equal(snapshot.view, 'apple-import')
  assert.deepEqual(snapshot.appleImport, {
    source: 'apple-passwords', destination: 'radius-library',
    state: 'unavailable', reason: 'canonical-import-unavailable',
    canChooseFile: false, canConfirmImport: false,
    message: 'Import into Radius Passwords isn’t available in this build.',
    detail: 'Your passwords stay in Apple Passwords. No export is needed.',
  })
  assert.equal('providers' in snapshot, false)
  assert.equal('selectedProviderId' in snapshot, false)
  assert.equal(snapshot.canContinue, true)
})

test('provider metadata cannot activate canonical import or trigger provider effects', () => {
  const setup = open({ capabilities: {
    getSnapshot: () => assert.fail('Must not inspect a provider to enable import'),
    subscribe: () => assert.fail('No provider subscription in Apple import'),
  } })
  for (const operation of ['choose-file', 'confirm-import', 'cancel-import', 'back', 'show-choices'] as const) {
    assert.equal(setup.handle(action(setup, operation)).kind, 'render')
    assert.equal(setup.snapshot().appleImport.state, 'unavailable')
  }
  setup.dispose()
})

test('Choose File and Confirm fail closed; only explicit Skip/Later may advance', () => {
  const setup = open()
  for (const operation of ['choose-file', 'confirm-import', 'continue'] as const) {
    assert.equal(setup.handle(action(setup, operation)).kind, 'render')
    assert.match(setup.snapshot().error, /Skip/)
    assert.equal(setup.snapshot().busy, false)
  }
  assert.equal(setup.handle(action(setup, 'cancel-import')).kind, 'render')
  assert.equal(setup.snapshot().error, '')
  const result = setup.handle(action(setup, 'skip'))
  assert.equal(result.kind, 'continue')
  assert.equal(setup.snapshot().busy, true)
  if (result.kind !== 'continue') return assert.fail('expected continuation')
  assert.equal(result.finish(), true)
  assert.equal(result.finish(), false)
  assert.equal(result.fail(), false)
})

test('Back leaves retained browser results read-only and does not reopen the legacy summary', () => {
  const setup = open({ importOutcome: { status: 'skipped', reason: 'no-selection' } })
  setup.handle(action(setup, 'back'))
  assert.equal(setup.snapshot().view, 'apple-import')
  assert.match(setup.snapshot().importSummary.message, /skipped/)
  setup.handle(action(setup, 'show-choices'))
  assert.equal(setup.snapshot().view, 'apple-import')
  assert.equal(setup.snapshot().appleImport.state, 'unavailable')
})

test('semantic requests strip paths, records, handles, consent and raw errors', () => {
  const setup = open()
  for (const operation of ['choose-file', 'confirm-import', 'cancel-import', 'skip'] as const) {
    const parsed = parseNuxPasswordSetupAction({ ...action(setup, operation),
      path: '/SYNTHETIC_ONLY/export.csv', password: 'SYNTHETIC_SECRET',
      records: [{ password: 'SYNTHETIC_SECRET' }], reviewHandle: 'untrusted',
      consent: true, error: 'SYNTHETIC_SECRET', agentAccess: 'enabled' })
    assert.deepEqual(parsed, action(setup, operation))
  }
  assert.doesNotMatch(JSON.stringify(setup.snapshot()), /SYNTHETIC_SECRET|SYNTHETIC_ONLY/)
  for (const operation of ['select', 'connect', 'unlock', 'import', 'set-master-password', 'grant-agent-access']) {
    assert.equal(parseNuxPasswordSetupAction({ ...action(setup, 'show'), operation, providerId: 'radius' }), null)
  }
  for (const value of [null, [], 1, 'show', {}, { ...action(setup, 'show'), sessionId: '' },
    { ...action(setup, 'show'), sessionId: 'x'.repeat(129) }]) assert.equal(parseNuxPasswordSetupAction(value), null)
})

test('snapshots are detached and cannot grant import by mutation', () => {
  const setup = open()
  const snapshot = setup.snapshot()
  Object.assign(snapshot.appleImport, { state: 'ready', canChooseFile: true, canConfirmImport: true })
  snapshot.importSummary.detail = 'SYNTHETIC_MUTATION'
  assert.equal(setup.snapshot().appleImport.canChooseFile, false)
  assert.doesNotMatch(setup.snapshot().importSummary.detail, /SYNTHETIC_MUTATION/)
  assert.equal(setup.handle(action(setup, 'confirm-import')).kind, 'render')
})

test('hidden, disposed, stale-session and duplicate actions cannot advance setup', () => {
  const setup = new NuxPasswordSetup({ sessionId: 'current' })
  assert.equal(setup.handle(action(setup, 'skip')).kind, 'ignored')
  setup.handle(action(setup, 'show'))
  assert.equal(setup.handle({ type: 'password-setup', operation: 'skip', sessionId: 'stale' }).kind, 'ignored')
  const transition = setup.handle(action(setup, 'skip'))
  assert.equal(setup.handle(action(setup, 'skip')).kind, 'ignored')
  assert.equal(transition.kind, 'continue')
  setup.dispose()
  if (transition.kind !== 'continue') return assert.fail('expected continuation')
  assert.equal(transition.finish(), false)
  assert.equal(setup.handle(action(setup, 'show')).kind, 'ignored')
  assert.equal(setup.snapshot().canContinue, false)
})

test('re-entry invalidates stale completion and errors permit a fresh Skip', () => {
  const setup = open()
  const first = setup.handle(action(setup, 'skip'))
  assert.equal(first.kind, 'continue')
  setup.handle(action(setup, 'show'))
  if (first.kind !== 'continue') return assert.fail('expected continuation')
  assert.equal(first.finish(), false)
  assert.equal(first.fail(), false)
  const next = setup.handle(action(setup, 'skip'))
  if (next.kind !== 'continue') return assert.fail('expected continuation')
  assert.equal(next.fail(), true)
  assert.equal(next.fail(), false)
  assert.equal(setup.snapshot().error, 'Couldn’t continue. Try again.')
  assert.equal(setup.snapshot().canContinue, true)
  const retry = setup.handle(action(setup, 'skip'))
  if (retry.kind !== 'continue') return assert.fail('expected continuation')
  assert.equal(retry.finish(), true)
})

const ts: typeof import('typescript') = createRequire(import.meta.url)('typescript')
const main = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
const mainFile = ts.createSourceFile('index.ts', main, ts.ScriptTarget.Latest, true)
const functionText = (name: string) => {
  const node = mainFile.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name)
  assert.ok(node, `missing ${name}`)
  return node.getText(mainFile)
}
const handlerCode = ts.transpileModule(`${functionText('handleNativeNuxPasswordSetupAction')}\nexports.handle = handleNativeNuxPasswordSetupAction`,
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText

test('main advances directly to default browser only after explicit Skip and rejects late completion after close', async () => {
  for (const closeDuringWait of [false, true]) {
    const pending = deferred<string[]>()
    const setup = open()
    const phases: string[] = []
    const actions: string[] = []
    const exports = {} as { handle: (action: NuxPasswordSetupAction) => Promise<void> }
    runInNewContext(handlerCode, {
      nativeNuxApplePasswordsEnabled: () => true,
      nativeNuxAnalytics: { interaction: (name: string) => actions.push(name) },
      exports, nativeNuxPasswordSetup: setup, nativeNuxPasswordSetupAvailable: true,
      createMacNativeSettingsBridge: () => ({ updateNuxWindow: (data: { phase: string }) => { phases.push(data.phase); return true } }),
      nativeNuxAuthenticatedHarnesses: () => pending.promise,
      nativeNuxAgentHarnesses: () => [], nativeNuxAssets: () => ({}),
    })
    const result = exports.handle(action(setup, 'skip'))
    assert.deepEqual(phases, ['password-setup'])
    assert.deepEqual(actions, ['password_setup_skipped'])
    if (closeDuringWait) setup.dispose()
    pending.resolve([])
    await result
    assert.deepEqual(phases, closeDuringWait ? ['password-setup'] : ['password-setup', 'default-browser'])
  }
})

test('main admission denies password actions before browser-import acknowledgement', async () => {
  const setup = open()
  const exports = {} as { handle: (action: NuxPasswordSetupAction) => Promise<void> }
  runInNewContext(handlerCode, {
    exports, nativeNuxPasswordSetup: setup, nativeNuxPasswordSetupAvailable: false,
    createMacNativeSettingsBridge: () => assert.fail('premature navigation'),
  })
  await exports.handle(action(setup, 'skip'))
})

test('Apple Passwords feature flag defaults off and bypasses only an owned show request', async () => {
  const flagCode = ts.transpileModule(`${functionText('nativeNuxApplePasswordsEnabled')}\nexports.enabled = nativeNuxApplePasswordsEnabled`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  for (const value of [undefined, '', '0', 'true', '1']) {
    const flags = {} as { enabled: () => boolean }
    runInNewContext(flagCode, { exports: flags, process: { env: { RADIUS_NUX_APPLE_PASSWORDS: value } } })
    assert.equal(flags.enabled(), value === '1')
  }
  const phases: string[] = []
  const exports = {} as { handle: (value: NuxPasswordSetupAction) => Promise<void> }
  runInNewContext(handlerCode, {
    exports, nativeNuxApplePasswordsEnabled: () => false, nativeNuxPasswordSetupAvailable: true,
    nativeNuxPasswordSetup: { sessionId: 'owned', handle: () => assert.fail('Hidden page cannot run its state machine') },
    createMacNativeSettingsBridge: () => ({ updateNuxWindow: (data: { phase: string }) => phases.push(data.phase) }),
  })
  for (const operation of ['skip', 'choose-file', 'confirm-import', 'back'] as const)
    await exports.handle({ type: 'password-setup', operation, sessionId: 'owned' })
  await exports.handle({ type: 'password-setup', operation: 'show', sessionId: 'stale' })
  assert.deepEqual(phases, [])
  await exports.handle({ type: 'password-setup', operation: 'show', sessionId: 'owned' })
  assert.deepEqual(phases, ['default-browser'])
})

test('retired Adblock callbacks cannot change preferences or navigate', async () => {
  const code = ts.transpileModule(`${functionText('handleNativeNuxAction')}\nexports.handle = handleNativeNuxAction`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {} as { handle: (action: { type: string; enabled: boolean }) => Promise<void> }
  runInNewContext(code, {
    exports,
    createMacNativeSettingsBridge: () => ({ updateNuxWindow: () => assert.fail('stale Adblock must not navigate') }),
    trackNativeNuxInteraction: () => {},
    applyNativeNuxContentBlockingChoice: () => assert.fail('removed screen must not apply preferences'),
  })
  await exports.handle({ type: 'set-content-blocking', enabled: true })
  await exports.handle({ type: 'set-content-blocking', enabled: false })
})

test('browser-import outcomes enter color only after completion, cancellation or explicit retry exit', async () => {
  const begin = main.indexOf("  if (action.type === 'start-import') {")
  const end = main.indexOf("  if (action.type === 'connect-harness') {", begin)
  const code = ts.transpileModule(`const nativeNuxSkip = { requested: () => false }; async function startImport() { const action = { type: 'start-import' }; ${main.slice(begin,end)} } exports.startImport = startImport`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  const facts = { importedProfileCount: 1, importedProfileIds: ['synthetic'], failedProfileCount: 0, warningCount: 0, categories: [] }
  const results: importOutcomes.BrowserImportOutcome[] = [
    { status: 'skipped', reason: 'no-selection' }, { status: 'cancelled' },
    { ...facts, status: 'completed' }, { ...facts, status: 'partial', warningCount: 1 },
    { status: 'failed', reason: 'import-failed', importedProfileCount: 0 },
  ]
  for (const outcome of results) {
    const lifecycle = importCoordinator.createNuxImportLifecycle()
    lifecycle.startSession()
    const resultPage = createNuxImportResultPage()
    const drain = createNuxImportDrain()
    let wizardCalls = 0
    const phases: string[] = []
    const snapshots: Array<{ phase: string; nuxColor: string; passwordSetup: ReturnType<NuxPasswordSetup['snapshot']> }> = []
    const exports = {} as { startImport: () => Promise<void> }
    runInNewContext(code, {
      exports, nativeNuxImportLifecycle: lifecycle, nativeNuxImportDrain: drain,
      nativeNuxPasswordSetupAvailable: false, nativeNuxImportResultPage: resultPage,
      startupNativeNuxPreparation: null, prewarmStartupNativeNuxBrowser: () => {}, nuxProfileDebug: () => {},
      nativeNuxImportedProfileIds: [], nativeNuxPreparedWorkspace: undefined,
      nativeNuxBootstrapStore: () => ({ imported: () => {} }), nativeNuxWorkspace: () => ({}),
      nativeNuxBrowserImportDiscovery: { hasSnapshot: () => true, consume: async () => ({ profiles: [], warnings: [] }) },
      nativeNuxAssets: () => ({}), devForceChromeImportAccess: false,
      nativeNuxInitialColor: () => '#7DAFEF', nativeNuxInitialLook: () => 'light',
      nativeNuxAnalytics: { interaction: () => {}, stepFailed: () => {} },
      nativeNuxAuthenticatedHarnesses: () => assert.fail('subscription prepared without password setup'),
      createNativeNuxPasswordSetup: (result: importOutcomes.BrowserImportOutcome) => new NuxPasswordSetup({ importOutcome: result }),
      bridge: {
        focusNuxWindow: () => true,
        updateNuxWindow: (snapshot: typeof snapshots[number] & { importResult?: { id: string } }) => {
          phases.push(snapshot.phase)
          if (snapshot.importResult) {
            const id = snapshot.importResult.id
            queueMicrotask(() => resultPage.choose(id, 'continue'))
          } else snapshots.push(snapshot)
          return true
        },
      },
      require: (name: string) => name.endsWith('nux-import-coordinator') ? importCoordinator
        : name.endsWith('nux-import-outcome') ? importOutcomes
          : { runBrowserImportWizardWithOutcome: async (options: { skipSignal: AbortSignal }) => {
            wizardCalls++
            // Production normalizes thrown wizard errors to retryable failures.
            // Invalidate first so a failed fixture assertion cannot spin forever.
            if (wizardCalls > 2) {
              lifecycle.invalidate()
              assert.fail('Unexpected repeated import attempt')
            }
            assert.ok(options.skipSignal instanceof AbortSignal)
            assert.equal(options.skipSignal.aborted, false)
            if (wizardCalls > 1) {
              assert.equal(outcome.status, 'failed', 'Only failed import returns to source selection')
              assert.equal(wizardCalls, 2, 'The fixture must not spin on repeated failed imports')
              assert.deepEqual(phases, [], 'Failure must not advance to appearance before another source decision')
              return { profiles: [], outcome: { status: 'skipped', reason: 'no-selection' } }
            }
            return { profiles: [], outcome }
          } },
    })
    await exports.startImport()
    assert.equal(wizardCalls, outcome.status === 'failed' ? 2 : 1)
    assert.deepEqual(phases, ['appearance'])
    assert.equal(snapshots.length, 1)
    assert.equal(snapshots[0].phase, 'appearance')
    assert.equal(snapshots[0].nuxColor, '#7DAFEF')
    assert.ok(snapshots[0].passwordSetup.sessionId)
    assert.equal(snapshots[0].passwordSetup.view, 'apple-import')
    assert.equal(snapshots[0].passwordSetup.appleImport.state, 'unavailable')
    // The real handler must finish its drain so a later import can own it.
    const nextDrain = drain.begin()
    nextDrain.finish()
  }
})

test('native scene/action wiring keeps Back read-only and includes bounded native controls', () => {
  const native = readFileSync(new URL('../../native/macos-settings/src/controllers/nux/nux_window_controller.inc.mm', import.meta.url), 'utf8')
  const scene = readFileSync(new URL('../../native/macos-settings/src/controllers/nux/nux_password_setup.inc.mm', import.meta.url), 'utf8')
  // Page changes use the documented narrative exception; short controls
  // retain the shared interaction token and Reduced Motion stays immediate.
  assert.match(native, /CFTimeInterval duration = RadiusNuxNarrativeDuration/)
  assert.match(native, /context.duration = RadiusInteractionDuration/)
  assert.match(native, /if \(NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion\) animated = NO/)
  assert.match(native, /\[self emitPasswordSetupOperation:@"back"\]/)
  assert.match(native, /\[self emitPasswordSetupOperation:@"show"\]/)
  assert.match(scene, /RadiusSettingsActionButton/)
  assert.match(scene, /NSScrollView/)
  assert.match(scene, /Import from Apple Passwords/)
  assert.match(scene, /Import into Radius Passwords isn’t available in this build/)
  assert.match(scene, /No export is needed/)
  assert.match(scene, /button\(busy\?@"Continuing…":@"Skip",@"skip",YES\)/)
  assert.match(scene, /!sender.enabled/)
  assert.doesNotMatch(scene, /NSOpenPanel|NSSecureTextField|SecItem|registerForDraggedTypes|providerId|selectedProviderId|Choose File/)

})

test('new phase/action parsing cannot become close or a provider command', () => {
  const source = readFileSync(new URL('../../src/main/features/settings/native-settings-bridge.ts', import.meta.url), 'utf8')
  const file = ts.createSourceFile('bridge.ts', source, ts.ScriptTarget.Latest, true)
  const parser = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'parseNativeNuxAction')
  assert.ok(parser)
  const code = ts.transpileModule(`${parser.getText(file)}\nexports.parse = parseNativeNuxAction`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {} as { parse: (json: string) => { type: string } }
  runInNewContext(code, {
    exports, PRODUCT_ANALYTICS_NUX_STEPS, PRODUCT_ANALYTICS_NUX_ACTIONS, parseNuxPasswordSetupAction,
    requiredString: (value: unknown) => typeof value === 'string' ? value : '',
    optionalString: (value: unknown) => typeof value === 'string' ? value : undefined,
  })
  assert.equal(exports.parse(JSON.stringify({ type: 'analytics-step-viewed', step: 'password-setup' })).type, 'analytics-step-viewed')
  assert.equal(exports.parse(JSON.stringify({ type: 'password-setup', sessionId: 'fixture', operation: 'connect' })).type, 'analytics-ignored')
  assert.equal(exports.parse(JSON.stringify({ type: 'password-setup', sessionId: 'fixture', operation: 'later' })).type, 'password-setup')
  assert.equal(exports.parse(JSON.stringify({ type: 'analytics-step-viewed', step: 'appearance' })).type, 'analytics-step-viewed')
  assert.equal(exports.parse(JSON.stringify({ type: 'analytics-step-viewed', step: 'import-result' })).type, 'analytics-step-viewed')
  assert.equal(exports.parse(JSON.stringify({ type: 'analytics-step-viewed', step: 'unknown-step' })).type, 'analytics-ignored')
  for (const action of ['import_chrome_access_requested', 'import_rediscovery_requested', 'appearance_skipped']) {
    assert.equal(exports.parse(JSON.stringify({ type: 'analytics-interaction', action })).type, 'analytics-interaction')
  }
  assert.deepEqual(JSON.parse(JSON.stringify(exports.parse(JSON.stringify({ type: 'set-nux-color', color: '#abcDEF', password: 'SYNTHETIC_SECRET' })))),
    { type: 'set-nux-color', color: '#ABCDEF' })
  for (const color of ['', '#fff', '#12345678', '#12XX56', 'red', null, 42, { hex: '#ABCDEF' }])
    assert.equal(exports.parse(JSON.stringify({ type: 'set-nux-color', color })).type, 'analytics-ignored')
})
