import { app, BrowserWindow, ipcMain as defaultIpcMain, type IpcMain } from 'electron'
import { encodeWindowId } from '@sandbox-technologies/radius-cli/protocol'

import type { OpenUrlInTabRequest } from '@shared/tabs/open-url-in-tab'
import {
  WORKTREE_CREATE_CHANNEL,
  WORKTREE_CREATION_PREPARED_EVENT,
  WORKTREE_CREATE_WITH_DIALOG_CHANNEL,
  WORKTREE_DELETE_WITH_CONFIRMATION_CHANNEL,
  WORKTREE_GET_SETUP_CHANNEL,
  WORKTREE_LIST_CHANNEL,
  WORKTREE_RENAME_CHANNEL,
  WORKTREE_RUN_SETUP_CHANNEL,
  WORKTREE_SHOW_FAILURE_CHANNEL,
  type BrowserShellCreateWorktreeRequest,
  type BrowserShellCreateWorktreeResponse,
  type BrowserShellCreateWorktreeWithDialogRequest,
  type BrowserShellCreateWorktreeWithDialogResponse,
  type BrowserShellDeleteWorktreeResponse,
  type BrowserShellDeleteWorktreeWithConfirmationRequest,
  type BrowserShellDeleteWorktreeWithConfirmationResponse,
  type BrowserShellListWorktreesResponse,
  type BrowserShellRenameWorktreeRequest,
  type BrowserShellRenameWorktreeResponse,
  type BrowserShellWorktreeSetupRequest,
  type BrowserShellWorktreeSetupResponse,
  type BrowserShellWorkspaceRecord,
} from '@shared/worktrees/contracts'
import {
  confirmNativeWorktreeDelete,
  dialogParentForSender,
  promptNativeWorktreeCreate,
  promptNativeWorktreeRemoteSyncRecovery,
  showNativeWorktreeCreateError,
  showNativeWorktreeDeleteError,
} from './worktree-delete-dialog'
import {
  createRadiusWorktree,
  listRadiusWorktrees,
  renameRadiusWorktree,
  startDeletingRadiusWorktree,
} from './worktree-service'
import { browserShellWorktreeSetupService } from './worktree-setup-service'
import {
  connectGitHubWithCli,
  resolveGitHubCliRuntime,
} from './github-cli-auth'
import { getWorktreeCreationDebugScenario } from './worktree-debug-state'
import { showWorktreeFailureDialog } from './worktree-failure-dialog'

export interface WorktreeHandlerOptions {
  openUrlInTab?: (window: BrowserWindow, request: OpenUrlInTabRequest) => void
}

/** Native window capability entry point. Authorization is rechecked after a
 * sheet; once Git starts, durable settlement does not depend on its caller. */
export async function createWindowWorktree(parent: BrowserWindow,
  request: BrowserShellCreateWorktreeRequest, prompt: boolean, authorized: () => boolean,
  prepared: (workspace: BrowserShellWorkspaceRecord) => void, options: WorktreeHandlerOptions = {},
): Promise<BrowserShellCreateWorktreeResponse> {
  if (parent.isDestroyed() || !authorized()) return { success: false, error: 'Create cancelled.', errorType: 'cancelled' }
  const label = prompt ? await promptNativeWorktreeCreate(parent, { ...request, defaultLabel: request.label }) : request.label
  if (!label || parent.isDestroyed() || !authorized()) return { success: false, error: 'Create cancelled.', errorType: 'cancelled' }
  let didPrepare = false
  const onPrepared = (workspace: BrowserShellWorkspaceRecord) => { didPrepare = true; prepared(workspace) }
  const createRequest = { ...request, label, debugScenario: app.isPackaged ? undefined : getWorktreeCreationDebugScenario() }
  const response = prompt
    ? await createWorktreeWithRemoteSyncRecovery(parent, createRequest, options, onPrepared, authorized)
    : await createRadiusWorktree(createRequest, { onPrepared })
  if (!response.success && !didPrepare && response.errorType !== 'cancelled' && request.showErrorDialog
    && !request.suppressErrorDialogTypes?.includes(response.errorType) && !parent.isDestroyed() && authorized()) {
    await showNativeWorktreeCreateError(parent, response)
  }
  return response
}

