import { traceClose } from '../../windows/close-diagnostic-events'
import {
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  type WebContents,
} from 'electron'
import { appQuitPresentation } from '@main/windows/app-quit-presentation'
import { javaScriptDialogFailureResponse } from '@shared/dialogs/failure-response'
import { forgetWindowUnloadPrompts, noteWindowUnloadPrompt } from '@main/windows/window-close-stall'
import { trackOpenUnloadPrompt, unloadPromptsWaived } from '@main/windows/unload-prompt-waiver'
import { presentProfileSpaceClosePrompt, profileSpaceHost } from '../profiles/window-manager/profile-space-presentation'

import {
  getNativeWorktreeDeleteDialogBridge,
  type WorktreeCreateDialogPayload,
  type WorktreeDeleteDialogPayload,
} from '@main/features/worktrees/native-worktree-delete-dialog-bridge'
import {
  JAVASCRIPT_DIALOG_FOCUS_OWNER_CHANNEL,
  JAVASCRIPT_DIALOG_SHOW_CHANNEL,
  JAVASCRIPT_DIALOG_UPDATE_BOUNDS_CHANNEL,
  type BrowserShellJavaScriptDialogBoundsUpdate,
  type BrowserShellJavaScriptDialogRequest,
  type BrowserShellJavaScriptDialogResponse,
} from '@shared/dialogs/contracts'
import { FILE_VIEWER_DISCARD_CONFIRMATION_MESSAGE } from '@shared/files/contracts'
import {
  getNativeBrowserShellDialogPresentation,
  subscribeNativeBrowserShellPresentation,
} from '@main/features/native-shell/native-browser-shell'
import { trackNativeJavaScriptDialogPresentation } from './native-javascript-dialog-presentation'
import { javaScriptDialogs } from './javascript-dialog-registry.ts'
import { randomUUID } from 'node:crypto'

function traceUnloadPrompt(stage: string, parent: BrowserWindow,
  request: BrowserShellJavaScriptDialogRequest, extra: Record<string, string | number | boolean> = {}): void {
  if (request.kind !== 'beforeunload') return
  try {
    const host = profileSpaceHost(parent)
    traceClose('prompt', { stage, windowId: parent.id,
      ...(typeof request.ownerTabId === 'number' && Number.isSafeInteger(request.ownerTabId) ? { tabId: request.ownerTabId } : {}),
      presentationHostId: host.id, hostVisible: !host.isDestroyed() && host.isVisible(),
      windowVisible: !parent.isDestroyed() && parent.isVisible(), ...extra })
  } catch { /* A destroyed owner cannot prevent prompt completion. */ }
}

async function untilDialogClosed<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return pending
  if (signal.aborted) return null
  let cancel = () => {}
  const closed = new Promise<null>((resolve) => { cancel = () => resolve(null) })
  signal.addEventListener('abort', cancel, { once: true })
  try { return await Promise.race([pending, closed]) } finally { signal.removeEventListener('abort', cancel) }
}

const activeJavaScriptDialogOwners = new Map<string, number>()
const windowsAskedBeforeUnload = new WeakSet<BrowserWindow>()

/** However the window ends up closing, what was asked of it goes with it. */
function noteUnloadPrompt(window: BrowserWindow, placement: 'window' | 'tab'): () => void {
  if (!windowsAskedBeforeUnload.has(window)) {
    windowsAskedBeforeUnload.add(window)
    const windowId = window.id
    window.once('closed', () => forgetWindowUnloadPrompts(windowId))
  }
  return noteWindowUnloadPrompt(window.id, placement)
}
const nativePresentationDialogIds = new Set<string>()

function isFileDiscardConfirmation(request: BrowserShellJavaScriptDialogRequest): boolean {
  if (request.kind !== 'confirm' || request.message !== FILE_VIEWER_DISCARD_CONFIRMATION_MESSAGE) return false
  try {
    const origin = new URL(request.origin)
    return origin.protocol === 'radius:' && origin.host === 'files'
  } catch {
    return false
  }
}

