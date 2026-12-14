// Browser-shell main-process glue for the native permission popover.
//
// Wires `browser-shell:permissions:show` IPC from the renderer through to
// the macOS NSPopover bridge in `native-permission-popover-bridge.ts`.
// The native popover is anchored to the indicator-icon rect supplied by
// the renderer; the user's button click flows back as the IPC return
// value, which the renderer translates into a `cv.permissions` `respond()`
// call. See CONTENTVIEW-EMBEDDER-PROMPTS.md §2 for the upstream contract.

import { randomUUID } from 'crypto'
import { app, BrowserWindow, ipcMain } from 'electron'

import {
  PERMISSIONS_HIDE_PROMPT_CHANNEL,
  PERMISSIONS_SHOW_PROMPT_CHANNEL,
  type PermissionPopoverDecision,
  type PermissionPopoverRequest,
} from '@shared/permissions/contracts'
import { getNativePermissionPopoverBridge } from '@main/features/permissions/native-permission-popover-bridge'
import { getNativeBrowserShellBridge } from '@main/features/native-shell/native-browser-shell-bridge'
import { getNativeBrowserShellIdForWebContents } from '@main/features/native-shell/native-browser-shell'
import { activeProfileSpaceWindow, onProfileSpaceDeactivated, profileSpaceHost } from '@main/features/profiles/window-manager/profile-space-presentation'
import { browserPromptsSuppressed, onBrowserPromptsSuppressed } from '@main/features/browser-surfaces/browser-prompt-suppression'

interface ActivePermissionPopover {
  promptId: string
  dismiss: () => void
}

