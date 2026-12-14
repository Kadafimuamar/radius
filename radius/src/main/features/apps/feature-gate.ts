import { app } from 'electron'
import { getNativeSettingsPreferences, type NativeSettingsPreferences } from '../settings/settings-preferences-store'

const NATIVE_APPS_SWITCH = 'experimental-isolated-app-tabs'
let launchEnabled: boolean | undefined
let runtimeAvailable = false

export interface RadiusAppsFeatureState {
  requestedEnabled: boolean
  launchEnabled: boolean
  environmentOverride: boolean
  available: boolean
}

export function radiusAppsRequestedEnabled(
  preferences: Pick<NativeSettingsPreferences, 'experimentalApps'>,
  envValue = process.env.RADIUS_EXPERIMENTAL_APPS,
): boolean {
  if (envValue === '1') return true
  if (envValue === '0') return false
  return preferences.experimentalApps === true
}

/** Resolve once, after userData selection and before Electron readiness. A
 * Settings edit must not start workers on a process lacking native isolation. */
export function configureRadiusAppsBeforeReady(): void {
  if (launchEnabled !== undefined) return
  if (app.isReady()) throw new Error('Radius Apps must be configured before app readiness')
  const enabled = radiusAppsRequestedEnabled(getNativeSettingsPreferences())
  if (enabled) app.commandLine.appendSwitch(NATIVE_APPS_SWITCH)
  else app.commandLine.removeSwitch(NATIVE_APPS_SWITCH)
  launchEnabled = enabled
}

export const radiusAppsEnabled = (): boolean => launchEnabled === true

export function setRadiusAppsRuntimeAvailable(available: boolean): void {
  runtimeAvailable = available && radiusAppsEnabled()
}

export function radiusAppsFeatureState(
  preferences: Pick<NativeSettingsPreferences, 'experimentalApps'>,
): RadiusAppsFeatureState {
  return {
    requestedEnabled: radiusAppsRequestedEnabled(preferences),
    launchEnabled: radiusAppsEnabled(),
    environmentOverride: ['0', '1'].includes(process.env.RADIUS_EXPERIMENTAL_APPS ?? ''),
    available: runtimeAvailable,
  }
}