const GITHUB_CLI_INSTALL_URL = 'https://cli.github.com/'

function openRadiusTab(
  parent: BrowserWindow | undefined,
  url: string,
  options: WorktreeHandlerOptions,
): boolean {
  if (!parent || parent.isDestroyed() || !options.openUrlInTab) {
    return false
  }
  options.openUrlInTab(parent, { active: true, url })
  return true
}

async function createWorktreeWithRemoteSyncRecovery(
  parent: BrowserWindow | undefined,
  request: BrowserShellCreateWorktreeRequest,
  options: WorktreeHandlerOptions,
  onPrepared?: (workspace: BrowserShellWorkspaceRecord) => void,
  authorized: () => boolean = () => !parent?.isDestroyed(),
): Promise<BrowserShellCreateWorktreeResponse> {
  const cancelled = (): BrowserShellCreateWorktreeResponse => ({ success: false, error: 'Create cancelled.', errorType: 'cancelled' })
  if (!authorized()) return cancelled()
  let response = await createRadiusWorktree(request, { onPrepared })
  let githubLoginFailureDetail: string | undefined
  while (!response.success && response.errorType === 'remote-sync-failed') {
    if (!authorized()) return cancelled()
    const githubCli = await resolveGitHubCliRuntime()
    if (!authorized()) return cancelled()
    const recovery = await promptNativeWorktreeRemoteSyncRecovery(parent, response, {
      githubCliAvailable: Boolean(githubCli),
      githubLoginFailureDetail,
    })
    githubLoginFailureDetail = undefined
    if (!authorized()) return cancelled()
    if (recovery.action === 'cancel') {
      return { success: false, error: 'Create cancelled.', errorType: 'cancelled' }
    }
    if (recovery.action === 'install-github-cli') {
      if (!openRadiusTab(parent, GITHUB_CLI_INSTALL_URL, options)) {
        return {
          success: false,
          error: 'Radius could not open the GitHub CLI installation page.',
          errorType: 'git-command-failed',
        }
      }
      return {
        success: false,
        error: 'Install GitHub CLI, then try creating the worktree again.',
        errorType: 'cancelled',
      }
    }
    if (recovery.action === 'github-login') {
      if (!githubCli) {
        githubLoginFailureDetail = 'GitHub CLI could not be found. Install it, then try again.'
        continue
      }
      const controller = new AbortController()
      const cancelLogin = (): void => controller.abort()
      parent?.once('closed', cancelLogin)
      const loginResult = await connectGitHubWithCli({
        cwd: request.sourceProjectPath,
        hostname: recovery.hostname,
        onVerificationUrl: (url) => {
          if (!authorized()) throw new Error('The worktree request is no longer authorized.')
          if (!openRadiusTab(parent, url, options)) {
            throw new Error('Radius could not open the GitHub authorization page.')
          }
        },
        runtime: githubCli,
        signal: controller.signal,
      }).finally(() => parent?.removeListener('closed', cancelLogin))
      if (!authorized()) return cancelled()
      if (loginResult.status === 'cancelled') {
        return { success: false, error: 'Create cancelled.', errorType: 'cancelled' }
      }
      if (loginResult.status !== 'connected') {
        githubLoginFailureDetail = loginResult.status === 'timed-out'
          ? 'GitHub connection timed out. Finish authorizing in GitHub, then try again.'
          : 'GitHub CLI couldn’t finish connecting. Try again, or use local state.'
        continue
      }
      response = await createRadiusWorktree(request, { onPrepared })
      continue
    }
    response = await createRadiusWorktree(request, {
      allowStaleRemote: recovery.action === 'continue',
      onPrepared,
    })
    if (recovery.action === 'continue') return response
  }
  return response
}

function resolveDialogWindow(preferred: BrowserWindow | undefined): BrowserWindow | undefined {
  if (preferred && !preferred.isDestroyed()) return preferred
  const focused = BrowserWindow.getFocusedWindow()
  if (focused && !focused.isDestroyed()) return focused
  return BrowserWindow.getAllWindows().find((window) => !window.isDestroyed())
}

