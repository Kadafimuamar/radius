import { randomUUID } from 'node:crypto'
import { BrowserWindow, dialog, nativeTheme } from 'electron'
import { loadNativeModule } from '@main/lib/native/load-native-module'
import { profileSpaceHost } from '@main/features/profiles/window-manager/profile-space-presentation'
import { isUpdateProgressWindow, setUpdateProgressWindowSuppressed } from './update-progress-window'
import { RestartCoordinator, type RestartView } from './restart-coordinator'

type NativeModal = {
  showWorktreeDeleteDialog(id: string, handle: Buffer, payload: string, reply: (action: string) => void): boolean
  hideWorktreeDeleteDialog(id: string): boolean
}

export function restartModalPayload(view: RestartView) {
  return {
    title: 'Restart Radius to update?',
    detail: 'Restarting will stop running tasks. Your saved workspace will reopen. Unsaved changes may be lost, and private tabs won’t be restored.',
    primaryLabel: 'Restart Radius', cancelLabel: 'Cancel', primaryEnabled: true,
    primaryKind: 'danger', defaultAction: 'primary',
    actionRevision: view.revision, persistentActions: true,
    stableRestartPresentation: true,
    appearance: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
    presentationScope: 'window', dialogStyle: 'settings-modal',
    acceptsReturnKey: true, trapsFocus: true, dismissesOnOutsideClick: false,
  }
}

let modal: { id: string; parent: BrowserWindow; native: NativeModal } | null = null
function hideModal(): void {
  const previous = modal
  modal = null // hide may synchronously deliver its dismissal callback
  try { previous?.native.hideWorktreeDeleteDialog(previous.id) } catch { /* a destroyed host may already have removed it */ }
}

export const globalRestart = new RestartCoordinator({
  reportSaveFailure: error => console.warn('[updates] Continuing confirmed restart after workspace save failure:', error),
  publish: view => {
    // Show once. Never update the native payload or draw intermediate phases.
    if (!view || view.phase === 'approved') hideModal()
    setUpdateProgressWindowSuppressed(view !== null)
  },
})

export async function prepareGlobalRestart(persist: (signal: AbortSignal) => Promise<void>, version?: string): Promise<boolean> {
  if (globalRestart.active) {
    if (modal && !modal.parent.isDestroyed()) modal.parent.focus()
    return false
  }
  const windows = BrowserWindow.getAllWindows().filter(w => !w.isDestroyed() && !isUpdateProgressWindow(w))
  const focused = BrowserWindow.getFocusedWindow()
  const parent = focused ? profileSpaceHost(focused) : windows.map(profileSpaceHost).find(w => w.isVisible())
  const native = loadNativeModule<NativeModal>('macos-worktree-delete-dialog', 'worktree_delete_dialog_bridge.node')
  const result = globalRestart.start(persist, version)
  const view = globalRestart.snapshot()
  if (!view) return result
  const payload = restartModalPayload(view)
  if (parent && !parent.isDestroyed() && native) {
    const id = `global-restart-${randomUUID()}`
    modal = { id, parent, native }
    let shown = false
    try { shown = native.showWorktreeDeleteDialog(id, parent.getNativeWindowHandle(), JSON.stringify(payload), action => {
      if (modal?.id !== id) return
      if (action === 'dismiss') { globalRestart.action('dismiss', view.revision); return }
      try {
        const parsed = JSON.parse(action) as { decision: string; revision: number }
        if (parsed.decision === 'accept' || parsed.decision === 'cancel') globalRestart.action(parsed.decision, parsed.revision)
      } catch { globalRestart.dismiss() }
    }) } catch { /* use the same warning through the system-native fallback */ }
    if (shown) return result
    hideModal()
  }
  // An attach failure gets the same single warning, not an extra error modal.
  if (!globalRestart.active) return result
  try {
    const options = { type: 'warning' as const, message: payload.title, detail: payload.detail,
      buttons: [payload.primaryLabel, payload.cancelLabel], defaultId: 0, cancelId: 1, noLink: true }
    const answer = parent && !parent.isDestroyed()
      ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)
    globalRestart.action(answer.response === 0 ? 'accept' : 'cancel', view.revision)
  } catch { globalRestart.dismiss() }
  return result
}
