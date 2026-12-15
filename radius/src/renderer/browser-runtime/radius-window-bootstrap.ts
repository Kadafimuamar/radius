import type { NativeWindowSession } from './native-window-session'
import { startLocalGroupTitleProvider } from './group-title-provider'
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

/** Radius policy surrounds the generic browser session; none of it is a React lifecycle. */
export function startRadiusWindowBootstrap(
  runtime: NativeWindowSession,
  configuration: { mainOwned?: boolean; nativeShellPreference?: unknown; nativeSplitControlPreference?: unknown } = {},
): () => void {
  let disposed = false
  let handedOff = false
  let contextReady = false
  let adapter: AppKitWindowAdapter | null = null
  const adapterSubscriptions: Array<() => void> = []
  const stopObservingAdapter = () => {
    for (const unsubscribe of adapterSubscriptions.splice(0)) unsubscribe()
  }
  const reconcile = () => {
    if (disposed || handedOff || configuration.mainOwned) return
    // The richer application adapter uses the same transport session. Relinquish
    // subscriptions before it publishes, without hide/show or viewport teardown.
    if (rendererNativeBrowserShellTabsBridgeStore.getSnapshot()) {
      handedOff = true
      const detached = adapter
      adapter = null
      detached?.detach()
      stopObservingAdapter()
      return
    }
    if (!contextReady) return
    const profile = rendererProfilesStore.getSnapshot().currentProfile
    const { session } = rendererAuthSessionStore.getSnapshot()
    if (!profile || !(session.authenticated || session.authDisabled)
      || rendererNativeBrowserShellModeStore.getSnapshot().mode !== 'native') {
      adapter?.dispose()
      adapter = null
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
      adapter = new AppKitWindowAdapter(runtime, getWindowNativeBrowserShellSessionController(),
        presentation, rendererNativeBrowserShellModeStore.reportUnavailable)
      adapter.start()
      const attached = adapter
      void attached.flush().then((shown) => {
        // Only remove the static, entry-owned splash. Never clear a React
        // subtree that might already have mounted during native attachment.
        if (shown && !disposed && adapter === attached) {
          document.querySelector('[data-window-startup-splash]')?.remove()
        }
      })
    }
  }
  initializeWindowRendererAppearanceApplication()
  const disposeGroupTitles = configuration.mainOwned
    ? startLocalGroupTitleProvider(window.browserShell.localGroupTitles) : null
  // These observers exist only while this document owns the lightweight
  // adapter. Main-owned windows never need them, and a completed handoff is
  // permanent even if the richer shell subsequently clears its bridge.
  reconcile()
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
  rendererAuthSessionStore.start()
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
    reconcile()
  }).catch((error: unknown) => {
    console.warn('[browser-window-session] native window context unavailable', error)
  })
  const dispose = () => {
    if (disposed) return
    disposed = true
    disposeGroupTitles?.()
    stopObservingAdapter()
    const owned = adapter
    adapter = null
    owned?.dispose()
    window.removeEventListener('unload', dispose)
  }
  window.addEventListener('unload', dispose, { once: true })
  return dispose
}