function scopedJavaScriptDialogId(
  ownerWebContentsId: number,
  dialogId: string,
): string {
  return `${ownerWebContentsId}:${dialogId}`
}

function displayOrigin(origin: string): string | null {
  try {
    const parsed = new URL(origin)
    if (parsed.protocol === 'data:') return null
    if (parsed.protocol === 'about:') return null
    if (parsed.protocol === 'file:') return 'local file'
    return parsed.host || origin
  } catch {
    return origin || 'this page'
  }
}

function dialogTitle(request: BrowserShellJavaScriptDialogRequest): string {
  if (isFileDiscardConfirmation(request)) return 'Discard changes?'
  switch (request.kind) {
    case 'alert':
      return 'Alert'
    case 'confirm':
      return 'Confirm'
    case 'prompt':
      return 'Prompt'
    case 'beforeunload':
      return request.isReload ? 'Reload site?' : 'Leave site?'
  }
}

function dialogMessage(request: BrowserShellJavaScriptDialogRequest): string {
  if (request.message) return request.message
  if (request.kind === 'beforeunload') return 'Changes you made may not be saved.'
  return ''
}

function dialogDetail(request: BrowserShellJavaScriptDialogRequest): string {
  if (isFileDiscardConfirmation(request)) return 'Your unsaved changes to this file will be lost.'
  const origin = displayOrigin(request.origin)
  const message = dialogMessage(request)
  if (origin && message) return `${origin}\n\n${message}`
  return message || origin || ''
}

function primaryLabel(request: BrowserShellJavaScriptDialogRequest): string {
  if (isFileDiscardConfirmation(request)) return 'Discard changes'
  if (request.kind === 'beforeunload') return request.isReload ? 'Reload' : 'Leave'
  return 'OK'
}

function cancelLabel(request: BrowserShellJavaScriptDialogRequest): string {
  if (isFileDiscardConfirmation(request)) return 'Keep editing'
  return request.kind === 'beforeunload' ? 'Stay' : 'Cancel'
}

function fallbackResponseForDialogFailure(
  request: BrowserShellJavaScriptDialogRequest,
): BrowserShellJavaScriptDialogResponse {
  return javaScriptDialogFailureResponse(request.kind)
}

function canUseMessageBoxFallback(
  request: BrowserShellJavaScriptDialogRequest,
): boolean {
  return request.kind === 'alert' || request.kind === 'confirm'
}

function nativeJavaScriptDialogPayload(
  request: BrowserShellJavaScriptDialogRequest,
): WorktreeDeleteDialogPayload {
  return {
    title: dialogTitle(request),
    detail: dialogDetail(request),
    primaryLabel: primaryLabel(request),
    primaryKind: isFileDiscardConfirmation(request) ? 'danger' : 'primary',
    defaultAction: 'primary',
    ...(request.kind === 'alert' ? {} : { cancelLabel: cancelLabel(request) }),
    appearance: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
    acceptsReturnKey: true,
    trapsFocus: true,
    dismissesOnOutsideClick: false,
    dialogStyle: 'settings-modal',
    presentationScope: request.presentationScope,
    pageViewportBounds: request.pageViewportBounds,
    keyboardActive: request.keyboardActive === true,
  }
}

function nativeJavaScriptPromptPayload(
  request: BrowserShellJavaScriptDialogRequest,
): WorktreeCreateDialogPayload {
  return {
    ...nativeJavaScriptDialogPayload(request),
    cancelLabel: cancelLabel(request),
    defaultValue: request.defaultValue ?? '',
    placeholder: 'Value',
    allowEmptyValue: true,
  }
}

