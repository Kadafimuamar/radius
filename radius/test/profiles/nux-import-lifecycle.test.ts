import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import * as coordinator from '../../src/main/features/nux/nux-import-coordinator'
import * as outcomes from '../../src/main/features/nux/nux-import-outcome'
import { createNuxImportResultPage } from '../../src/main/features/nux/nux-import-result-page'
import { createNuxImportDrain } from '../../src/main/features/nux/nux-import-drain'
import { defaultSpaceLook } from '../../src/shared/profiles/space-look'
import { runBrowserImportLaunch } from '../../src/main/features/profiles/import/browser-import-launch'

const ts: typeof import('typescript') = createRequire(import.meta.url)('typescript')
function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

test('replay waits for the old executor to drain; stale cleanup cannot unlock the new run', async () => {
  const lifecycle = coordinator.createNuxImportLifecycle()
  lifecycle.startSession()
  const first = await lifecycle.begin()
  assert.ok(first)
  assert.equal(await lifecycle.begin(), null, 'duplicate click is ignored')
  lifecycle.invalidate()
  assert.equal(first.isCurrent(), false)
  lifecycle.startSession()
  let ready = false
  const pending = lifecycle.begin().then((run) => { ready = true; return run })
  await new Promise(setImmediate)
  assert.equal(ready, false)
  first.finish()
  const second = await pending
  assert.ok(second)
  assert.equal(second.isCurrent(), true)
  first.finish()
  assert.equal(second.isCurrent(), true)
  assert.equal(await lifecycle.begin(), null)
  second.finish()
})

test('a second close/replay discards requests queued behind an old executor', async () => {
  const lifecycle = coordinator.createNuxImportLifecycle()
  lifecycle.startSession()
  const first = await lifecycle.begin()
  assert.ok(first)
  lifecycle.startSession()
  const stale = lifecycle.begin()
  lifecycle.startSession()
  const latest = lifecycle.begin()
  first.finish()
  assert.equal(await stale, null)
  const last = await latest
  assert.ok(last)
  assert.equal(last.isCurrent(), true)
  last.finish()
})

