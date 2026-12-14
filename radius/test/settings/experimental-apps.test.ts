import assert from 'node:assert/strict'
import test from 'node:test'
import { buildExperimentalAppsRows } from '../../src/main/features/settings/experimental-apps-snapshot'
import { isSettingsActionAvailable } from '../../src/shared/settings/availability'
import { loadSourceDeclarations } from '../helpers/source-declarations'

test('Apps is shown as an opt-in experiment with separate permission and schedule approval', () => {
  for (const requestedEnabled of [false, true]) {
    const rows = buildExperimentalAppsRows({ requestedEnabled, launchEnabled: false, environmentOverride: false, available: false })
    assert.equal(rows[0].label, 'Experimental')
    assert.equal(rows[1].checkboxValue, requestedEnabled)
    assert.deepEqual(rows[1].actionPayload, { type: 'update-preference', key: 'experimentalApps', value: !requestedEnabled })
    assert.equal(rows[2].buttonEnabled, false)
    assert.match(rows[2].description ?? '', /Permissions and schedules require separate approval/)
    if (requestedEnabled) assert.match(rows[1].description ?? '', /Restart Radius to enable Apps/)
  }
})

test('Apps settings distinguish active, pending disable, unavailable and env-controlled launches', () => {
  const active = { requestedEnabled: true, launchEnabled: true, environmentOverride: false, available: true }
  const rows = buildExperimentalAppsRows(active)
  assert.equal(rows[2].buttonEnabled, true)
  assert.deepEqual(rows[2].actionPayload, { type: 'open-apps-manager' })
  const disabled = buildExperimentalAppsRows({ ...active, requestedEnabled: false })
  assert.equal(disabled[2].buttonEnabled, false)
  assert.match(disabled[1].description ?? '', /schedules remain active until then/)
  const failed = buildExperimentalAppsRows({ ...active, available: false })
  assert.equal(failed[2].buttonEnabled, false)
  assert.match(failed[1].description ?? '', /unavailable in this launch/)
  const overridden = buildExperimentalAppsRows({ ...active, environmentOverride: true })
  assert.equal(overridden[1].enabled, false)
  assert.match(overridden[1].description ?? '', /Controlled by RADIUS_EXPERIMENTAL_APPS/)
})

test('Open Apps dispatches in the Settings profile and leaves focus with the opened tab', async () => {
  const profiles: string[] = []
  const handlers: { openAppsManager?: (id: string) => Promise<void> } = {
    openAppsManager: async id => { profiles.push(id) },
  }
  let profile: string | null = 'profile-in-settings'
  const { handleMacNativeActionImpl } = loadSourceDeclarations('src/main/features/settings/settings-router.ts', ['handleMacNativeActionImpl'], {
    isSettingsActionAvailable, latestMacOptions: { section: 'general' },
    getSettingsProfileId: () => profile, profileSettingsHandlers: handlers,
  })
  assert.deepEqual(await handleMacNativeActionImpl({ type: 'open-apps-manager' }), { preserveSettingsFocus: false })
  assert.deepEqual(profiles, ['profile-in-settings'])
  profile = null
  await assert.rejects(handleMacNativeActionImpl({ type: 'open-apps-manager' }), /unavailable/)
  profile = 'profile-in-settings'
  delete handlers.openAppsManager
  await assert.rejects(handleMacNativeActionImpl({ type: 'open-apps-manager' }), /unavailable/)
  assert.equal(profiles.length, 1)
})
