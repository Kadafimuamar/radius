import { isSyntheticInputActiveFor } from '@renderer/features/contentview/lib/synthetic-input-gate'
import type { WebContentsHandle } from '@renderer/features/tabs/runtime/tab-manager'
import { PAGE_WINDOW_DRAG_CHANNEL, type WindowDragBeginRequest } from '@shared/window/contracts'
import {
  WEBSITE_KEYBINDING_EVENT,
  type WebsiteKeybindingEventDetail,
} from './keybindings-state'
import {
  logShortcutDebug,
  shouldLogShortcutAcceleratorDebug,
} from './shortcut-debug'

type NativeWebContentsIpcEvent = Event & {
  channel?: unknown
  args?: unknown
  detail?: { channel?: unknown; args?: unknown }
}

export interface RendererNativeWebContentsKeybindingHost {
  dispatch: (detail: WebsiteKeybindingEventDetail) => void
  beginPageWindowDrag?: (request: WindowDragBeginRequest) => void
}

interface BoundTarget {
  handler: EventListener
  target: WebContentsHandle
}

function keybindingDetailFromEvent(event: Event): WebsiteKeybindingEventDetail | null {
  const ipcEvent = event as NativeWebContentsIpcEvent
  const channel = ipcEvent.channel ?? ipcEvent.detail?.channel
  if (channel !== 'browser-shell:keybinding-event') return null
  const rawPayload = ipcEvent.args ?? ipcEvent.detail?.args
  const payload = (Array.isArray(rawPayload) ? rawPayload[0] : rawPayload) as
    | Partial<WebsiteKeybindingEventDetail>
    | undefined
  if (typeof payload?.accelerator !== 'string' || payload.accelerator.length === 0) {
    return null
  }
  return {
    accelerator: payload.accelerator,
    defaultPrevented: payload.defaultPrevented === true,
  }
}

/**
 * Window-lifetime bridge for page input notifications (shortcuts and empty
 * page-top drags) emitted by BrowserWindow-owned native WebContents viewports.
 * It follows the authoritative visible target set without a React/DOM-layout
 * lifetime. Main/native still authorize a drag against the current single pane.
 */
export class RendererNativeWebContentsKeybindingService {
  private readonly targets = new Map<number, BoundTarget>()

  constructor(private readonly host: RendererNativeWebContentsKeybindingHost) {}

  updateTargets(targets: readonly (WebContentsHandle | null | undefined)[]): void {
    const next = new Map<number, WebContentsHandle>()
    for (const target of targets) {
      if (!target || target.isDestroyed || !Number.isSafeInteger(target.id) || target.id <= 0) {
        continue
      }
      if (!next.has(target.id)) next.set(target.id, target)
    }

    for (const [id, current] of this.targets) {
      if (next.get(id) === current.target) continue
      current.target.removeEventListener('ipc-message', current.handler)
      this.targets.delete(id)
    }

    for (const [id, target] of next) {
      if (this.targets.has(id)) continue
      const handler: EventListener = (event) => {
        const ipc = event as NativeWebContentsIpcEvent
        if ((ipc.channel ?? ipc.detail?.channel) === PAGE_WINDOW_DRAG_CHANNEL) {
          const raw = ipc.args ?? ipc.detail?.args
          const point = (Array.isArray(raw) ? raw[0] : raw) as Partial<WindowDragBeginRequest> | undefined
          if (typeof point?.screenX === 'number' && Number.isFinite(point.screenX)
            && typeof point.screenY === 'number' && Number.isFinite(point.screenY)) {
            this.host.beginPageWindowDrag?.({ screenX: point.screenX, screenY: point.screenY, pageWebContentsId: id })
          }
          return
        }
        const detail = keybindingDetailFromEvent(event)
        if (!detail) return
        // Same rule as the DOM host in content-viewport.tsx: a shortcut forwarded
        // while the harness is injecting CDP keys into this tab is the agent's.
        if (isSyntheticInputActiveFor(id)) {
          logShortcutDebug('native-viewport.keybinding-event.synthetic-suppressed', {
            webContentsId: id,
            accelerator: detail.accelerator,
            defaultPrevented: detail.defaultPrevented,
          })
          return
        }
        if (shouldLogShortcutAcceleratorDebug(detail.accelerator)) {
          logShortcutDebug('native-viewport.keybinding-event', {
            webContentsId: id,
            accelerator: detail.accelerator,
            defaultPrevented: detail.defaultPrevented,
          })
        }
        this.host.dispatch(detail)
      }
      target.addEventListener('ipc-message', handler)
      this.targets.set(id, { handler, target })
    }
  }

  release(): void {
    for (const { handler, target } of this.targets.values()) {
      target.removeEventListener('ipc-message', handler)
    }
    this.targets.clear()
  }
}

export const rendererNativeWebContentsKeybindingService =
  new RendererNativeWebContentsKeybindingService({
    beginPageWindowDrag: request => { void window.browserShell.beginWindowDrag(request) },
    dispatch: (detail) => {
      window.dispatchEvent(
        new CustomEvent<WebsiteKeybindingEventDetail>(WEBSITE_KEYBINDING_EVENT, {
          detail,
        }),
      )
    },
  })
