import type { NativeWindowSession } from './native-window-session'
import { startLocalGroupTitleProvider, type LocalGroupTitleProvider } from './group-title-provider'
import { AppKitWindowAdapter, type AppKitWindowPresentation } from './appkit-window-adapter'
import { rendererAuthSessionStore } from '@renderer/features/auth/renderer-auth-session-store'
import { rendererProfilesStore } from '@renderer/features/profiles/state/renderer-profiles-store'
import { rendererAppearanceStore } from '@renderer/shared/appearance/renderer-appearance-store'
import { initializeWindowRendererAppearanceApplication } from '@renderer/shared/appearance/renderer-appearance-application-service'
import { rendererNativeBrowserShellTabsBridgeStore } from '@renderer/features/native-shell/native-browser-shell-tabs-bridge'
import { rendererNativeBrowserShellModeStore } from '@renderer/features/native-shell/native-browser-shell-mode'
import {
  getRendererNativeBrowserShellId,
  getWindowNativeBrowserShellSessionController,
} from '@renderer/features/native-shell/native-browser-shell-session'
import { resolveProfileColor } from '@shared/profiles/palette'
import { NEWTAB_URL } from '@shared/internal-pages/urls'
import { radiusContentWebPreferences } from '@renderer/features/tabs/runtime/content-web-preferences'

export interface RadiusWindowBootstrap {
  (): void
  tryPauseForCheckpoint(): boolean
  resumeFromCheckpoint(): boolean
}

