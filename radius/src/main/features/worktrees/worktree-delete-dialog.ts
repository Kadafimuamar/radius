import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { BrowserWindow, dialog, nativeTheme, type WebContents } from 'electron'

import type {
  BrowserShellCreateWorktreeResponse,
  BrowserShellCreateWorktreeWithDialogRequest,
  BrowserShellDeleteWorktreeResponse,
  BrowserShellDeleteWorktreeWithConfirmationRequest,
} from '@shared/worktrees/contracts'
import {
  getNativeWorktreeDeleteDialogBridge,
  type WorktreeDeleteDialogDecision,
  type WorktreeCreateDialogPayload,
  type WorktreeDeleteDialogPayload,
} from './native-worktree-delete-dialog-bridge'
import { showWorktreePreparationFailureDialog } from './worktree-failure-dialog'

interface WorktreeNativeDialogOptions {
  title: string
  detail: string
  primaryLabel: string
  primaryKind?: 'danger' | 'primary'
  secondaryLabel?: string
  secondaryHelp?: string
  technicalDetails?: string
  technicalDetailsInitiallyExpanded?: boolean
  technicalDetailsCopyLabel?: string
  cancelLabel?: string
  dialogStyle?: 'bookmark-address' | 'settings-modal'
  presentationScope?: 'page' | 'window'
  acceptsReturnKey?: boolean
  trapsFocus?: boolean
  dismissesOnOutsideClick?: boolean
}

export type WorktreeDeleteErrorDecision = 'retry' | 'dismiss'

export type WorktreeRemoteSyncRecoveryDecision =
  | { action: 'retry' | 'continue' | 'cancel' | 'install-github-cli' }
  | { action: 'github-login'; hostname: string }

interface WorktreeNativeInputDialogOptions extends WorktreeNativeDialogOptions {
  defaultValue: string
  validationMessage?: string
}

const execFileAsync = promisify(execFile)
const MACOS_INPUT_CANCEL_SENTINEL = '__RADIUS_WORKTREE_CREATE_DIALOG_CANCELLED_85B3D3E0__'
const MACOS_INPUT_FALLBACK_SCRIPT = `
on run argv
  set dialogTitle to item 1 of argv
  set dialogDetail to item 2 of argv
  set defaultValue to item 3 of argv
  set primaryLabel to item 4 of argv
  set cancelLabel to item 5 of argv
  try
    set response to display dialog dialogDetail default answer defaultValue buttons {cancelLabel, primaryLabel} default button primaryLabel cancel button cancelLabel with title dialogTitle
    return text returned of response
  on error number -128
    return "${MACOS_INPUT_CANCEL_SENTINEL}"
  end try
end run
`

export function dialogParentForSender(sender: WebContents): BrowserWindow | undefined {
  const sourceWindow = BrowserWindow.fromWebContents(sender)
  return sourceWindow && !sourceWindow.isDestroyed() ? sourceWindow : undefined
}

function normalizeDialogLabel(value: string | null | undefined): string {
  return value?.trim().replace(/\s+/g, ' ') || 'this worktree'
}

function worktreeDialogPayload(options: WorktreeNativeDialogOptions): WorktreeDeleteDialogPayload {
  return {
    title: options.title,
    detail: options.detail,
    primaryLabel: options.primaryLabel,
    primaryKind: options.primaryKind ?? 'primary',
    ...(options.secondaryLabel ? { secondaryLabel: options.secondaryLabel } : {}),
    ...(options.secondaryHelp ? { secondaryHelp: options.secondaryHelp } : {}),
    ...(options.technicalDetails ? { technicalDetails: options.technicalDetails } : {}),
    ...(options.technicalDetailsInitiallyExpanded !== undefined
      ? { technicalDetailsInitiallyExpanded: options.technicalDetailsInitiallyExpanded }
      : {}),
    ...(options.technicalDetailsCopyLabel ? { technicalDetailsCopyLabel: options.technicalDetailsCopyLabel } : {}),
    ...(options.cancelLabel ? { cancelLabel: options.cancelLabel } : {}),
    ...(options.dialogStyle ? { dialogStyle: options.dialogStyle } : {}),
    ...(options.presentationScope ? { presentationScope: options.presentationScope } : {}),
    ...(options.acceptsReturnKey !== undefined ? { acceptsReturnKey: options.acceptsReturnKey } : {}),
    ...(options.trapsFocus !== undefined ? { trapsFocus: options.trapsFocus } : {}),
    ...(options.dismissesOnOutsideClick !== undefined ? { dismissesOnOutsideClick: options.dismissesOnOutsideClick } : {}),
    appearance: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
  }
}