export function registerPermissionsHandlers(): void {
  const bridge = getNativePermissionPopoverBridge()
  const nativeShellBridge = getNativeBrowserShellBridge()
  const activePopovers = new Map<string, ActivePermissionPopover>()
  const activePromptBySender = new Map<number, string>()

  const dismissPrompt = (promptId: string): void => {
    activePopovers.get(promptId)?.dismiss()
  }

  const dismissSenderPrompt = (senderId: number): void => {
    const promptId = activePromptBySender.get(senderId)
    if (promptId) dismissPrompt(promptId)
  }

  const dismissAllPrompts = (): void => {
    for (const promptId of Array.from(activePopovers.keys())) {
      dismissPrompt(promptId)
    }
  }

  app.on('before-quit', dismissAllPrompts)
  app.on('will-quit', dismissAllPrompts)

  ipcMain.handle(PERMISSIONS_HIDE_PROMPT_CHANNEL, (event): boolean => {
    dismissSenderPrompt(event.sender.id)
    return true
  })

  ipcMain.handle(
    PERMISSIONS_SHOW_PROMPT_CHANNEL,
    async (
      event,
      request: PermissionPopoverRequest,
    ): Promise<PermissionPopoverDecision> => {
      // Resolve the source BrowserWindow from the IPC sender so we can
      // attach the popover to its content NSView. If the sender is gone
      // by the time we run, treat that as a dismissal — the renderer-side
      // listener will fall back to default-deny.
      const sourceWindow = BrowserWindow.fromWebContents(event.sender)
      if (!sourceWindow || sourceWindow.isDestroyed() || activeProfileSpaceWindow(sourceWindow) !== sourceWindow) {
        return 'dismiss'
      }
      const presentationWindow = profileSpaceHost(sourceWindow)
      if (presentationWindow.isDestroyed()) return 'dismiss'
      if (browserPromptsSuppressed(presentationWindow)) {
        return 'dismiss'
      }

      const nativeShellId = getNativeBrowserShellIdForWebContents(event.sender)
      const useSwiftPresenter = Boolean(
        process.env.RADIUS_SWIFT_PERMISSION_POPOVER !== '0' &&
        nativeShellId &&
        nativeShellBridge.isPermissionPopoverAvailable(),
      )

      // Native popovers only ship on macOS today. On other platforms both
      // bridges report unavailable and the renderer-side handler denies.
      if (!useSwiftPresenter && !bridge.isAvailable()) {
        return 'dismiss'
      }

      const sourceWindowHandle = presentationWindow.getNativeWindowHandle()
      const promptId = randomUUID()
      const sender = event.sender
      const senderId = sender.id

      try {
        // A renderer can tear down while AppKit is still dismissing the
        // transient popover. Own that lifecycle in main so the native bridge
        // never has to resolve an IPC request after the sender is gone.
        dismissSenderPrompt(senderId)

        return await new Promise<PermissionPopoverDecision>((resolve) => {
          let settled = false
          let dismiss: () => void = () => {}
          let stopTracking = () => {}
          let stopTrackingSuppression = () => {}

          const cleanup = (): void => {
            stopTracking()
            stopTrackingSuppression()
            sender.removeListener('destroyed', dismiss)
            sourceWindow.removeListener('close', dismiss)
            if (presentationWindow !== sourceWindow) presentationWindow.removeListener('closed', dismiss)
            activePopovers.delete(promptId)
            if (activePromptBySender.get(senderId) === promptId) {
              activePromptBySender.delete(senderId)
            }
          }

          const settle = (decision: PermissionPopoverDecision): void => {
            if (settled) return
            settled = true
            cleanup()
            resolve(decision)
          }

          dismiss = (): void => {
            if (settled) return
            try {
              if (useSwiftPresenter && nativeShellId) {
                nativeShellBridge.hidePermissionPopover(nativeShellId, promptId)
              } else {
                bridge.hidePermissionPopover(promptId)
              }
            } catch (error) {
              console.error('[browser-shell] permission popover dismiss failed', error)
            }
            settle('dismiss')
          }

          activePopovers.set(promptId, { promptId, dismiss })
          activePromptBySender.set(senderId, promptId)

          sender.once('destroyed', dismiss)
          sourceWindow.once('close', dismiss)
          if (presentationWindow !== sourceWindow) presentationWindow.once('closed', dismiss)
          stopTracking = onProfileSpaceDeactivated(sourceWindow, dismiss)
          stopTrackingSuppression = onBrowserPromptsSuppressed(presentationWindow, dismiss)

          const normalizedRequest: PermissionPopoverRequest = {
            sourceTabId:
              Number.isInteger(request?.sourceTabId) && Number(request.sourceTabId) > 0
                ? Number(request.sourceTabId)
                : undefined,
            sourceCellId: request?.sourceCellId === null
              ? null
              : typeof request?.sourceCellId === 'string'
                ? request.sourceCellId.slice(0, 256)
                : undefined,
            sourcePromptId: typeof request?.sourcePromptId === 'string'
              ? request.sourcePromptId.slice(0, 512)
              : undefined,
            host: String(request?.host ?? ''),
            kind: request?.kind,
            anchorRect: {
              x: Number(request?.anchorRect?.x) || 0,
              y: Number(request?.anchorRect?.y) || 0,
              width: Math.max(0, Number(request?.anchorRect?.width) || 0),
              height: Math.max(0, Number(request?.anchorRect?.height) || 0),
            },
            browserSurface: request?.browserSurface,
          }
          let presentation: Promise<PermissionPopoverDecision> | null
          try {
            presentation = useSwiftPresenter && nativeShellId
              ? nativeShellBridge.showPermissionPopover(
                nativeShellId,
                promptId,
                normalizedRequest,
              )
              : bridge.showPermissionPopover(
                promptId,
                sourceWindowHandle,
                normalizedRequest,
              )
          } catch (error) {
            dismiss()
            console.error('[browser-shell] permission presenter failed', error)
            return
          }
          if (!presentation) {
            settle('dismiss')
            return
          }
          void presentation.then(settle, (error) => {
            console.error('[browser-shell] permission popover bridge error', error)
            settle('dismiss')
          })
        })
      } catch (error) {
        console.error('[browser-shell] permission popover bridge error', error)
        return 'dismiss'
      }
    },
  )
}
