import type { PwaWindowContext } from '@shared/pwa/contracts'
import { getWindowNativeBrowserShellApplicationBootstrap } from './native-browser-shell-application-bootstrap'
import {
  rendererNativeBrowserShellModeStore,
  type RendererNativeBrowserShellModeConfiguration,
  type RendererNativeBrowserShellModeStore,
} from './native-browser-shell-mode'
import {
  rendererWindowContextStore,
  type RendererWindowContextStore,
} from './renderer-window-context-store'
import {
  rendererWindowFullscreenStore,
  type RendererWindowFullscreenStore,
} from './renderer-window-fullscreen-store'
import { rendererSidebarPresentationStore } from './renderer-sidebar-presentation-store'
import {
  RendererWindowTrafficLightController,
} from './renderer-window-traffic-light-controller'
import {
  rendererTabLayoutPreferenceStore,
} from '@renderer/features/tabs/state/renderer-tab-layout-preference-store'
import { getWindowRendererOmniboxWindowController } from '@renderer/features/navigation/services/renderer-omnibox-window-controller'
import { getWindowRendererContentFullscreenController } from '@renderer/features/contentview/runtime/renderer-content-fullscreen-controller'
import { ensureWindowRendererBrowserShortcutTransport } from '@renderer/lib/shortcuts/renderer-browser-shortcut-transport'
import { ensureWindowRendererApplicationShortcutService } from '@renderer/lib/shortcuts/renderer-application-shortcut-service'

export type NativeBrowserShellRendererBootstrapConfiguration = Pick<
  RendererNativeBrowserShellModeConfiguration,
  | 'allowLegacyReactFallback'
  | 'nativeShellPreference'
  | 'nativeSplitControlPreference'
>

export interface NativeBrowserShellRendererBootstrapHost {
  getWindowFullscreenState: () => Promise<boolean>
  getWindowContext: () => Promise<PwaWindowContext>
  onWindowFullscreenChanged: (listener: (fullscreen: boolean) => void) => () => void
  platform: string
}

/**
 * Renderer-entry lifecycle owner for native-shell startup.
 *
 * This resolves the browser/PWA/popup window kind, configures native-shell
 * policy, and starts the framework-independent application controller before
 * the React root mounts. React consumes the resolved stores but does not own
 * native-shell startup or teardown.
 */
export class NativeBrowserShellRendererBootstrap {
  private initializePromise: Promise<PwaWindowContext> | null = null
  private observedFullscreenChange = false
  private unsubscribeFullscreen: (() => void) | null = null
  private disposed = false
  private cancelInitialization: (() => void) | null = null

  constructor(
    private readonly host: NativeBrowserShellRendererBootstrapHost,
    private readonly mode: Pick<RendererNativeBrowserShellModeStore, 'configure'>,
    private readonly windowContext: Pick<RendererWindowContextStore, 'resolve'>,
    private readonly windowFullscreen: Pick<RendererWindowFullscreenStore, 'setFullscreen'>,
    private readonly ensureApplicationBootstrap: () => void,
    private readonly initializeTabLayoutPreference: () => void = () => {},
    private readonly ensureTrafficLightController: () => void = () => {},
    private readonly ensureShortcutTransport: () => void = () => {},
    private readonly ensureApplicationShortcuts: () => void = () => {},
  ) {}

  initialize(
    configuration: NativeBrowserShellRendererBootstrapConfiguration = {},
  ): Promise<PwaWindowContext> {
    if (this.disposed) return Promise.reject(new Error('Native renderer bootstrap is disposed.'))
    if (this.initializePromise) return this.initializePromise
    const cancellation = new Promise<never>((_resolve, reject) => {
      this.cancelInitialization = () => reject(new Error('Native renderer bootstrap is disposed.'))
    })
    // Reserve the shared attempt before callbacks can synchronously reenter.
    // Disposal settles the caller even when an obsolete context IPC stalls.
    const work = Promise.resolve().then(() => {
      for (const start of [this.ensureShortcutTransport, this.ensureApplicationShortcuts,
        this.ensureApplicationBootstrap, this.initializeTabLayoutPreference]) {
        this.requireLive()
        start.call(this)
      }
      this.requireLive()
      this.startFullscreenObservation()
      this.requireLive()
      return this.resolveWindowContext()
    }).then((context) => {
      this.requireLive()
      this.mode.configure({
        ...configuration,
        isStandaloneWindow: context.mode !== 'browser',
        pagePopupWindow: context.mode === 'page-popup',
        platform: this.host.platform,
      })
      this.requireLive()
      this.windowContext.resolve(context)
      this.requireLive()
      this.ensureTrafficLightController()
      this.requireLive()
      return context
    })
    this.initializePromise = Promise.race([work, cancellation])
    void this.initializePromise.catch(() => {
      // Preserve the original initialization error if a disposer also fails.
      try { this.dispose() } catch { /* The caller owns startup failure reporting. */ }
    })
    return this.initializePromise
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const cancel = this.cancelInitialization
    this.cancelInitialization = null
    cancel?.()
    const unsubscribe = this.unsubscribeFullscreen
    this.unsubscribeFullscreen = null
    unsubscribe?.()
  }

