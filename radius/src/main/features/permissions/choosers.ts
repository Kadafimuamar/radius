import { BrowserWindow, dialog, ipcMain } from 'electron'

import {
  CHOOSERS_HIDE_DIALOG_CHANNEL,
  CHOOSERS_SHOW_DIALOG_CHANNEL,
  CHOOSERS_UPDATE_DIALOG_CHANNEL,
  type BrowserShellChooserCertificate,
  type BrowserShellChooserDialogRequest,
  type BrowserShellChooserDialogResponse,
} from '@shared/choosers/contracts'
import { getNativeChooserDialogBridge } from '@main/features/permissions/native-chooser-dialog-bridge'
import { getNativeBrowserShellBridge } from '@main/features/native-shell/native-browser-shell-bridge'
import { getNativeBrowserShellIdForWebContents } from '@main/features/native-shell/native-browser-shell'
import { activeProfileSpaceWindow, onProfileSpaceDeactivated, profileSpaceHost } from '@main/features/profiles/window-manager/profile-space-presentation'
import { browserPromptsSuppressed, onBrowserPromptsSuppressed } from '@main/features/browser-surfaces/browser-prompt-suppression'

interface ActiveChooserDialog {
  dismiss: () => boolean
  promptId: string
  update: (request: BrowserShellChooserDialogRequest) => boolean
}

function displayOrigin(origin: string | undefined): string {
  if (!origin) return 'this site'
  try {
    return new URL(origin).host || origin
  } catch {
    return origin
  }
}

// Only the TLS client certificate chooser is rendered by Radius. USB / HID /
// Serial / Bluetooth device requests inside a ContentView open Chromium's
// native device chooser dialog in the Electron fork.
function chooserTitle(kind: string): string {
  switch (kind) {
    case 'client-certificate':
      return 'Choose certificate'
    default:
      return 'Choose item'
  }
}

function certificateLabel(certificate: BrowserShellChooserCertificate): string {
  return certificate.subject || certificate.issuer || `Certificate ${certificate.certIndex + 1}`
}

export async function showChooserFallbackDialog(
  sourceWindow: BrowserWindow,
  request: BrowserShellChooserDialogRequest,
  signal?: AbortSignal,
): Promise<BrowserShellChooserDialogResponse> {
  if (signal?.aborted || sourceWindow.isDestroyed() || activeProfileSpaceWindow(sourceWindow) !== sourceWindow) return { action: 'cancel' }
  const presentationWindow = profileSpaceHost(sourceWindow)
  if (presentationWindow.isDestroyed() || browserPromptsSuppressed(presentationWindow)) return { action: 'cancel' }
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const sender = sourceWindow.webContents
  signal?.addEventListener('abort', cancel, { once: true })
  sender.once('destroyed', cancel)
  sourceWindow.once('close', cancel)
  if (presentationWindow !== sourceWindow) presentationWindow.once('closed', cancel)
  const stopTracking = onProfileSpaceDeactivated(sourceWindow, cancel)
  const stopTrackingSuppression = onBrowserPromptsSuppressed(presentationWindow, cancel)
  try {
    const items: BrowserShellChooserCertificate[] = request.certificates ?? []
    const itemLabels = items.map(certificateLabel)
    const buttons = [...itemLabels, 'Cancel']
    const cancelId = Math.max(0, buttons.length - 1)

    const result = await dialog.showMessageBox(presentationWindow, {
      signal: controller.signal,
      type: 'question',
      title: chooserTitle(request.kind),
      message: chooserTitle(request.kind),
      detail: `${displayOrigin(request.origin)} requested access.`,
      buttons: buttons.length ? buttons : ['Cancel'],
      cancelId,
      defaultId: itemLabels.length ? 0 : cancelId,
      noLink: true,
    })
    if (controller.signal.aborted || sourceWindow.isDestroyed() || presentationWindow.isDestroyed()
      || activeProfileSpaceWindow(sourceWindow) !== sourceWindow) return { action: 'cancel' }

    if (result.response < 0 || result.response >= itemLabels.length) {
      return { action: 'cancel' }
    }

    const certificate = items[result.response]
    return typeof certificate?.certIndex === 'number'
      ? { action: 'select-certificate', certIndex: certificate.certIndex }
      : { action: 'cancel' }
  } catch (error) {
    if (!controller.signal.aborted) console.error('[browser-shell] chooser fallback failed', error)
    return { action: 'cancel' }
  } finally {
    stopTracking()
    stopTrackingSuppression()
    signal?.removeEventListener('abort', cancel)
    sender.removeListener('destroyed', cancel)
    sourceWindow.removeListener('close', cancel)
    if (presentationWindow !== sourceWindow) presentationWindow.removeListener('closed', cancel)
  }
}

