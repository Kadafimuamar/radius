import type { AppearanceSnapshot } from '@shared/appearance/contracts'
import type { SettingsWindowShowOptions } from '@shared/settings/contracts'
import type { BrowserShellAgentHarnessConnectResponse } from '@shared/agent-auth/contracts'

export interface ProfileSettingsActions {
  openAppsManager?: (profileId: string) => Promise<void>
  getFocusedProfileId: () => string | null
  openProfileWindow: (profileId: string) => void
  openUrlInProfile: (profileId: string, url: string) => Promise<void> | void
  createProfile: (name: string, sourceWindowId?: number) => Promise<string | null> | string | null
  renameProfile: (profileId: string, name: string) => Promise<string | null> | string | null
  deleteProfile: (profileId: string) => Promise<string | null> | string | null
  setDefaultProfile: (profileId: string) => Promise<string | null> | string | null
  setProfileColor: (profileId: string, color: string) => Promise<string | null> | string | null
  importChromeProfile: () => Promise<void> | void
  onSpacesChanged?: () => void
  onSpaceLookPreview?: () => void
  setSpaceProfile?: (spaceId: string, profileId: string) => Promise<void>
  deleteSpace?: (spaceId: string) => Promise<void>
  openSpace?: (spaceId: string, sourceWindowId?: number) => Promise<void>
  onPreferencesChanged?: (updates: Record<string, unknown>) => void
}

interface SettingsRouter {
  configureProfileSettingsActions(handlers: ProfileSettingsActions): void
  connectAgentHarnessFromChat(provider: string, mode?: 'sign-in' | 'check'): Promise<BrowserShellAgentHarnessConnectResponse>
  setSpaceProfileFromMenu(spaceId: string, profileId: string): Promise<void>
  openSettingsWindow(options?: SettingsWindowShowOptions): unknown
  refreshSettingsWindow(options?: SettingsWindowShowOptions): unknown
  refreshSyncSettingsWindow(): void
  refreshSettingsPreferences(): void
  updateNativeSettingsAppearance(snapshot: AppearanceSnapshot): boolean
  shutdownSettingsRouter(): Promise<void>
}

/** Optional application UI. Notifications and shutdown must never initialize it. */
export function createSettingsRuntime(
  load: () => Promise<SettingsRouter>,
  reportError: (error: unknown) => void,
) {
  let router: SettingsRouter | undefined
  let pending: Promise<SettingsRouter> | undefined
  let handlers: Parameters<SettingsRouter['configureProfileSettingsActions']>[0] | undefined
  let appearance: AppearanceSnapshot | undefined
  let disposed = false
  let shutdown: Promise<void> | undefined

  function getRouter(): Promise<SettingsRouter> {
    if (disposed) return Promise.reject(new Error('Settings runtime is disposed'))
    return pending ??= Promise.resolve().then(load).then((loaded) => {
      router = loaded
      if (!disposed) {
        if (handlers) loaded.configureProfileSettingsActions(handlers)
        if (appearance) loaded.updateNativeSettingsAppearance(appearance)
      }
      return loaded
    })
  }

  function invoke<T>(operation: (loaded: SettingsRouter) => T): Promise<Awaited<T>> {
    const result = getRouter().then((loaded) => {
      if (disposed) throw new Error('Settings runtime is disposed')
      return operation(loaded)
    })
    // Menus intentionally ignore the result; IPC callers still receive the
    // original rejection. Never retry auth/actions after an ambiguous failure.
    void result.catch(reportError)
    return result as Promise<Awaited<T>>
  }

  function notify(operation: (loaded: SettingsRouter) => unknown): void {
    if (disposed || !pending) return
    if (router) {
      try { void Promise.resolve(operation(router)).catch(reportError) } catch (error) { reportError(error) }
      return
    }
    void pending.then((loaded) => {
      if (!disposed) return operation(loaded)
      return undefined
    }).catch(reportError)
  }

  return {
    configureProfileSettingsActions(next: NonNullable<typeof handlers>): void {
      if (disposed) return
      handlers = next
      router?.configureProfileSettingsActions(next)
    },
    updateNativeSettingsAppearance(next: AppearanceSnapshot): boolean {
      if (disposed) return false
      appearance = next
      return router?.updateNativeSettingsAppearance(next) ?? false
    },
    openSettingsWindow(options?: SettingsWindowShowOptions) {
      return invoke((loaded) => loaded.openSettingsWindow(options))
    },
    connectAgentHarnessFromChat(...args: Parameters<SettingsRouter['connectAgentHarnessFromChat']>) {
      return invoke((loaded) => loaded.connectAgentHarnessFromChat(...args))
    },
    setSpaceProfileFromMenu(...args: Parameters<SettingsRouter['setSpaceProfileFromMenu']>) {
      return invoke((loaded) => loaded.setSpaceProfileFromMenu(...args))
    },
    refreshSettingsWindow(options?: SettingsWindowShowOptions): void {
      notify((loaded) => loaded.refreshSettingsWindow(options))
    },
    refreshSyncSettingsWindow(): void {
      notify((loaded) => loaded.refreshSyncSettingsWindow())
    },
    refreshSettingsPreferences(): void {
      notify((loaded) => loaded.refreshSettingsPreferences())
    },
    shutdownSettingsRouter(): Promise<void> {
      disposed = true
      handlers = undefined
      appearance = undefined
      return shutdown ??= pending
        ? pending.catch((error: unknown) => {
          // Configuration can fail after import; that partially initialized
          // router still owns resources and must receive shutdown.
          if (router) return router
          throw error
        }).then((loaded) => loaded.shutdownSettingsRouter())
        : Promise.resolve()
    },
  }
}