async function showNativeJavaScriptDialog(
  parent: BrowserWindow,
  request: BrowserShellJavaScriptDialogRequest,
  signal?: AbortSignal,
): Promise<BrowserShellJavaScriptDialogResponse | null> {
  const bridge = getNativeWorktreeDeleteDialogBridge()
  if (!bridge.isAvailable()) { traceUnloadPrompt('native-unavailable', parent, request); return null }

  const rendererDialogId = request.dialogId?.trim() ||
    `javascript-dialog-${request.kind}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const ownerWebContentsId = parent.webContents.id
  const promptId = scopedJavaScriptDialogId(
    ownerWebContentsId,
    rendererDialogId,
  )
  activeJavaScriptDialogOwners.set(promptId, ownerWebContentsId)
  // Window-scoped close confirmations belong to the physical host. The
  // hidden owner must not hide/move them or activate its tab through IPC.
  if (request.presentationScope === 'window') nativePresentationDialogIds.add(promptId)
  const readNativePresentation = () => typeof request.ownerTabId === 'number'
    ? getNativeBrowserShellDialogPresentation(parent.webContents, request.ownerTabId)
    : undefined
  const presentation = request.presentationScope === 'page' ? readNativePresentation() : undefined
  const effectiveRequest = presentation ? { ...request, ...presentation } : request
  let stopTracking = () => {}
  const trackPresentation = () => {
    if (!presentation) return
    nativePresentationDialogIds.add(promptId)
    stopTracking = trackNativeJavaScriptDialogPresentation({
      read: readNativePresentation,
      subscribe: (listener) => subscribeNativeBrowserShellPresentation(parent.webContents, listener),
      apply: (current) => {
        if (current.pageViewportBounds) bridge.setWorktreeDialogBounds(promptId, current.pageViewportBounds)
        traceUnloadPrompt('visibility', parent, request, { visible: current.visible, keyboardActive: current.keyboardActive === true })
        bridge.setWorktreeDialogVisible(promptId, current.visible)
        bridge.setWorktreeDialogKeyboardActive(promptId, current.visible && current.keyboardActive)
      },
    })
  }
  const requestFocusOwner = () => {
    if (request.presentationScope === 'window') return
    if (activeJavaScriptDialogOwners.get(promptId) !== ownerWebContentsId) {
      return
    }
    const ownerTabId = request.ownerTabId
    if (typeof ownerTabId !== 'number' || !Number.isInteger(ownerTabId)) return
    if (parent.isDestroyed() || parent.webContents.isDestroyed()) return
    parent.webContents.send(JAVASCRIPT_DIALOG_FOCUS_OWNER_CHANNEL, {
      dialogId: rendererDialogId,
      ownerTabId,
    })
  }
  try {
    if (request.kind === 'prompt') {
      const pendingResult = bridge.showWorktreeCreateDialogWithShowFailure(
        promptId,
        profileSpaceHost(parent).getNativeWindowHandle(),
        nativeJavaScriptPromptPayload(effectiveRequest),
        requestFocusOwner,
      )
      trackPresentation()
      const result = await untilDialogClosed(pendingResult, signal)
      if (!result) return { action: 'closed' }
      if (result.decision === 'show-failed') return null
      if (result.decision !== 'accept') return { action: 'cancel' }
      return { action: 'accept', value: result.value }
    }

    traceUnloadPrompt('show-requested', parent, request, { pending: true })
    const pendingDecision = bridge.showWorktreeDeleteDialogWithShowFailure(
      promptId,
      profileSpaceHost(parent).getNativeWindowHandle(),
      nativeJavaScriptDialogPayload(effectiveRequest),
      requestFocusOwner,
    )
    traceUnloadPrompt('native-call-returned', parent, request)
    trackPresentation()
    const decision = await untilDialogClosed(pendingDecision, signal)
    traceUnloadPrompt('native-result', parent, request, { pending: false,
      reason: decision === 'accept' ? 'user-accepted' : decision === 'show-failed' ? 'show-failed'
        : decision ? 'user-cancelled' : 'aborted' })
    if (!decision) return { action: 'closed' }
    if (decision === 'show-failed') return null
    if (request.kind === 'alert') return { action: 'accept' }
    return decision === 'accept' ? { action: 'accept' } : { action: 'cancel' }
  } catch (error) {
    traceUnloadPrompt('show-error', parent, request, { pending: false, reason: 'native-error' })
    console.warn('[browser-shell:dialogs] native JavaScript dialog failed', error)
    return null
  } finally {
    stopTracking()
    nativePresentationDialogIds.delete(promptId)
    activeJavaScriptDialogOwners.delete(promptId)
  }
}

async function showMessageBoxJavaScriptDialog(
  parent: BrowserWindow,
  request: BrowserShellJavaScriptDialogRequest,
  signal?: AbortSignal,
): Promise<BrowserShellJavaScriptDialogResponse> {
  try {
    const hasCancel = request.kind !== 'alert'
    const { response } = await dialog.showMessageBox(profileSpaceHost(parent), {
      signal,
      type: request.kind === 'beforeunload' ? 'warning' : 'none',
      title: dialogTitle(request),
      message: dialogTitle(request),
      detail: dialogDetail(request),
      buttons: hasCancel
        ? [primaryLabel(request), cancelLabel(request)]
        : [primaryLabel(request)],
      defaultId: 0,
      cancelId: hasCancel ? 1 : 0,
      noLink: true,
    })
    return response === 0 || request.kind === 'alert'
      ? { action: 'accept' }
      : { action: 'cancel' }
  } catch (error) {
    console.warn('[browser-shell:dialogs] JavaScript dialog failed', error)
    return fallbackResponseForDialogFailure(request)
  }
}

async function showJavaScriptDialog(
  parent: BrowserWindow,
  request: BrowserShellJavaScriptDialogRequest,
  signal?: AbortSignal,
): Promise<BrowserShellJavaScriptDialogResponse> {
  const nativeResponse = await showNativeJavaScriptDialog(parent, request, signal)
  if (signal?.aborted) return { action: 'closed' }
  if (nativeResponse) return nativeResponse

  if (canUseMessageBoxFallback(request)) {
    return showMessageBoxJavaScriptDialog(parent, request, signal)
  }

  return fallbackResponseForDialogFailure(request)
}

/** Resolve native tab identity through its owning window, never by numeric coincidence. */
function dialogTarget(parent: BrowserWindow, request: BrowserShellJavaScriptDialogRequest): WebContents | null {
  const ownerTabId = request.ownerTabId
  if (typeof ownerTabId !== 'number' || !Number.isInteger(ownerTabId) || ownerTabId <= 0) return null
  const window = parent as BrowserWindow & {
    getBrowserTab?: (id: number) => { webContents?: WebContents } | null
  }
  const target = window.getBrowserTab?.(ownerTabId)?.webContents
  return target && !target.isDestroyed() ? target : null
}

async function showTrackedJavaScriptDialog(parent: BrowserWindow, request: BrowserShellJavaScriptDialogRequest) {
  const target = dialogTarget(parent, request)
  if (!target) return showJavaScriptDialog(parent, request)
  const ownerContents = parent.webContents
  const debuggerSource = target.debugger
  const rendererDialogId = request.dialogId?.trim() || `javascript-dialog-${randomUUID()}`
  const promptId = scopedJavaScriptDialogId(ownerContents.id, rendererDialogId)
  const abort = new AbortController()
  const pending = javaScriptDialogs.open(target.id, {
    kind: request.kind, origin: request.origin, message: dialogMessage(request),
    ...(request.kind === 'prompt' ? { defaultValue: request.defaultValue ?? '' } : {}),
  }, () => {
    abort.abort()
    const bridge = getNativeWorktreeDeleteDialogBridge()
    if (request.kind === 'prompt') bridge.hideWorktreeCreateDialog(promptId)
    else bridge.hideWorktreeDeleteDialog(promptId)
  })
  const cancel = () => pending.finish({ action: 'closed' })
  // A question already open when Quit or a restart is decided is answered then.
  const untrackUnloadPrompt = request.kind === 'beforeunload'
    ? trackOpenUnloadPrompt(() => pending.finish({ action: 'accept' })) : () => {}
  const onDebuggerMessage = (_event: unknown, method: string) => {
    if (method === 'Page.javascriptDialogClosed') cancel()
  }
  target.once('destroyed', cancel)
  target.once('render-process-gone', cancel)
  target.once('did-navigate', cancel)
  ownerContents.once('destroyed', cancel)
  debuggerSource.on('message', onDebuggerMessage)
  void showJavaScriptDialog(parent, { ...request, dialogId: rendererDialogId }, abort.signal)
    .then((response) => pending.finish(response), () => pending.finish(fallbackResponseForDialogFailure(request)))
  try { return await pending.result } finally {
    untrackUnloadPrompt()
    target.removeListener('destroyed', cancel)
    target.removeListener('render-process-gone', cancel)
    target.removeListener('did-navigate', cancel)
    ownerContents.removeListener('destroyed', cancel)
    debuggerSource.removeListener('message', onDebuggerMessage)
  }
}

export function registerJavaScriptDialogHandlers(): void {
  ipcMain.on(
    JAVASCRIPT_DIALOG_UPDATE_BOUNDS_CHANNEL,
    (
      event,
      request: BrowserShellJavaScriptDialogBoundsUpdate,
    ) => {
      const rendererDialogId = request?.dialogId?.trim()
      if (!rendererDialogId) return
      const dialogId = scopedJavaScriptDialogId(event.sender.id, rendererDialogId)
      if (activeJavaScriptDialogOwners.get(dialogId) !== event.sender.id) {
        return
      }
      if (nativePresentationDialogIds.has(dialogId)) return
      const bridge = getNativeWorktreeDeleteDialogBridge()
      if (request.pageViewportBounds) {
        bridge.setWorktreeDialogBounds(dialogId, request.pageViewportBounds)
      }
      bridge.setWorktreeDialogVisible(dialogId, request.visible)
      bridge.setWorktreeDialogKeyboardActive(
        dialogId,
        request.visible && request.keyboardActive === true,
      )
    },
  )
  ipcMain.handle(
    JAVASCRIPT_DIALOG_SHOW_CHANNEL,
    async (
      event,
      request: BrowserShellJavaScriptDialogRequest,
    ): Promise<BrowserShellJavaScriptDialogResponse> => {
      const sourceWindow = BrowserWindow.fromWebContents(event.sender)
      if (!sourceWindow || sourceWindow.isDestroyed()) {
        return javaScriptDialogFailureResponse(request.kind)
      }
      if (request.kind === 'beforeunload' && unloadPromptsWaived()) {
        traceUnloadPrompt('waived', sourceWindow, request, { pending: false, accepted: true })
        return { action: 'accept' }
      }
      traceUnloadPrompt('requested', sourceWindow, request, { pending: true })
      const finishClosePrompt = request.kind === 'beforeunload'
        ? (presentProfileSpaceClosePrompt(sourceWindow)
          ?? appQuitPresentation.presentPrompt(profileSpaceHost(sourceWindow))) : null
      // A window close may be waiting for this answer. Only a question put
      // over the window counts as waiting on the user (window-close-stall.ts).
      const settled = request.kind === 'beforeunload'
        ? noteUnloadPrompt(sourceWindow, finishClosePrompt ? 'window' : 'tab') : null
      try {
        const response = await showTrackedJavaScriptDialog(sourceWindow, finishClosePrompt ? {
          ...request, presentationScope: 'window', pageViewportBounds: undefined, keyboardActive: true,
        } : request)
        traceUnloadPrompt('settled', sourceWindow, request, { pending: false, accepted: response.action === 'accept',
          reason: response.action === 'accept' ? 'accepted' : response.action === 'cancel' ? 'cancelled' : 'closed' })
        finishClosePrompt?.(response.action === 'accept')
        return response
      } finally { traceUnloadPrompt('finished', sourceWindow, request, { pending: false }); settled?.() }
    },
  )
}