const main = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
const start = main.indexOf("  if (action.type === 'start-import') {")
const end = main.indexOf("  if (action.type === 'connect-harness') {", start)
const code = ts.transpileModule(`export async function startImport() {
  const nativeNuxImportDrain = createNuxImportDrain();
  const nativeNuxSkip = { requested: () => false };
  let startupNativeNuxPreparation = null;
  const prewarmStartupNativeNuxBrowser = () => {};
  const nuxProfileDebug = () => {};
  let nativeNuxImportedProfileIds = [];
  let nativeNuxPreparedWorkspace;
  const nativeNuxBootstrapStore = () => ({ imported: () => {} });
  const nativeNuxWorkspace = () => ({});
  const action = { type: 'start-import' };
  ${main.slice(start, end)}
}`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText

for (const condition of ['missing-profile', 'missing-space', 'default-rejected', 'published'] as const) {
  test(`actual NUX handoff validates imported profile publication: ${condition}`, async () => {
    const lifecycle = coordinator.createNuxImportLifecycle()
    lifecycle.startSession()
    const profile = { id: 'imported', name: 'Arc', partition: 'persist:imported', createdAtMs: 1 }
    let wizardCalls = 0, defaultSelections = 0
    const phases: string[] = [], failures: string[] = []
    const exports = {} as { startImport: () => Promise<void> }
    runInNewContext(code, {
      exports, console, createNuxImportDrain, nativeNuxImportLifecycle: lifecycle,
      nativeNuxBrowserImportDiscovery: { consume: async () => ({ profiles: [], warnings: [] }) },
      nativeNuxAnalytics: { interaction() {}, stepFailed: (_: string, reason: string) => failures.push(reason) },
      profileRegistry: {
        getProfile: () => condition === 'missing-profile' ? null : profile,
        setDefaultProfile: () => { defaultSelections++; return condition === 'default-rejected' ? null : profile },
        getDefaultProfileId: () => 'imported',
      },
      spaceRegistry: { list: () => condition === 'missing-space' ? [] :
        Array.from({ length: 17 }, (_, i) => ({ id: `space-${i}`, profileId: profile.id })) },
      runBrowserImportLaunch, openProfileWindow: () => assert.fail('NUX must not open another window'),
      refreshApplicationMenu() {},
      nativeNuxAssets: () => ({}), nativeNuxInitialColor: () => '#112233', nativeNuxInitialLook: defaultSpaceLook,
      nativeNuxPasswordSetupAvailable: false,
      createNativeNuxPasswordSetup: () => ({ sessionId: 'fixture', handle() {}, snapshot: () => ({}) }),
      devForceChromeImportAccess: false,
      bridge: { focusNuxWindow: () => true, updateNuxWindow: (data: { phase: string }) => { phases.push(data.phase); return true } },
      require: (name: string) => {
        if (name.endsWith('nux-import-coordinator')) return coordinator
        if (name.endsWith('nux-import-outcome')) return outcomes
        if (name.endsWith('browser-import-dialog')) return { runBrowserImportWizardWithOutcome: async () => {
          wizardCalls++
          assert.ok(wizardCalls <= 2)
          if (wizardCalls === 2) {
            assert.deepEqual(phases, [], 'unpublished imports never reach appearance')
            return { profiles: [], outcome: { status: 'skipped', reason: 'no-selection' } }
          }
          return { profiles: [profile], outcome: { status: 'partial', importedProfileIds: [profile.id],
            importedProfileCount: 1, failedProfileCount: 0, warningCount: 1, categories: [] } }
        } }
        throw new Error(`Unexpected dependency ${name}`)
      },
    })
    await exports.startImport()
    assert.equal(wizardCalls, condition === 'published' ? 1 : 2)
    assert.equal(defaultSelections, condition.startsWith('missing') ? 0 : 1)
    assert.deepEqual(phases, ['appearance'])
    assert.deepEqual(failures, [condition === 'published' ? 'import_partial' : 'import_failed'])
  })
}

for (const stage of ['discovery', 'wizard', 'cancelled-wizard', 'failed-wizard'] as const) {
  test(`closing/replaying during ${stage} cannot advance or reopen the old NUX attempt`, async () => {
    const pending = deferred()
    const entered = deferred()
    const lifecycle = coordinator.createNuxImportLifecycle()
    const resultPage = createNuxImportResultPage()
    lifecycle.startSession()
    const events: string[] = []
    const telemetry: unknown[][] = []
    const pause = async (at: 'discovery' | 'wizard') => {
      if (stage === at || (at === 'wizard' && stage !== 'discovery')) { entered.resolve(); await pending.promise }
    }
    const exports = {} as { startImport: () => Promise<void> }
    runInNewContext(code, {
      exports, console, createNuxImportDrain,
      nativeNuxImportLifecycle: lifecycle,
      nativeNuxImportResultPage: resultPage,
      nativeNuxBrowserImportDiscovery: {
        hasSnapshot: () => assert.fail('Import must consume launch-time discovery without inserting a loading state'),
        consume: async () => { await pause('discovery'); return { profiles: [], warnings: [] } },
      },
      nativeNuxAnalytics: {
        interaction: (...args: unknown[]) => telemetry.push(['interaction', ...args]),
        stepFailed: (...args: unknown[]) => telemetry.push(['stepFailed', ...args]),
      },
      nativeNuxAssets: () => ({}), nativeNuxAgentHarnesses: () => [],
      devForceChromeImportAccess: false,
      bridge: {
        focusNuxWindow: () => true,
        updateNuxWindow: () => { events.push('advance'); return true },
        showNuxConfirmation: () => assert.fail('Import results must not enter a native modal loop'),
      },
      require: (name: string) => {
        if (name.endsWith('nux-import-coordinator')) return coordinator
        if (name.endsWith('nux-import-outcome')) return outcomes
        if (name.endsWith('browser-import-dialog')) return {
          runBrowserImportWizardWithOutcome: async () => {
            events.push('wizard')
            await pause('wizard')
            if (stage === 'failed-wizard') throw new Error('synthetic closed-host failure')
            return { profiles: [], outcome: stage === 'cancelled-wizard'
              ? { status: 'cancelled' } : { status: 'skipped', reason: 'no-selection' } }
          },
        }
        throw new Error(`Unexpected dependency ${name}`)
      },
    })
    const task = exports.startImport()
    await entered.promise
    lifecycle.invalidate()
    resultPage.cancel()
    pending.resolve()
    await task
    assert.equal(events.includes('advance'), false)
    assert.deepEqual(telemetry, [], 'Stale attempts must not emit result telemetry')
    assert.equal(events.filter((event) => event === 'wizard').length, stage === 'discovery' ? 0 : 1)
    assert.equal(resultPage.choose('stale-result', 'continue'), false)
    assert.equal(await lifecycle.begin(), null, 'closed host must not admit queued starts')
    lifecycle.startSession()
    const next = await lifecycle.begin()
    assert.ok(next, 'abandoned handler must release its lease')
    next.finish()
  })
}

test('close, replay, startup teardown and replay window close invalidate ownership', () => {
  assert.match(main, /function disposeNativeNuxPasswordSetup\(\): void \{\s*nativeNuxImportResultPage.cancel\(\)/,
    'Every session teardown releases an asynchronously pending result page')
  assert.match(main, /if \(action.type === 'close' \|\| action.type === 'set-default-browser' \|\| action.type === 'show-stamp'\) \{\s*if \(startupNativeNuxBrowserWindow\) \{\s*await completeStartupNativeNuxInBrowserWindow\(bridge\)\s*return\s*\}\s*disposeNativeNuxPasswordSetup\(\)\s*nativeNuxImportLifecycle.invalidate\(\)/)
  const handoff = main.slice(main.indexOf('async function completeStartupNativeNuxInBrowserWindow('), main.indexOf('async function playStartupNativeNux('))
  assert.match(handoff, /if \(!bridge\.completeNuxInBrowserWindow\(\)\) \{[\s\S]*?throw new Error[^\n]*\n\s*\}\s*disposeNativeNuxPasswordSetup\(\)\s*nativeNuxImportLifecycle.invalidate\(\)/,
    'Same-window completion invalidates import/password ownership only after native completion is accepted')
  assert.match(main, /function replayNuxFromDevMenu[^{]+\{\s*const isCurrentImportSession = nativeNuxImportLifecycle.startSession\(\)/)
  assert.match(main, /onClose: \(\) => \{\s*releaseBrowserPrompts\(\)\s*if \(isCurrentImportSession\(\)\) \{\s*nativeNuxExternalOAuthRequestId = undefined\s*nativeNuxImportLifecycle.invalidate\(\)\s*disposeNativeNuxPasswordSetup\(\)/)
  const startup = main.slice(main.indexOf('async function playStartupNativeNux('), main.indexOf('async function restoreStartupNuxOrInitialBrowserWindows('))
  const finish = startup.slice(startup.indexOf('const finish ='), startup.indexOf('const data: NativeNuxWindowData'))
  assert.match(finish, /if \(settled\) return\s*settled = true/)
  assert.match(finish, /nativeNuxPendingHarnessConnection\?\.controller\?\.abort\(\)\s*nativeNuxPendingHarnessConnection = null\s*nativeNuxPendingEmailVerification = null/)
  assert.match(finish, /if \(isCurrentImportSession\(\)\) \{\s*nativeNuxImportLifecycle.invalidate\(\)\s*disposeNativeNuxPasswordSetup\(\)\s*\}/)
  // Safe input tracing can precede the ownership guard, but action handling
  // must still remain fenced in both startup and replay callbacks.
  assert.equal([...main.matchAll(/onAction: \(action(?:: NativeNuxAction)?\) => \{\s*(?:nuxProfileDebug\([^\n]*\)\s*)?if \(!isCurrentImportSession\(\)\) return/g)].length, 2)
})

test('queued callbacks cannot start an import without an open session or revive an older session', async () => {
  const lifecycle = coordinator.createNuxImportLifecycle()
  assert.equal(await lifecycle.begin(), null)
  const firstSession = lifecycle.startSession()
  assert.equal(firstSession(), true)
  lifecycle.invalidate()
  assert.equal(firstSession(), false)
  assert.equal(await lifecycle.begin(), null)
  const secondSession = lifecycle.startSession()
  assert.equal(firstSession(), false)
  assert.equal(secondSession(), true)
})

test('a missing native host is rejected before any update or discovery, even with an open session', async () => {
  const lifecycle = coordinator.createNuxImportLifecycle()
  lifecycle.startSession()
  const exports = {} as { startImport: () => Promise<void> }
  runInNewContext(code, {
    exports, createNuxImportDrain,
    nativeNuxImportLifecycle: lifecycle,
    nativeNuxBrowserImportDiscovery: { consume: () => assert.fail('discovery checked after absent host') },
    bridge: { focusNuxWindow: () => false, updateNuxWindow: () => assert.fail('absent host updated') },
  })
  await exports.startImport()
  assert.equal(await lifecycle.begin(), null)
})

test('main retains fenced legacy result handling without inserting a discovery screen', () => {
  const handler = main.slice(start, end)
  assert.match(handler, /await nativeNuxBrowserImportDiscovery.consume\(\)/)
  assert.match(handler, /return nativeNuxImportResultPage.show\(\(id\) =>/)
  assert.match(handler, /phase: 'import-result', importResult:/)
  assert.doesNotMatch(handler, /showNuxConfirmation|hasSnapshot|phase: 'import'[,\s]|phase: 'postcard'/)
  assert.match(main, /if \(action.type === 'import-result'\) \{\s*if \(nativeNuxImportResultPage.choose\(action.resultId, action.decision\)\)/)
})

for (const status of ['completed', 'partial', 'failed', 'cancelled', 'skipped'] as const) {
  test(`${status}: main only proceeds to appearance after a non-failed import or explicit skip`, async () => {
    const lifecycle = coordinator.createNuxImportLifecycle()
    lifecycle.startSession()
    const resultPage = createNuxImportResultPage()
    const events: string[] = []
    const telemetry: unknown[][] = []
    let wizardCalls = 0
    let discoveryCalls = 0
    let resultId = ''
    let retainedOutcome: outcomes.BrowserImportOutcome | undefined
    const outcome: outcomes.BrowserImportOutcome = status === 'skipped'
      ? { status, reason: 'no-selection' }
      : status === 'failed' ? { status, reason: 'unexpected-error' }
      : status === 'cancelled' ? { status }
      : { status, importedProfileIds: [], importedProfileCount: 0, failedProfileCount: 0, warningCount: 0, categories: [] }
    const exports = {} as { startImport: () => Promise<void> }
    runInNewContext(code, {
      exports, console, createNuxImportDrain,
      nativeNuxImportLifecycle: lifecycle,
      nativeNuxImportResultPage: { ...resultPage, show: () => assert.fail('Settled import must not create a pending result page') },
      nativeNuxBrowserImportDiscovery: { consume: async () => {
        discoveryCalls++
        assert.ok(discoveryCalls <= (status === 'failed' ? 2 : 1), 'Only a failed import may reopen selection')
        return { profiles: [], warnings: [] }
      } },
      nativeNuxAnalytics: {
        interaction: (...args: unknown[]) => telemetry.push(['interaction', ...args]),
        stepFailed: (...args: unknown[]) => telemetry.push(['stepFailed', ...args]),
      },
      nativeNuxAssets: () => ({}), nativeNuxInitialColor: () => '#112233', nativeNuxInitialLook: () => defaultSpaceLook(), nativeNuxPasswordSetupAvailable: false,
      createNativeNuxPasswordSetup: (value: outcomes.BrowserImportOutcome) => {
        retainedOutcome = value
        return { sessionId: 'synthetic', handle: () => {}, snapshot: () => ({}) }
      },
      devForceChromeImportAccess: false,
      bridge: {
        focusNuxWindow: () => true,
        showNuxConfirmation: () => assert.fail('Result pages must not call synchronous native confirmation'),
        updateNuxWindow: (data: { phase: string; importResult?: { id: string; detail: string } }) => {
          events.push(data.phase)
          if (data.importResult) {
            resultId = data.importResult.id
            assert.ok(resultId)
            assert.doesNotMatch(data.importResult.detail, /synthetic\/private|password-value/)
          }
          return true
        },
      },
      require: (name: string) => {
        if (name.endsWith('nux-import-coordinator')) return coordinator
        if (name.endsWith('nux-import-outcome')) return outcomes
        if (name.endsWith('browser-import-dialog')) return { runBrowserImportWizardWithOutcome: async () => {
          wizardCalls++
          if (status === 'failed' && wizardCalls === 2) {
            assert.equal(events.includes('appearance'), false, 'failed import never reaches the empty theme page')
            return { profiles: [], outcome: { status: 'skipped', reason: 'no-selection' } }
          }
          assert.equal(wizardCalls, 1, 'Successful import must not reopen source selection')
          return { profiles: [], outcome }
        } }
        throw new Error(`Unexpected dependency ${name}`)
      },
    })
    await exports.startImport()
    assert.deepEqual(events, ['appearance'])
    assert.equal(wizardCalls, status === 'failed' ? 2 : 1)
    assert.equal(discoveryCalls, status === 'failed' ? 2 : 1)
    assert.deepEqual(telemetry, [status === 'partial' || status === 'failed'
      ? ['stepFailed', 'import_started', `import_${status}`]
      : ['interaction', `import_${status}`], ...(status === 'failed' ? [['interaction', 'import_skipped']] : [])])
    assert.deepEqual(retainedOutcome, status === 'failed' ? { status: 'skipped', reason: 'no-selection' } : outcome)
    assert.equal(resultId, '', 'No pending result ID or acknowledgement action created')
    assert.equal(resultPage.choose('stale-result', 'continue'), false)
    assert.equal(resultPage.choose('', 'continue'), false)
    const next = await lifecycle.begin()
    assert.ok(next, 'Settled handler must release its lease')
    next.finish()
  })
}
