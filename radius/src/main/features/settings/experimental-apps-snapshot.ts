import type { NativeSettingsInfoRowSnapshot } from '@shared/settings/types'
import type { RadiusAppsFeatureState } from '../apps/feature-gate'

export function buildExperimentalAppsRows(state: RadiusAppsFeatureState): NativeSettingsInfoRowSnapshot[] {
  const pendingRestart = state.requestedEnabled !== state.launchEnabled
  const status = pendingRestart
    ? state.requestedEnabled
      ? 'Restart Radius to enable Apps.'
      : 'Restart Radius to disable Apps. Apps and enabled schedules remain active until then.'
    : state.launchEnabled && !state.available
      ? 'The Apps runtime is unavailable in this launch.'
      : 'Changes take effect after restarting Radius.'
  return [
    { id: 'general-experimental', label: 'Experimental', kind: 'section-header' },
    {
      id: 'experimental-apps', label: 'Radius Apps', kind: 'checkbox',
      checkboxValue: state.requestedEnabled, enabled: !state.environmentOverride,
      description: `Run local app bundles with explicit permissions. Requires an Apps-enabled Electron build. ${status}${state.environmentOverride ? ' Controlled by RADIUS_EXPERIMENTAL_APPS.' : ''}`,
      actionPayload: { type: 'update-preference', key: 'experimentalApps', value: !state.requestedEnabled },
    },
    {
      id: 'experimental-apps-manager', label: 'Manage Radius Apps', buttonLabel: 'Open Apps',
      buttonEnabled: state.available && state.requestedEnabled,
      description: 'Install and review apps for this profile. Permissions and schedules require separate approval.',
      actionPayload: { type: 'open-apps-manager' },
    },
  ]
}
