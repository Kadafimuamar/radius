import { showBrowserMessageBox } from '@main/features/dialogs/native-browser-dialog'
import { BrowserWindow, dialog, ipcMain } from 'electron'
import { activeProfileSpaceWindow, profileSpaceHost } from '@main/features/profiles/window-manager/profile-space-presentation'

import {
  FILE_DIALOG_SHOW_CHANNEL,
  type BrowserShellFileDialogRequest,
  type BrowserShellFileDialogResponse,
} from '@shared/files/contracts'

function displayOrigin(origin: string | undefined): string {
  if (!origin) return 'this site'
  try {
    return new URL(origin).host || origin
  } catch {
    return origin
  }
}

function fileFilters(accept: readonly string[] | undefined): Electron.FileFilter[] | undefined {
  if (!accept?.length) return undefined
  const extensions = accept
    .filter((entry) => entry.startsWith('.') && entry.length > 1)
    .map((entry) => entry.slice(1))
  return extensions.length ? [{ name: 'Allowed files', extensions }] : undefined
}

export async function showFileDialog(
  sourceWindow: BrowserWindow,
  request: BrowserShellFileDialogRequest,
  signal?: AbortSignal,
): Promise<BrowserShellFileDialogResponse> {
  // Only presentation moves between windows. The request and selected paths
  // still belong to the originating profile, never the physical host's session.
  const isCurrent = () => !signal?.aborted && !sourceWindow.isDestroyed()
    && activeProfileSpaceWindow(sourceWindow) === sourceWindow
  if (!isCurrent()) return { action: 'cancel' }
  const presentationWindow = profileSpaceHost(sourceWindow)
  if (presentationWindow.isDestroyed()) return { action: 'cancel' }

  if (request.kind === 'fsa-write-permission') {
    const result = await showBrowserMessageBox(sourceWindow, {
      signal,
      type: 'question',
      title: 'Allow file changes?',
      message: 'Allow file changes?',
      detail: `${displayOrigin(request.origin)} wants to modify ${request.handlePath || 'a file'}.`,
      buttons: ['Allow', 'Deny'],
      cancelId: 1,
      defaultId: 0,
      noLink: true,
    })
    if (!isCurrent() || presentationWindow.isDestroyed()) return { action: 'cancel' }
    return {
      action: 'decision',
      decision: result.response === 0 ? 'grant' : 'deny',
    }
  }

  if (request.kind === 'save') {
    const result = await dialog.showSaveDialog(presentationWindow, {
      title: request.title || 'Save file',
      defaultPath: request.suggestedName || request.defaultFileName,
    })
    if (!isCurrent() || presentationWindow.isDestroyed()) return { action: 'cancel' }
    return result.canceled || !result.filePath
      ? { action: 'cancel' }
      : { action: 'select-path', path: result.filePath }
  }

  const properties: Electron.OpenDialogOptions['properties'] =
    request.kind === 'directory' || request.mode === 'upload-folder' || request.mode === 'open-directory'
      ? ['openDirectory']
      : request.multiple || request.mode === 'open-multiple'
        ? ['openFile', 'multiSelections']
        : ['openFile']

  const result = await dialog.showOpenDialog(presentationWindow, {
    title: request.title || (request.kind === 'directory' ? 'Choose folder' : 'Choose file'),
    defaultPath: request.startIn || request.defaultFileName,
    properties,
    filters: request.kind === 'open' ? fileFilters(request.accept) : undefined,
  })
  if (!isCurrent() || presentationWindow.isDestroyed()) return { action: 'cancel' }

  if (result.canceled || result.filePaths.length === 0) return { action: 'cancel' }
  if (request.kind === 'directory') {
    return { action: 'select-path', path: result.filePaths[0] }
  }
  return { action: 'select-paths', paths: result.filePaths }
}

export function registerFileDialogHandlers(): void {
  ipcMain.handle(
    FILE_DIALOG_SHOW_CHANNEL,
    async (event, request: BrowserShellFileDialogRequest): Promise<BrowserShellFileDialogResponse> => {
      const sourceWindow = BrowserWindow.fromWebContents(event.sender)
      if (!sourceWindow || sourceWindow.isDestroyed()) {
        return { action: 'cancel' }
      }
      return showFileDialog(sourceWindow, request)
    },
  )
}
