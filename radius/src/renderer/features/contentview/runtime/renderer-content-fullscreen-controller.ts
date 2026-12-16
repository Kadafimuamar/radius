import {
  CONTENTVIEW_HTML_FULLSCREEN_CHANGE_EVENT,
  parseContentViewHtmlFullscreenChangeDetail,
  type ContentViewHtmlFullscreenChangeDetail,
} from '@renderer/features/contentview/lib/html-fullscreen-events'
import {
  rendererContentFullscreenStore,
  type RendererContentFullscreenStore,
} from '@renderer/features/native-shell/renderer-content-fullscreen-store'
import {
  rendererNativeBrowserShellTabsBridgeStore,
  type NativeBrowserShellTabsBridgeStore,
} from '@renderer/features/native-shell/native-browser-shell-tabs-bridge'
import type { NativeBrowserShellTabsSource } from '@renderer/features/native-shell/native-browser-shell-tabs-source'

export interface RendererContentFullscreenHost {
  applyCompatibilityPresentation: (webContentsId: number | null) => void
  onChange: (
    listener: (detail: ContentViewHtmlFullscreenChangeDetail) => void,
  ) => () => void
}

type RendererContentFullscreenSemanticStore = Pick<
  RendererContentFullscreenStore,
  'release' | 'update'
>

function visibleWebContentsIds(source: NativeBrowserShellTabsSource | null): ReadonlySet<number> | null {
  if (!source) return null
  const snapshot = source.getSnapshot()
  const activeSlot = snapshot.tabSlots.find((slot) => slot.active)
    ?? snapshot.tabSlots.find((slot) => (
      snapshot.activeTabId !== null
      && slot.leaves.some((leaf) => leaf.tabId === snapshot.activeTabId)
    ))
    ?? snapshot.tabSlots[0]
    ?? null
  if (!activeSlot) return new Set()

  const ids = new Set<number>()
  for (const leaf of activeSlot.leaves) {
    const webContents = snapshot.getWebContentsById(leaf.tabId)
    if (webContents && !webContents.isDestroyed) ids.add(webContents.id)
  }
  return ids
}

/**
 * Renderer-window owner of Chromium HTML-fullscreen presentation.
 *
 * WebContents events are authoritative. The controller retains the exact
 * fullscreen WebContents identity, rejects stale leave events, reconciles the
 * identity against the authoritative visible split, and publishes both the
 * AppKit semantic flag and the temporary DOM compatibility presentation.
 */
export class RendererContentFullscreenController {
  private readonly semanticOwner = {}
  private readonly listeners = new Set<() => void>()
  private source: NativeBrowserShellTabsSource | null = null
  private unsubscribeSource: (() => void) | null = null
  private readonly unsubscribeBridge: () => void
  private readonly unsubscribeHost: () => void
  private webContentsId: number | null = null
  private disposed = false

  constructor(
    private readonly bridge: Pick<NativeBrowserShellTabsBridgeStore, 'getSnapshot' | 'subscribe'>,
    private readonly semanticStore: RendererContentFullscreenSemanticStore,
    private readonly host: RendererContentFullscreenHost,
  ) {
    this.unsubscribeBridge = bridge.subscribe(this.reconcileSource)
    this.unsubscribeHost = host.onChange(this.handleChange)
    this.reconcileSource()
  }

  readonly getSnapshot = (): number | null => this.webContentsId

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeBridge()
    this.unsubscribeSource?.()
    this.unsubscribeSource = null
    this.source = null
    this.unsubscribeHost()
    this.setWebContentsId(null)
    this.semanticStore.release(this.semanticOwner)
    this.listeners.clear()
  }

  private readonly handleChange = (detail: ContentViewHtmlFullscreenChangeDetail): void => {
    if (this.disposed) return
    if (detail.fullscreen) {
      const visibleIds = visibleWebContentsIds(this.source)
      if (visibleIds && !visibleIds.has(detail.webContentsId)) {
        return
      }
      this.setWebContentsId(detail.webContentsId)
      return
    }

    if (this.webContentsId !== detail.webContentsId) return
    this.setWebContentsId(null)
  }

  private readonly reconcileSource = (): void => {
    if (this.disposed) return
    const nextSource = this.bridge.getSnapshot()?.source ?? null
    if (nextSource !== this.source) {
      this.unsubscribeSource?.()
      this.source = nextSource
      this.unsubscribeSource = nextSource?.subscribe(this.reconcileVisibility) ?? null
    }
    this.reconcileVisibility()
  }

  private readonly reconcileVisibility = (): void => {
    if (this.webContentsId === null) return
    const visibleIds = visibleWebContentsIds(this.source)
    if (!visibleIds || visibleIds.has(this.webContentsId)) return
    this.setWebContentsId(null)
  }

  private setWebContentsId(webContentsId: number | null): boolean {
    if (this.webContentsId === webContentsId) return false
    this.webContentsId = webContentsId
    this.host.applyCompatibilityPresentation(webContentsId)
    this.semanticStore.update(this.semanticOwner, webContentsId !== null)
    for (const listener of this.listeners) listener()
    return true
  }
}

function createWindowRendererContentFullscreenHost(): RendererContentFullscreenHost {
  return {
    applyCompatibilityPresentation: (webContentsId) => {
      const root = document.documentElement
      if (webContentsId === null) {
        delete root.dataset.contentviewHtmlFullscreen
        delete root.dataset.contentviewHtmlFullscreenWebcontentsId
      } else {
        root.dataset.contentviewHtmlFullscreen = 'true'
        root.dataset.contentviewHtmlFullscreenWebcontentsId = String(webContentsId)
      }
    },
    onChange: (listener) => {
      const handleChange = (event: Event) => {
        const detail = parseContentViewHtmlFullscreenChangeDetail(
          event instanceof CustomEvent ? event.detail : null,
        )
        if (detail) listener(detail)
      }
      window.addEventListener(CONTENTVIEW_HTML_FULLSCREEN_CHANGE_EVENT, handleChange)
      return () => {
        window.removeEventListener(CONTENTVIEW_HTML_FULLSCREEN_CHANGE_EVENT, handleChange)
      }
    },
  }
}

let windowRendererContentFullscreenController: RendererContentFullscreenController | null = null

export function getWindowRendererContentFullscreenController():
RendererContentFullscreenController {
  if (!windowRendererContentFullscreenController) {
    windowRendererContentFullscreenController = new RendererContentFullscreenController(
      rendererNativeBrowserShellTabsBridgeStore,
      rendererContentFullscreenStore,
      createWindowRendererContentFullscreenHost(),
    )
  }
  return windowRendererContentFullscreenController
}
