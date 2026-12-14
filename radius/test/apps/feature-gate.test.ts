import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { loadSourceDeclarations } from '../helpers/source-declarations'
import type * as FeatureGate from '../../src/main/features/apps/feature-gate'

function fixture(enabled = false, override?: string) {
  const preferences = { experimentalApps: enabled }
  const env = { RADIUS_EXPERIMENTAL_APPS: override }
  const calls: string[][] = []
  const state = { ready: false }
  const gate = loadSourceDeclarations<typeof FeatureGate>('src/main/features/apps/feature-gate.ts', [
    'NATIVE_APPS_SWITCH', 'launchEnabled', 'runtimeAvailable', 'radiusAppsRequestedEnabled',
    'configureRadiusAppsBeforeReady', 'radiusAppsEnabled', 'setRadiusAppsRuntimeAvailable', 'radiusAppsFeatureState',
  ], {
    app: { isReady: () => state.ready, commandLine: {
      appendSwitch: (key: string) => calls.push(['append', key]),
      removeSwitch: (key: string) => calls.push(['remove', key]),
    } },
    process: { env }, getNativeSettingsPreferences: () => preferences,
  })
  return { gate, preferences, env, state, calls }
}

test('Apps defaults off and native admission agrees with the saved preference', () => {
  for (const enabled of [false, true]) {
    const f = fixture(enabled)
    assert.equal(f.gate.radiusAppsEnabled(), false, 'imports cannot enable Apps')
    f.gate.configureRadiusAppsBeforeReady()
    assert.equal(f.gate.radiusAppsEnabled(), enabled)
    assert.deepEqual(f.calls, [[enabled ? 'append' : 'remove', 'experimental-isolated-app-tabs']])
  }
})

test('only explicit 1/0 environment overrides win over the saved preference', () => {
  for (const preference of [false, true]) for (const override of [undefined, '', 'true', 'false', '1', '0']) {
    const f = fixture(preference, override)
    f.gate.configureRadiusAppsBeforeReady()
    const expected = override === '1' || (override !== '0' && preference)
    assert.equal(f.gate.radiusAppsEnabled(), expected)
    assert.equal(f.gate.radiusAppsFeatureState(f.preferences).environmentOverride, override === '1' || override === '0')
  }
})

test('mid-session settings changes never enable or disable the running native gate', () => {
  for (const enabled of [false, true]) {
    const f = fixture(enabled)
    f.gate.configureRadiusAppsBeforeReady()
    f.state.ready = true
    f.preferences.experimentalApps = !enabled
    f.gate.configureRadiusAppsBeforeReady()
    assert.equal(f.gate.radiusAppsEnabled(), enabled)
    assert.equal(f.gate.radiusAppsFeatureState(f.preferences).requestedEnabled, !enabled)
    assert.equal(f.calls.length, 1)
  }
})

test('late startup is rejected and availability requires successful opted-in startup', () => {
  const late = fixture(true)
  late.state.ready = true
  assert.throws(() => late.gate.configureRadiusAppsBeforeReady(), /before app readiness/)
  assert.equal(late.gate.radiusAppsEnabled(), false)
  assert.deepEqual(late.calls, [])
  for (const enabled of [false, true]) {
    const f = fixture(enabled)
    f.gate.configureRadiusAppsBeforeReady()
    assert.equal(f.gate.radiusAppsFeatureState(f.preferences).available, false)
    f.gate.setRadiusAppsRuntimeAvailable(true)
    assert.equal(f.gate.radiusAppsFeatureState(f.preferences).available, enabled)
    f.gate.setRadiusAppsRuntimeAvailable(false)
    assert.equal(f.gate.radiusAppsFeatureState(f.preferences).available, false)
  }
})

test('disabled Apps never construct a service, worker, store or host', async () => {
  const f = fixture()
  f.gate.configureRadiusAppsBeforeReady()
  const bootstrap = loadSourceDeclarations('src/main/features/apps/bootstrap.ts', ['startRadiusApps'], {
    radiusAppsEnabled: f.gate.radiusAppsEnabled,
    RadiusAppsService: class { constructor() { assert.fail('disabled service constructed') } },
  })
  assert.equal(await bootstrap.startRadiusApps({}), undefined)
})

test('startup pins the Apps switch after userData selection but before readiness', () => {
  const source = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
  const configure = source.indexOf('configureRadiusAppsBeforeReady()')
  assert.ok(configure > source.indexOf("app.setPath('userData', join(app.getPath('appData'), 'Radius'))"))
  assert.ok(configure < source.indexOf('app.whenReady()'))
  assert.match(source, /setRadiusAppsRuntimeAvailable\(Boolean\(appsService\)\)/)
})