async function handleAsyncWorktreeDeletionCompletion(
  preferredParent: BrowserWindow | undefined,
  request: BrowserShellDeleteWorktreeWithConfirmationRequest,
  initialCompletion: Promise<BrowserShellDeleteWorktreeResponse>,
): Promise<void> {
  try {
    let pending: Promise<BrowserShellDeleteWorktreeResponse> | BrowserShellDeleteWorktreeResponse = initialCompletion
    while (true) {
      let result: BrowserShellDeleteWorktreeResponse
      try {
        result = await pending
      } catch (error) {
        result = {
          success: false,
          error: error instanceof Error ? error.message : String(error),
          errorType: 'git-command-failed',
        }
      }
      if (result.success || result.errorType === 'not-found') return

      const decision = await showNativeWorktreeDeleteError(
        resolveDialogWindow(preferredParent),
        result,
        { label: request.label, allowRetry: result.errorType !== 'not-managed' },
      )
      if (decision !== 'retry') return

      const retry = startDeletingRadiusWorktree(request)
      if (!retry.response.success) {
        if (retry.response.errorType === 'not-found') return
        pending = retry.response
        continue
      }
      if (!retry.completion) return
      pending = retry.completion
    }
  } catch (error) {
    console.error('[worktrees] failed to handle async worktree deletion result:', error)
  }
}