/** Radius policy surrounds the generic browser session; none of it is a React lifecycle. */
export function startRadiusWindowBootstrap(
  runtime: NativeWindowSession,
  configuration: { mainOwned?: boolean; nativeShellPreference?: unknown; nativeSplitControlPreference?: unknown } = {},
): RadiusWindowBootstrap {
  let disposed = false
  let handedOff = false
  let contextReady = false
  let browserContext = false
  let checkpointPaused = false
  let adapter: AppKitWindowAdapter | null = null
  let disposeGroupTitles: LocalGroupTitleProvider | null = null
  const adapterSubscriptions: Array<() => void> = []
  // Detach ownership before calling foreign cleanup, then attempt every release.
  // A failed provider must not keep the other stores or native adapter alive.
  const releaseAll = (cleanups: Array<() => void>) => {
    let failed = false, firstError: unknown
    for (const cleanup of cleanups) {
      try { cleanup() }
      catch (error) { if (!failed) { failed = true; firstError = error } }
    }
    if (failed) throw firstError
  }
  const stopObservingAdapter = () => {
    releaseAll(adapterSubscriptions.splice(0))
  }
  const dispose: RadiusWindowBootstrap = Object.assign(() => {
    if (disposed) return
    disposed = true
    checkpointPaused = false
    const owned = adapter, groupTitles = disposeGroupTitles
    adapter = null
    disposeGroupTitles = null
    releaseAll([
      () => window.removeEventListener('unload', dispose),
      () => groupTitles?.(),
      stopObservingAdapter,
      () => owned?.dispose(),
    ])
  }, {
    tryPauseForCheckpoint(): boolean {
      // Only a managed, service-only Space host may use this product boundary.
      // Keep the provider's handlers installed so cancellation/abort can resume
      // the same owner; an in-flight inference must settle before admission.
      if (disposed || checkpointPaused || !configuration.mainOwned || !contextReady || !browserContext
        || rendererNativeBrowserShellModeStore.getSnapshot().mode !== 'native'
        || !disposeGroupTitles?.tryPauseForCheckpoint()) return false
      if (disposed) return false
      checkpointPaused = true
      return true
    },
    resumeFromCheckpoint(): boolean {
      if (disposed || !checkpointPaused) return false
      if (!disposeGroupTitles?.resumeFromCheckpoint()) return false
      checkpointPaused = false
      return !disposed
    },
  })
  const reconcile = () => {
    if (disposed || handedOff || configuration.mainOwned) return
    // The richer application adapter uses the same transport session. Relinquish
    // subscriptions before it publishes, without hide/show or viewport teardown.
    if (rendererNativeBrowserShellTabsBridgeStore.getSnapshot()) {
      handedOff = true
      const detached = adapter
      adapter = null
      releaseAll([() => detached?.detach(), stopObservingAdapter])
      return
    }
    if (!contextReady) return
    const profile = rendererProfilesStore.getSnapshot().currentProfile
    const { session } = rendererAuthSessionStore.getSnapshot()
    if (!profile || !(session.authenticated || session.authDisabled)
      || rendererNativeBrowserShellModeStore.getSnapshot().mode !== 'native') {
      const detached = adapter
      adapter = null
      detached?.dispose()
      return
    }
    const presentation: AppKitWindowPresentation = {
      shellId: getRendererNativeBrowserShellId(),
      profileName: profile.name,
      accentColor: resolveProfileColor(profile).hex,
      dark: profile.offTheRecord === true || rendererAppearanceStore.getSnapshot().resolvedTheme === 'dark',
      privateWindow: profile.offTheRecord === true,
      newTabOptions: {
        url: profile.newtabOverride?.url ?? NEWTAB_URL,
        partition: profile.partition,
        allowChromeHistory: profile.allowChromeHistory !== false,
        allowChromeSettings: profile.allowChromeSettings !== false,
        allowChromeWebUI: profile.allowChromeWebUI !== false,
        webPreferences: radiusContentWebPreferences(),
        preloadPath: window.browserShell.getContentViewKeybindingsPreloadPath(),
      },
    }
    if (adapter) adapter.updatePresentation(presentation)
    else {
      const attached = new AppKitWindowAdapter(runtime, getWindowNativeBrowserShellSessionController(),
        presentation, rendererNativeBrowserShellModeStore.reportUnavailable)
      adapter = attached
      attached.start()
      if (disposed || handedOff || adapter !== attached) return
      void attached.flush().then((shown) => {
        // Only remove the static, entry-owned splash. Never clear a React
        // subtree that might already have mounted during native attachment.
        if (shown && !disposed && adapter === attached) {
          document.querySelector('[data-window-startup-splash]')?.remove()
        }
      }).catch((error: unknown) => {
        console.warn('[browser-window-session] native presentation unavailable', error)
      })
    }
  }
  window.addEventListener('unload', dispose, { once: true })
  try {
    initializeWindowRendererAppearanceApplication()
    if (disposed) return dispose
    if (configuration.mainOwned) {
      const cleanup = startLocalGroupTitleProvider(window.browserShell.localGroupTitles)
      if (disposed) { cleanup(); return dispose }
      disposeGroupTitles = cleanup
    }
    // These observers exist only while this document owns the lightweight
    // adapter. Main-owned windows never need them, and a completed handoff is
    // permanent even if the richer shell subsequently clears its bridge.
    reconcile()
    if (disposed) return dispose
    if (!configuration.mainOwned) {
      for (const store of [rendererNativeBrowserShellTabsBridgeStore, rendererAuthSessionStore,
        rendererProfilesStore, rendererAppearanceStore, rendererNativeBrowserShellModeStore]) {
        if (handedOff || disposed) break
        const unsubscribe = store.subscribe(reconcile)
        // A subscription can synchronously publish the handoff before returning
        // its cleanup handle. Such a handle must never outlive the retired owner.
        if (handedOff || disposed) unsubscribe()
        else adapterSubscriptions.push(unsubscribe)
      }
    }
    if (disposed) return dispose
    rendererAuthSessionStore.start()
    if (disposed) return dispose
    // A failed context query must not turn a popup or PWA into a browser window.
    void window.browserShell.getPwaWindowContext().then((context) => {
      if (disposed) return
      rendererNativeBrowserShellModeStore.configure({
        ...configuration,
        platform: window.browserShell.platform.os,
        isStandaloneWindow: context.mode !== 'browser',
        pagePopupWindow: context.mode === 'page-popup',
        allowLegacyReactFallback: window.browserShell.isTestBridgeEnabled,
      })
      contextReady = true
      browserContext = context.mode === 'browser'
      reconcile()
    }).catch((error: unknown) => {
      console.warn('[browser-window-session] native window context unavailable', error)
    })
  } catch (error) {
    // Preserve the startup failure while still attempting every installed cleanup.
    try { dispose() }
    catch (cleanupError) { console.warn('[browser-window-session] bootstrap cleanup failed', cleanupError) }
    throw error
  }
  return dispose
}