function worktreeInputDialogPayload(options: WorktreeNativeInputDialogOptions): WorktreeCreateDialogPayload {
  return {
    ...worktreeDialogPayload(options),
    defaultValue: options.defaultValue,
    ...(options.validationMessage ? { validationMessage: options.validationMessage } : {}),
  }
}

async function showElectronFallbackDialog(
  parent: BrowserWindow | undefined,
  options: WorktreeNativeDialogOptions,
): Promise<WorktreeDeleteDialogDecision> {
  const hasCancel = Boolean(options.cancelLabel)
  const hasSecondary = Boolean(options.secondaryLabel)
  const actions: Array<{ decision: WorktreeDeleteDialogDecision; label: string }> = [
    ...(hasCancel ? [{ decision: 'cancel' as const, label: options.cancelLabel ?? 'Cancel' }] : []),
    ...(hasSecondary ? [{ decision: 'secondary' as const, label: options.secondaryLabel ?? '' }] : []),
    { decision: 'accept', label: options.primaryLabel },
  ]
  const primaryIndex = actions.length - 1
  const messageBoxOptions: Electron.MessageBoxOptions = {
    type: options.primaryKind === 'danger' ? 'warning' : 'none',
    title: options.title,
    message: options.title,
    detail: [
      options.detail,
      options.technicalDetails ? `See details:\n${options.technicalDetails}` : '',
    ].filter(Boolean).join('\n\n'),
    buttons: actions.map((action) => action.label),
    defaultId: hasCancel ? 0 : primaryIndex,
    cancelId: hasCancel ? 0 : -1,
    noLink: true,
  }
  const response = await (parent && !parent.isDestroyed()
    ? dialog.showMessageBox(parent, messageBoxOptions)
    : dialog.showMessageBox(messageBoxOptions))
  return actions[response.response]?.decision ?? (hasCancel ? 'cancel' : 'dismiss')
}

async function showElectronFallbackUnavailableDialog(
  parent: BrowserWindow | undefined,
  title: string,
): Promise<void> {
  await showElectronFallbackDialog(parent, {
    title,
    detail: 'Radius could not load the native worktree dialog.',
    primaryLabel: 'OK',
    primaryKind: 'primary',
  })
}

async function showMacOsInputFallbackDialog(
  parent: BrowserWindow | undefined,
  options: WorktreeNativeInputDialogOptions,
): Promise<string | null> {
  if (process.platform !== 'darwin') {
    await showElectronFallbackUnavailableDialog(parent, options.title)
    return null
  }
  if (parent && !parent.isDestroyed()) {
    parent.focus()
  }

  try {
    const { stdout } = await execFileAsync('/usr/bin/osascript', [
      '-e',
      MACOS_INPUT_FALLBACK_SCRIPT,
      options.title,
      options.detail,
      options.defaultValue,
      options.primaryLabel,
      options.cancelLabel ?? 'Cancel',
    ], {
      maxBuffer: 8192,
      timeout: 120_000,
    })
    const value = stdout.replace(/\r?\n$/, '')
    if (value === MACOS_INPUT_CANCEL_SENTINEL) return null
    const label = value.trim().replace(/\s+/g, ' ')
    return label.length > 0 ? label : null
  } catch {
    await showElectronFallbackUnavailableDialog(parent, options.title)
    return null
  }
}

