import assert from 'node:assert/strict'
import console from 'node:console'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers'
import { URL } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'

const source = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const router = source('src/main/features/settings/settings-router.ts')
const parsed = ts.createSourceFile('router.ts', router, ts.ScriptTarget.Latest, true)
// Load the complete production gate, including its section and URL checks.
// An allow-all stub would hide unavailable actions reaching the dispatcher.
const availability = ts.transpileModule(source('src/shared/settings/availability.ts'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
// Execute the actual action dispatcher and scheduler with persistence/probes
// replaced. Never load Electron or the user's settings during these tests.
const functions = ['handleMacNativeActionImpl', 'scheduleMacPresenterRefresh'].map(name => {
  const node = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name)
  assert.ok(node, name)
  return node.getText(parsed)
}).join('\n')
function harness(initialOptions = { section: 'general' }) {
  const preferences = {}
  const refreshes = []
  const effects = []
  const timers = new Map()
  let nextTimer = 0
  const context = {
    exports: {}, URL,
    latestMacOptions: { ...initialOptions },
    macRefreshPreserveFocus: false, activeNativeActionPreservesSettingsFocus: false,
    macRefreshHarnessAuthMode: undefined, macRefreshTimer: null,
    macPresenter: { refresh: (_options, behavior) => refreshes.push(behavior) },
    setTimeout: fn => { timers.set(++nextTimer, fn); return nextTimer },
    clearTimeout: id => timers.delete(id),
    updateNativeSettingsPreferences: updates => Object.assign(preferences, updates),
    getNativeSettingsPreferences: () => preferences,
    broadcastSettingsPreferences: () => effects.push(['broadcast-preferences']),
    profileSettingsHandlers: {
      openUrlInProfile: (profileId, url) => effects.push(['open-profile-url', profileId, url]),
    },
    handleSavedDataAction: action => effects.push(['saved-data', action]),
    leaveSavedDataLibrary: () => effects.push(['leave-saved-data']),
    setGeneralDownloadSettings: updates => Object.assign(preferences, updates),
    setContentBlockingPreference: (key, value) => { preferences[key] = value },
    reloadActiveTabsForContentBlockingProfile: () => effects.push(['reload-content-blocking']),
  }
  vm.createContext(context)
  vm.runInContext(availability, context, { filename: 'settings-availability.js' })
  vm.runInContext(ts.transpileModule(functions, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context)
  return { preferences, refreshes, effects, action: context.handleMacNativeActionImpl,
    options: () => ({ ...context.latestMacOptions }),
    flush() { for (const fn of timers.values()) fn(); timers.clear() } }
}

test('toggle commits publish with cached auth rather than awaiting harness probes', async () => {
  const actions = [
    [{ type: 'update-preference', key: 'keepMacAwake', value: true }, { keepMacAwake: true }],
    [{ type: 'update-preference', key: 'experimentalApps', value: true }, { experimentalApps: true }],
    [{ type: 'update-preference', key: 'experimentalApps', value: false }, { experimentalApps: false }],
    [{ type: 'update-content-blocking-preference', key: 'enabled', value: false }, { enabled: false }],
    [{ type: 'set-ask-download-location', value: true }, { promptForDownload: true }],
  ]
  for (const [action, expectedPreferences] of actions) {
    const h = harness()
    await h.action(action)
    h.flush()
    assert.deepEqual(h.preferences, expectedPreferences, action.type)
    assert.equal(h.refreshes.length, 1, action.type)
    assert.equal(h.refreshes[0].harnessAuthMode, 'cached', action.type)
  }
})

test('unavailable Settings actions cannot mutate routing, preferences or scheduling', async () => {
  const actions = [
    { type: 'saved-data', kind: 'passwords', operation: 'open' },
    { type: 'select-section', section: 'passwords' },
    { type: 'open-electron-section', section: 'passwords' },
    ...['radius://password-manager/passwords', 'chrome://password-manager/',
      'radius://settings/passwords', 'chrome://settings/passwords/details'].map(url => (
      { type: 'open-profile-url', profileId: 'test-profile', url }
    )),
  ]
  for (const action of actions) {
    const initialOptions = { section: 'saved-data', profileId: 'test-profile' }
    const h = harness(initialOptions)
    await h.action(action)
    h.flush()
    const label = JSON.stringify(action)
    assert.deepEqual(h.options(), initialOptions, label)
    assert.deepEqual(h.preferences, {}, label)
    assert.deepEqual(h.refreshes, [], label)
    assert.deepEqual(h.effects, [], label)
  }
})

test('available Autofill actions reach the actual dispatcher branches', async () => {
  for (const type of ['select-section', 'open-electron-section']) {
    const h = harness()
    await h.action({ type, section: 'autofill' })
    h.flush()
    assert.equal(h.options().section, 'autofill', type)
    assert.equal(h.refreshes.length, type === 'open-electron-section' ? 1 : 0, type)
  }
  const h = harness()
  const action = { type: 'saved-data', kind: 'autofill', operation: 'open' }
  await h.action(action)
  assert.equal(h.options().section, 'saved-data')
  assert.deepEqual(h.effects, [['saved-data', action]])
})

test('available profile URLs are not swallowed by the availability gate', async () => {
  for (const url of ['radius://settings/autofill', 'chrome://settings/payments', 'https://example.test/passwords']) {
    const h = harness()
    await h.action({ type: 'open-profile-url', profileId: 'test-profile', url })
    assert.deepEqual(h.effects, [['open-profile-url', 'test-profile', url]])
    assert.equal(h.options().profileId, 'test-profile')
  }
})

test('rapid toggles retain the last value and coalesce one cached acknowledgement', async () => {
  const h = harness()
  for (const value of [true, false, true, false]) await h.action({ type: 'update-preference', key: 'keepMacAwake', value })
  h.flush()
  assert.equal(h.preferences.keepMacAwake, false)
  assert.equal(h.refreshes.length, 1)
  assert.equal(h.refreshes[0].harnessAuthMode, 'cached')
})

test('native switch dispatch derives each value from the live control', () => {
  const actions = source('native/macos-settings/src/controllers/actions.inc.mm')
  const method = actions.slice(actions.indexOf('- (void)performNativeCheckboxAction:'), actions.indexOf('- (void)controlTextDidEndEditing:'))
  assert.match(method, /sender\.state == NSControlStateValueOn/)
  assert.match(method, /action\[@"value"\] = @\(checked\)/)
  assert.match(method, /action\[@"channel"\] = checked \? @"nightly" : @"stable"/)
  assert.match(method, /action\[@"enabled"\] = @\(checked\)/)
})

test('a slow auth reconciliation cannot delay or overwrite newer toggle acknowledgements', async () => {
  const published = []
  const pending = []
  let value = false
  const mocks = {
    './settings-snapshot-builder': { buildNativeSettingsSnapshot: (_options, behavior) => {
      const snapshot = { value }
      return behavior?.harnessAuthMode === 'cached' ? Promise.resolve(snapshot)
        : new Promise(resolve => pending.push(() => resolve(snapshot)))
    } },
    '@main/lib/updates/update-controller': { getBrowserShellUpdateState: () => ({}) },
    '@shared/updates/native-update-presentation': { withNativeSettingsUpdateState: snapshot => snapshot },
  }
  const exports = {}
  vm.runInNewContext(ts.transpileModule(source('src/main/features/settings/settings-presenter.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, console, require: name => { assert.ok(name in mocks, name); return mocks[name] } })
  const presenter = new exports.MacNativeSettingsPresenter({ bridge: {
    updateWindow: snapshot => { published.push(snapshot.value); return true },
  } })
  for (const next of [true, false, true]) {
    value = next
    presenter.refresh({ section: 'general' }, { harnessAuthMode: 'cached' })
    await new Promise(setImmediate)
    assert.equal(published.at(-1), next, 'local preference arrives while all auth reads are unresolved')
  }
  assert.equal(pending.length, 3)
  for (const finish of pending.reverse()) finish()
  await new Promise(setImmediate)
  assert.deepEqual(published, [true, false, true, true], 'superseded auth results are discarded')
})