export function registerWorktreeHandlers(options: WorktreeHandlerOptions = {}, ipcMain: Pick<IpcMain, 'handle'> = defaultIpcMain): void {
  ipcMain.handle(WORKTREE_SHOW_FAILURE_CHANNEL, async (event, request: unknown) => {
    const parent = dialogParentForSender(event.sender)
    if (!parent || !request || typeof request !== 'object') return 'dismiss'
    const { label, error } = request as Record<string, unknown>
    if (typeof label !== 'string' || typeof error !== 'string') return 'dismiss'
    return showWorktreeFailureDialog(parent, { label, error })
  })
  ipcMain.handle(
    WORKTREE_CREATE_CHANNEL,
    // A created worktree already surfaces in the recent-workspaces response via
    // the worktree-metadata merge. The prepared event lets the renderer create
    // and activate the native group while the slower Git work continues.
    async (event, request: BrowserShellCreateWorktreeRequest): Promise<BrowserShellCreateWorktreeResponse> => {
      let didPrepareWorkspace = false
      const createRequest: BrowserShellCreateWorktreeRequest = {
        ...request,
        debugScenario: app.isPackaged ? undefined : getWorktreeCreationDebugScenario(),
      }
      const onPrepared = createRequest.requestId
        ? (workspace: BrowserShellWorkspaceRecord) => {
            didPrepareWorkspace = true
            if (!event.sender.isDestroyed()) {
              event.sender.send(WORKTREE_CREATION_PREPARED_EVENT, {
                requestId: createRequest.requestId,
                workspace,
              })
            }
          }
        : undefined
      const remoteSyncDialogEnabled = request.autoLabel !== true && request.showErrorDialog === true &&
        !request.suppressErrorDialogTypes?.includes('remote-sync-failed')
      const response = remoteSyncDialogEnabled
        ? await createWorktreeWithRemoteSyncRecovery(dialogParentForSender(event.sender), createRequest, options, onPrepared)
        : await createRadiusWorktree(createRequest, { onPrepared })
      if (
        !response.success &&
        !didPrepareWorkspace &&
        response.errorType !== 'cancelled' &&
        request.showErrorDialog === true &&
        !request.suppressErrorDialogTypes?.includes(response.errorType)
      ) {
        await showNativeWorktreeCreateError(dialogParentForSender(event.sender), response)
      }
      return response
    },
  )
  ipcMain.handle(
    WORKTREE_CREATE_WITH_DIALOG_CHANNEL,
    async (
      event,
      request: BrowserShellCreateWorktreeWithDialogRequest,
    ): Promise<BrowserShellCreateWorktreeWithDialogResponse> => {
      const parent = dialogParentForSender(event.sender)
      const label = await promptNativeWorktreeCreate(parent, request)
      if (!label) {
        return { success: false, error: 'Create cancelled.', errorType: 'cancelled' }
      }

      const createRequest: BrowserShellCreateWorktreeRequest = {
        ...(request.requestId ? { requestId: request.requestId } : {}),
        ...(!app.isPackaged ? { debugScenario: getWorktreeCreationDebugScenario() } : {}),
        sourceProjectPath: request.sourceProjectPath,
        label,
        ...(request.startingRef !== undefined ? { startingRef: request.startingRef } : {}),
        ...(request.startingState !== undefined ? { startingState: request.startingState } : {}),
        ...(request.origin !== undefined ? { origin: request.origin } : {}),
        ...(request.ownerId !== undefined ? { ownerId: request.ownerId } : {}),
        ...(request.protectedRootPaths !== undefined ? { protectedRootPaths: request.protectedRootPaths } : {}),
      }
      const remoteSyncDialogEnabled = !request.suppressErrorDialogTypes?.includes('remote-sync-failed')
      let didPrepareWorkspace = false
      const onPrepared = createRequest.requestId
        ? (workspace: BrowserShellWorkspaceRecord) => {
            didPrepareWorkspace = true
            if (!event.sender.isDestroyed()) {
              event.sender.send(WORKTREE_CREATION_PREPARED_EVENT, {
                requestId: createRequest.requestId,
                workspace,
              })
            }
          }
        : undefined
      const response = remoteSyncDialogEnabled
        ? await createWorktreeWithRemoteSyncRecovery(parent, createRequest, options, onPrepared)
        : await createRadiusWorktree(createRequest, { onPrepared })
      if (!response.success && !didPrepareWorkspace && response.errorType !== 'cancelled' &&
        !request.suppressErrorDialogTypes?.includes(response.errorType)) {
        await showNativeWorktreeCreateError(parent, response)
      }
      return response
    },
  )
  ipcMain.handle(
    WORKTREE_LIST_CHANNEL,
    (): BrowserShellListWorktreesResponse => listRadiusWorktrees(),
  )
  ipcMain.handle(
    WORKTREE_GET_SETUP_CHANNEL,
    (_event, request: BrowserShellWorktreeSetupRequest): BrowserShellWorktreeSetupResponse =>
      browserShellWorktreeSetupService.get(request),
  )
  ipcMain.handle(
    WORKTREE_RUN_SETUP_CHANNEL,
    (event, request: BrowserShellWorktreeSetupRequest): BrowserShellWorktreeSetupResponse => {
      const window = BrowserWindow.fromWebContents(event.sender)
      return browserShellWorktreeSetupService.run({
        ...request,
        debugForceFailure: !app.isPackaged && getWorktreeCreationDebugScenario() === 'fail-setup',
        automationContext: {
          ...request.automationContext,
          ...(request.automationContext?.windowId
            ? {}
            : window ? { windowId: encodeWindowId(window.id) } : {}),
        },
      })
    },
  )
  ipcMain.handle(
    WORKTREE_RENAME_CHANNEL,
    (_event, request: BrowserShellRenameWorktreeRequest): BrowserShellRenameWorktreeResponse =>
      renameRadiusWorktree(request),
  )
  ipcMain.handle(
    WORKTREE_DELETE_WITH_CONFIRMATION_CHANNEL,
    async (
      event,
      request: BrowserShellDeleteWorktreeWithConfirmationRequest,
    ): Promise<BrowserShellDeleteWorktreeWithConfirmationResponse> => {
      const parent = dialogParentForSender(event.sender)
      if (!await confirmNativeWorktreeDelete(parent, request)) {
        return { success: false, error: 'Delete cancelled.', errorType: 'cancelled' }
      }

      // Release the renderer as soon as deletion is accepted so it can close
      // the worktree's tabs while archive hooks and Git cleanup continue.
      const deletion = startDeletingRadiusWorktree(request)
      if (!deletion.response.success) {
        // A stale group can outlive its worktree metadata. Preserve the typed
        // result so the caller can close that group without an error popup.
        if (deletion.response.errorType !== 'not-found') {
          await showNativeWorktreeDeleteError(resolveDialogWindow(parent), deletion.response, {
            label: request.label,
          })
        }
        return deletion.response
      }
      if (deletion.completion) {
        void handleAsyncWorktreeDeletionCompletion(parent, request, deletion.completion)
      }
      return deletion.response
    },
  )
}