async function showWorktreeNativeDialogDecision(
  parent: BrowserWindow | undefined,
  options: WorktreeNativeDialogOptions,
): Promise<WorktreeDeleteDialogDecision> {
  const bridge = getNativeWorktreeDeleteDialogBridge()
  if (!parent || parent.isDestroyed() || !bridge.isAvailable()) {
    return showElectronFallbackDialog(parent, options)
  }

  const decision = await bridge.showWorktreeDeleteDialogWithShowFailure(
    `worktree-delete-dialog-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    parent.getNativeWindowHandle(),
    worktreeDialogPayload(options),
  ).catch((error: unknown) => {
    console.warn('[worktrees] native dialog could not be shown:', error)
    return 'show-failed' as const
  })
  if (decision === 'show-failed') {
    return showElectronFallbackDialog(parent, options)
  }
  return decision
}

async function showWorktreeNativeDialog(
  parent: BrowserWindow | undefined,
  options: WorktreeNativeDialogOptions,
): Promise<boolean> {
  return await showWorktreeNativeDialogDecision(parent, options) === 'accept'
}

async function showWorktreeNativeInputDialog(
  parent: BrowserWindow | undefined,
  options: WorktreeNativeInputDialogOptions,
): Promise<string | null> {
  const bridge = getNativeWorktreeDeleteDialogBridge()
  if (!parent || parent.isDestroyed() || !bridge.isAvailable()) {
    return showMacOsInputFallbackDialog(parent, options)
  }

  const result = await bridge.showWorktreeCreateDialog(
    `worktree-create-dialog-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    parent.getNativeWindowHandle(),
    worktreeInputDialogPayload(options),
  )
  if (result.decision !== 'accept') return null
  const value = result.value.trim()
  return value.length > 0 ? value : null
}

export async function promptNativeWorktreeCreate(
  parent: BrowserWindow | undefined,
  request: BrowserShellCreateWorktreeWithDialogRequest,
): Promise<string | null> {
  return showWorktreeNativeInputDialog(parent, {
    title: 'Create worktree and save as a project',
    detail: 'Create a new git worktree from the project\'s configured base, add it as a project, and keep it until you remove it',
    defaultValue: normalizeDialogLabel(request.defaultLabel),
    validationMessage: 'Worktree name is required.',
    primaryLabel: 'Create',
    primaryKind: 'primary',
    cancelLabel: 'Cancel',
  })
}

export async function confirmNativeWorktreeDelete(
  parent: BrowserWindow | undefined,
  request: BrowserShellDeleteWorktreeWithConfirmationRequest,
): Promise<boolean> {
  const label = normalizeDialogLabel(request.label)
  return showWorktreeNativeDialog(parent, {
    title: 'Delete worktree?',
    detail: `This permanently removes the worktree "${label}" and its files from disk, including any uncommitted changes. This cannot be undone.`,
    primaryLabel: 'Delete',
    primaryKind: 'danger',
    cancelLabel: 'Cancel',
  })
}

export async function showNativeWorktreeCreateError(
  parent: BrowserWindow | undefined,
  response: Extract<BrowserShellCreateWorktreeResponse, { success: false }>,
): Promise<void> {
  await showWorktreePreparationFailureDialog(parent, response.error)
}

function conciseGitError(error: string): string {
  return error
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith('Command failed:'))
    ?? 'Git could not reach the configured remote.'
}

function githubHttpsHostnameForRemoteSyncFailure(
  response: Extract<BrowserShellCreateWorktreeResponse, { success: false }>,
): string | null {
  const hostname = response.remoteHttpsHostname?.trim().toLowerCase()
  if (!hostname) return null
  const isGitHub = hostname === 'github.com' || hostname.endsWith('.github.com') || hostname.endsWith('.ghe.com')
  if (!isGitHub) return null
  const error = response.error.toLowerCase()
  const authenticationFailure = [
    'authentication failed',
    'could not read username',
    'invalid username',
    'invalid token',
    'password authentication',
    'repository not found',
    'http basic: access denied',
  ].some((message) => error.includes(message)) || /\b(?:401|403)\b/.test(error)
  return authenticationFailure ? hostname : null
}