export function registerChooserHandlers(): void {
  const legacyBridge = getNativeChooserDialogBridge()
  const nativeShellBridge = getNativeBrowserShellBridge()
  const allowLegacyPresenter = process.env.RADIUS_NATIVE_CHOOSER_FALLBACK !== '0'
  const activeDialogs = new Map<string, ActiveChooserDialog>()
  const activeDialogKeyBySender = new Map<number, string>()

  const dialogKey = (senderId: number, promptId: string): string => `${senderId}:${promptId}`

  const dismissSenderDialog = (senderId: number): void => {
    const key = activeDialogKeyBySender.get(senderId)
    if (key) activeDialogs.get(key)?.dismiss()
  }

  ipcMain.handle(
    CHOOSERS_SHOW_DIALOG_CHANNEL,
    async (
      event,
      request: BrowserShellChooserDialogRequest,
    ): Promise<BrowserShellChooserDialogResponse> => {
      const sourceWindow = BrowserWindow.fromWebContents(event.sender)
      if (!sourceWindow || sourceWindow.isDestroyed() || activeProfileSpaceWindow(sourceWindow) !== sourceWindow) {
        return { action: 'cancel' }
      }
      const presentationWindow = profileSpaceHost(sourceWindow)
      if (presentationWindow.isDestroyed() || browserPromptsSuppressed(presentationWindow)) return { action: 'cancel' }

      const promptId = request.promptId || `chooser-${Date.now()}-${Math.random().toString(36).slice(2)}`
      const normalizedRequest: BrowserShellChooserDialogRequest = {
        ...request,
        promptId,
      }
      const sender = event.sender
      const senderId = sender.id
      const nativeShellId = getNativeBrowserShellIdForWebContents(sender)
      const useSwiftPresenter = Boolean(
        process.env.RADIUS_SWIFT_CHOOSER_DIALOG !== '0'
        && nativeShellId
        && nativeShellBridge.isChooserDialogAvailable(),
      )

      dismissSenderDialog(senderId)

      let presenter: {
        responsePromise: Promise<BrowserShellChooserDialogResponse>
        updatePresenter: (request: BrowserShellChooserDialogRequest) => boolean
        hidePresenter: () => boolean
      } | null = null

      if (useSwiftPresenter && nativeShellId) {
        const responsePromise = nativeShellBridge.showChooserDialog(
          nativeShellId,
          promptId,
          normalizedRequest,
        )
        if (responsePromise) {
          presenter = {
            responsePromise,
            updatePresenter: (nextRequest) => nativeShellBridge.updateChooserDialog(
              nativeShellId,
              promptId,
              nextRequest,
            ),
            hidePresenter: () => nativeShellBridge.hideChooserDialog(
              nativeShellId,
              promptId,
            ),
          }
        }
      }

      if (!presenter && allowLegacyPresenter && legacyBridge.isAvailable()) {
        const legacyPromptId = `${senderId}:${promptId}`
        const responsePromise = legacyBridge.showChooserDialog(
          legacyPromptId,
          presentationWindow.getNativeWindowHandle(),
          normalizedRequest,
        )
        if (responsePromise !== 'show-failed') {
          presenter = {
            responsePromise,
            updatePresenter: (nextRequest) => legacyBridge.updateChooserDialog(
              legacyPromptId,
              nextRequest,
            ),
            hidePresenter: () => legacyBridge.hideChooserDialog(legacyPromptId),
          }
        }
      }

      if (!presenter) {
        if (!allowLegacyPresenter) return { action: 'cancel' }
        return showChooserFallbackDialog(sourceWindow, normalizedRequest)
      }

      return await new Promise<BrowserShellChooserDialogResponse>((resolve) => {
        const key = dialogKey(senderId, promptId)
        let settled = false
        let activeDialog: ActiveChooserDialog
        let stopTracking = () => {}
        let stopTrackingSuppression = () => {}

        const cleanup = (): void => {
          stopTracking()
          stopTrackingSuppression()
          sender.removeListener('destroyed', dismiss)
          sourceWindow.removeListener('close', dismiss)
          if (presentationWindow !== sourceWindow) presentationWindow.removeListener('closed', dismiss)
          if (activeDialogs.get(key) === activeDialog) {
            activeDialogs.delete(key)
            if (activeDialogKeyBySender.get(senderId) === key) {
              activeDialogKeyBySender.delete(senderId)
            }
          }
        }
        const settle = (response: BrowserShellChooserDialogResponse): void => {
          if (settled) return
          settled = true
          cleanup()
          resolve(response)
        }
        const dismiss = (): boolean => {
          if (settled) return false
          let hidden = false
          try {
            hidden = presenter?.hidePresenter() ?? false
          } catch (error) {
            console.error('[browser-shell] chooser dismiss failed', error)
          }
          settle({ action: 'cancel' })
          return hidden
        }

        activeDialog = {
          dismiss,
          promptId,
          update: (nextRequest) => presenter?.updatePresenter({
            ...nextRequest,
            promptId,
          }) ?? false,
        }
        activeDialogs.set(key, activeDialog)
        activeDialogKeyBySender.set(senderId, key)
        sender.once('destroyed', dismiss)
        sourceWindow.once('close', dismiss)
        if (presentationWindow !== sourceWindow) presentationWindow.once('closed', dismiss)
        stopTracking = onProfileSpaceDeactivated(sourceWindow, dismiss)
        stopTrackingSuppression = onBrowserPromptsSuppressed(presentationWindow, dismiss)
        void presenter.responsePromise.then(settle, (error) => {
          console.error('[browser-shell] chooser presenter failed', error)
          settle({ action: 'cancel' })
        })
      })
    },
  )

  ipcMain.handle(
    CHOOSERS_UPDATE_DIALOG_CHANNEL,
    (event, promptId: string, request: BrowserShellChooserDialogRequest): boolean => {
      if (!promptId) return false
      return activeDialogs.get(dialogKey(event.sender.id, promptId))?.update({
        ...request,
        promptId,
      }) ?? false
    },
  )

  ipcMain.handle(
    CHOOSERS_HIDE_DIALOG_CHANNEL,
    (event, promptId: string): boolean => {
      if (!promptId) return false
      return activeDialogs.get(dialogKey(event.sender.id, promptId))?.dismiss() ?? false
    },
  )
}