  private requireLive(): void {
    if (this.disposed) throw new Error('Native renderer bootstrap is disposed.')
  }

  private startFullscreenObservation(): void {
    if (this.disposed || this.unsubscribeFullscreen) return
    const unsubscribe = this.host.onWindowFullscreenChanged((fullscreen) => {
      if (this.disposed) return
      this.observedFullscreenChange = true
      this.windowFullscreen.setFullscreen(fullscreen)
    })
    if (this.disposed) { unsubscribe(); return }
    this.unsubscribeFullscreen = unsubscribe
    void this.host.getWindowFullscreenState()
      .then((fullscreen) => {
        if (!this.disposed && !this.observedFullscreenChange) this.windowFullscreen.setFullscreen(fullscreen)
      })
      .catch(() => {})
  }

  private async resolveWindowContext(): Promise<PwaWindowContext> {
    try {
      return await this.host.getWindowContext()
    } catch {
      return { mode: 'browser' }
    }
  }
}

let windowNativeBrowserShellRendererBootstrap:
  NativeBrowserShellRendererBootstrap | null = null
let windowTrafficLightController: RendererWindowTrafficLightController | null = null

function ensureWindowTrafficLightController(): void {
  windowTrafficLightController ??= new RendererWindowTrafficLightController(
    {
      setVisible: (visible) => window.browserShell.setTrafficLightsVisible(visible),
      reportError: (error) => {
        console.warn('[browser-shell] failed to update traffic-light visibility', error)
      },
    },
    rendererWindowContextStore,
    rendererNativeBrowserShellModeStore,
    rendererSidebarPresentationStore,
    rendererTabLayoutPreferenceStore,
  )
}

export function getWindowNativeBrowserShellRendererBootstrap():
NativeBrowserShellRendererBootstrap {
  if (!windowNativeBrowserShellRendererBootstrap) {
    windowNativeBrowserShellRendererBootstrap = new NativeBrowserShellRendererBootstrap(
      {
        getWindowFullscreenState: () => window.browserShell.getWindowFullscreenState(),
        getWindowContext: () => window.browserShell.getPwaWindowContext(),
        onWindowFullscreenChanged: (listener) => (
          window.browserShell.onWindowFullscreenChanged(listener)
        ),
        platform: window.browserShell.platform.os,
      },
      rendererNativeBrowserShellModeStore,
      rendererWindowContextStore,
      rendererWindowFullscreenStore,
      () => {
        getWindowRendererContentFullscreenController()
        getWindowRendererOmniboxWindowController()
        getWindowNativeBrowserShellApplicationBootstrap()
      },
      () => {
        rendererTabLayoutPreferenceStore.initialize({
          getSettingsPreferences: () => window.browserShell.getSettingsPreferences(),
          onSettingsPreferencesUpdated: (listener) => (
            window.browserShell.onSettingsPreferencesUpdated(listener)
          ),
        })
      },
      ensureWindowTrafficLightController,
      ensureWindowRendererBrowserShortcutTransport,
      ensureWindowRendererApplicationShortcutService,
    )
  }
  return windowNativeBrowserShellRendererBootstrap
}

export function initializeWindowNativeBrowserShellRenderer(
  configuration: NativeBrowserShellRendererBootstrapConfiguration = {},
): Promise<PwaWindowContext> {
  return getWindowNativeBrowserShellRendererBootstrap().initialize(configuration)
}