export async function promptNativeWorktreeRemoteSyncRecovery(
  parent: BrowserWindow | undefined,
  response: Extract<BrowserShellCreateWorktreeResponse, { success: false }>,
  options: {
    githubCliAvailable?: boolean
    githubLoginFailureDetail?: string
  } = {},
): Promise<WorktreeRemoteSyncRecoveryDecision> {
  const remote = response.remote?.trim() || 'origin'
  const requestedRef = response.requestedRef?.trim() || `${remote}/HEAD`
  const displayRef = requestedRef.startsWith(`${remote}/`) || requestedRef.startsWith('refs/')
    ? requestedRef
    : `${remote}/${requestedRef}`
  const localFallbackRef = response.localFallbackRef?.trim() || null
  const githubHostname = githubHttpsHostnameForRemoteSyncFailure(response)
  const githubCliRequired = Boolean(githubHostname) && options.githubCliAvailable === false
  const detail = githubCliRequired
    ? 'Radius uses GitHub CLI to connect your account and update this branch. Install GitHub CLI, then try again.'
    : githubHostname && options.githubLoginFailureDetail
    ? options.githubLoginFailureDetail
    : githubHostname
    ? `Radius needs GitHub access to update ${displayRef} before creating this worktree.`
    : `Check your connection, then try updating ${displayRef} again.`
  const decision = await showWorktreeNativeDialogDecision(parent, {
    title: githubCliRequired
      ? 'GitHub CLI required'
      : githubHostname && options.githubLoginFailureDetail
      ? 'GitHub wasn’t connected'
      : githubHostname
        ? 'Connect GitHub to continue'
        : `Couldn’t update ${displayRef}`,
    detail,
    technicalDetails: `Git reported: ${conciseGitError(response.error)}`,
    primaryLabel: githubCliRequired
      ? 'Install GitHub CLI'
      : githubHostname
        ? 'Connect GitHub'
        : 'Try Again',
    primaryKind: 'primary',
    ...(localFallbackRef ? {
      secondaryLabel: 'Use Local State',
      secondaryHelp: `${localFallbackRef} may be out of date and may not include newer changes from GitHub.`,
    } : {}),
  })
  if (decision === 'accept' && githubCliRequired) {
    return { action: 'install-github-cli' }
  }
  if (decision === 'accept' && githubHostname) {
    return { action: 'github-login', hostname: githubHostname }
  }
  if (decision === 'accept') return { action: 'retry' }
  if (decision === 'secondary') return { action: 'continue' }
  return { action: 'cancel' }
}

export async function showNativeWorktreeDeleteError(
  parent: BrowserWindow | undefined,
  response: Extract<BrowserShellDeleteWorktreeResponse, { success: false }>,
  options: { label?: string | null; allowRetry?: boolean } = {},
): Promise<WorktreeDeleteErrorDecision> {
  const label = options.label?.trim().replace(/\s+/g, ' ')
  const error = response.error?.trim() || 'Radius could not delete this worktree.'
  const allowRetry = options.allowRetry === true && response.errorType !== 'not-managed'
  const decision = await showWorktreeNativeDialogDecision(parent, {
    title: 'Unable to delete worktree',
    detail: label
      ? `Radius could not delete "${label}". Its files on disk were preserved.`
      : 'Radius could not delete this worktree. Its files on disk were preserved.',
    technicalDetails: error,
    technicalDetailsInitiallyExpanded: true,
    technicalDetailsCopyLabel: 'Copy error',
    dialogStyle: 'settings-modal',
    presentationScope: 'window',
    acceptsReturnKey: true,
    trapsFocus: true,
    dismissesOnOutsideClick: false,
    primaryLabel: allowRetry ? 'Retry' : 'OK',
    primaryKind: 'primary',
    ...(allowRetry ? { cancelLabel: 'OK' } : {}),
  })
  return allowRetry && decision === 'accept' ? 'retry' : 'dismiss'
}
