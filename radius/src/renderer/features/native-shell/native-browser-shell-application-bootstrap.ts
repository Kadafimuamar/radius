import {
  getWindowNativeBrowserShellApplicationController,
  type NativeBrowserShellApplicationController,
} from './native-browser-shell-application-controller'
import {
  rendererNativeBrowserShellModeStore,
  type RendererNativeBrowserShellModeStore,
} from './native-browser-shell-mode'
import {
  rendererNativeBrowserShellTabsBridgeStore,
  type NativeBrowserShellTabsBridgeStore,
} from './native-browser-shell-tabs-bridge'
import {
  rendererNativePageZoomShortcutService,
  type RendererNativePageZoomShortcutService,
} from '@renderer/features/navigation/services/renderer-native-page-zoom-shortcut-service'
import {
  rendererNativeBrowserShortcutService,
  type RendererNativeBrowserShortcutService,
} from '@renderer/lib/shortcuts/renderer-native-browser-shortcut-service'
import {
  rendererNativeTabShortcutService,
  type RendererNativeTabShortcutService,
} from '@renderer/lib/shortcuts/renderer-native-tab-shortcut-service'
import {
  rendererNativeProductShortcutService,
  type RendererNativeProductShortcutService,
} from '@renderer/lib/shortcuts/renderer-native-product-shortcut-service'
import type { NativeBrowserShellTabsSource } from './native-browser-shell-tabs-source'

/**
 * Renderer-window lifecycle coordinator for native-shell source availability.
 *
 * It observes the non-React tab-source bridge directly and reconciles that
 * source with the renderer-window mode/failure store. React no longer
 * subscribes to source identity or owns controller start/stop transitions.
 */
export class NativeBrowserShellApplicationBootstrap {
  private readonly unsubscribers: Array<() => void> = []
  private disposed = false
  private reconciliation: { source: NativeBrowserShellTabsSource | null; splitControls: boolean } | null = null

  constructor(
    private readonly bridge: NativeBrowserShellTabsBridgeStore,
    private readonly mode: Pick<
      RendererNativeBrowserShellModeStore,
      'getSnapshot' | 'reportUnavailable' | 'subscribe'
    >,
    private readonly application: Pick<NativeBrowserShellApplicationController, 'stop' | 'update'>,
    private readonly pageZoomShortcuts: Pick<
      RendererNativePageZoomShortcutService,
      'stop' | 'update'
    >,
    private readonly browserShortcuts: Pick<
      RendererNativeBrowserShortcutService,
      'stop' | 'update'
    >,
    private readonly tabShortcuts: Pick<
      RendererNativeTabShortcutService,
      'stop' | 'update'
    >,
    private readonly productShortcuts: Pick<
      RendererNativeProductShortcutService,
      'stop' | 'update'
    >,
  ) {
    try {
      for (const store of [bridge, mode]) {
        if (this.disposed) break
        const unsubscribe = store.subscribe(this.reconcile)
        if (this.disposed) unsubscribe()
        else this.unsubscribers.push(unsubscribe)
      }
      this.reconcile()
    } catch (error) {
      try { this.dispose() } catch { /* Preserve the original startup error. */ }
      throw error
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.reconciliation = null
    this.runCallbacks([...this.unsubscribers.splice(0), ...this.stopCallbacks()])
  }

  private readonly reconcile = (): void => {
    if (this.disposed) return
    const source = this.bridge.getSnapshot()?.source
    const mode = this.mode.getSnapshot()
    if (this.disposed) return
    const target = {
      source: source && mode.mode === 'native' ? source : null,
      splitControls: Boolean(source && mode.mode === 'native' && mode.nativeSplitControlEnabled),
    }
    if (this.reconciliation?.source === target.source
      && this.reconciliation.splitControls === target.splitControls) return
    // Reserve before any controller can synchronously publish another source
    // or policy. The newest desired binding owns the remainder of the work.
    this.reconciliation = target
    const current = () => !this.disposed && this.reconciliation === target
    try {
      if (!target.source) { this.runCallbacks(this.stopCallbacks(), current); return }
      this.application.update({
        nativeSplitControlEnabled: target.splitControls,
        onUnavailable: this.mode.reportUnavailable,
        tabsSource: target.source,
      })
      for (const service of [this.browserShortcuts, this.tabShortcuts, this.productShortcuts, this.pageZoomShortcuts]) {
        if (!current()) return
        service.update(target.source)
      }
    } catch (error) {
      if (current()) this.reconciliation = null
      throw error
    }
  }

  private stopCallbacks(): Array<() => void> {
    return [() => this.browserShortcuts.stop(), () => this.tabShortcuts.stop(),
      () => this.productShortcuts.stop(), () => this.pageZoomShortcuts.stop(), () => this.application.stop()]
  }

  private runCallbacks(callbacks: Array<() => void>, current: () => boolean = () => true): void {
    let failure: { error: unknown } | undefined
    for (const callback of callbacks) {
      if (!current()) break
      try { callback() } catch (error) { failure ??= { error } }
    }
    if (failure) throw failure.error
  }
}

let windowNativeBrowserShellApplicationBootstrap:
  NativeBrowserShellApplicationBootstrap | null = null

export function getWindowNativeBrowserShellApplicationBootstrap():
NativeBrowserShellApplicationBootstrap {
  if (!windowNativeBrowserShellApplicationBootstrap) {
    windowNativeBrowserShellApplicationBootstrap = new NativeBrowserShellApplicationBootstrap(
      rendererNativeBrowserShellTabsBridgeStore,
      rendererNativeBrowserShellModeStore,
      getWindowNativeBrowserShellApplicationController(),
      rendererNativePageZoomShortcutService,
      rendererNativeBrowserShortcutService,
      rendererNativeTabShortcutService,
      rendererNativeProductShortcutService,
    )
  }
  return windowNativeBrowserShellApplicationBootstrap
}
