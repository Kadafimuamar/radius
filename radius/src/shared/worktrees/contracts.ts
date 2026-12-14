export const WORKTREE_CREATE_CHANNEL = 'browser-shell:worktrees:create'
export const WORKTREE_CREATE_WITH_DIALOG_CHANNEL = 'browser-shell:worktrees:create-with-dialog'
export const WORKTREE_LIST_CHANNEL = 'browser-shell:worktrees:list'
export const WORKTREE_RENAME_CHANNEL = 'browser-shell:worktrees:rename'
export const WORKTREE_DELETE_WITH_CONFIRMATION_CHANNEL = 'browser-shell:worktrees:delete-with-confirmation'
export const WORKTREE_CREATION_PREPARED_EVENT = 'browser-shell:worktrees:creation-prepared'
export const WORKTREE_CLOSE_TABS_EVENT = 'browser-shell:worktrees:close-tabs'
export const WORKTREE_CLOSE_TABS_RESULT_CHANNEL = 'browser-shell:worktrees:close-tabs-result'
export const WORKTREE_GET_SETUP_CHANNEL = 'browser-shell:worktrees:get-setup'
export const WORKTREE_RUN_SETUP_CHANNEL = 'browser-shell:worktrees:run-setup'
export const WORKTREE_SHOW_FAILURE_CHANNEL = 'browser-shell:worktrees:show-failure'

export type BrowserShellWorktreeFailureDialogRequest = { label: string; error: string }
export type BrowserShellWorktreeFailureDialogAction = 'retry' | 'close-group' | 'dismiss'

export type BrowserShellWorkspaceKind = 'project' | 'worktree'

export interface WorktreeTabScope {
  workspaceId: string
  rootPath: string
}

export interface WorktreeCloseTabsRequest extends WorktreeTabScope {
  operationId: string
  tabIds: number[]
}

export interface WorktreeCloseTabsResult {
  operationId: string
  error?: string
}

export type BrowserShellWorktreeStatus = 'ready' | 'creating' | 'failed' | 'deleting'

export type BrowserShellWorktreeSetupStatus =
  | 'not-configured'
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'interrupted'

export type BrowserShellWorktreeStartingState = 'head' | 'working-tree'

export type BrowserShellWorktreeCreationDebugScenario =
  | 'normal'
  | 'slow-success'
  | 'fail-before-prepared'
  | 'fail-after-prepared'
  | 'fail-after-checkout'
  | 'fail-setup'

export type BrowserShellCreateWorktreeErrorType =
  | 'cancelled'
  | 'invalid-label'
  | 'duplicate-label'
  | 'invalid-source'
  | 'not-git-repository'
  | 'invalid-starting-ref'
  | 'path-conflict'
  | 'remote-sync-failed'
  | 'git-command-failed'

export type BrowserShellRenameWorktreeErrorType =
  | 'invalid-label'
  | 'duplicate-label'
  | 'not-found'
  | 'not-managed'
  | 'not-ready'

/**
 * Lifecycle intent for a managed worktree.
 *
 * - `user`: explicitly created and saved by the user ("permanent" worktree).
 *   Never auto-deleted; only removed through an explicit delete action.
 * - `session`: ephemeral scratch created for a specific agent/session. Eligible
 *   for bounded auto-cleanup once it is no longer in use.
 */
export type BrowserShellWorktreeOrigin = 'user' | 'session'

export interface BrowserShellWorkspaceRecord {
  id: string
  kind: BrowserShellWorkspaceKind
  rootPath: string
  label: string
  createdAt: number
  lastUsedAt: number
  updatedAt: number
  sourceProjectId?: string
  sourceProjectPath?: string
  worktree?: {
    path: string
    gitRoot: string
    branch?: string | null
    startingRef?: string | null
    startingState?: BrowserShellWorktreeStartingState
    managedBy: 'radius'
    createdBy: 'radius'
    origin?: BrowserShellWorktreeOrigin
    ownerId?: string
    status: BrowserShellWorktreeStatus
    deletionRequestedAt?: number
    errorMessage?: string | null
    lastErrorAt?: number | null
    setup?: {
      status: BrowserShellWorktreeSetupStatus
      settingsRevision?: string
      startedAt?: number | null
      completedAt?: number | null
      exitCode?: number | null
      error?: string | null
      output?: string
    }
  }
}

export interface BrowserShellCreateWorktreeRequest {
  requestId?: string
  /** Development-only fault injection used by the worktree creation lab. */
  debugScenario?: BrowserShellWorktreeCreationDebugScenario
  sourceProjectPath: string
  label: string
  startingRef?: string | null
  autoLabel?: boolean
  startingState?: BrowserShellWorktreeStartingState
  origin?: BrowserShellWorktreeOrigin
  ownerId?: string | null
  protectedRootPaths?: string[]
  showErrorDialog?: boolean
  suppressErrorDialogTypes?: BrowserShellCreateWorktreeErrorType[]
}

export interface BrowserShellWorktreeCreationPreparedPayload {
  requestId: string
  workspace: BrowserShellWorkspaceRecord
}

export interface BrowserShellCreateWorktreeWithDialogRequest
  extends Omit<BrowserShellCreateWorktreeRequest, 'label' | 'autoLabel'> {
  defaultLabel: string
}

export type BrowserShellCreateWorktreeResponse =
  | {
      success: true
      workspace: BrowserShellWorkspaceRecord
    }
  | {
      success: false
      error: string
      errorType: BrowserShellCreateWorktreeErrorType
      remote?: string
      remoteHttpsHostname?: string | null
      requestedRef?: string | null
      localFallbackRef?: string | null
    }

export type BrowserShellCreateWorktreeWithDialogResponse =
  BrowserShellCreateWorktreeResponse

export interface BrowserShellDeleteWorktreeRequest {
  workspaceId?: string | null
  rootPath?: string | null
  worktreePath?: string | null
}

export interface BrowserShellRenameWorktreeRequest extends BrowserShellDeleteWorktreeRequest {
  label: string
}

export type BrowserShellRenameWorktreeResponse =
  | {
      success: true
      workspace: BrowserShellWorkspaceRecord
    }
  | {
      success: false
      error: string
      errorType: BrowserShellRenameWorktreeErrorType
    }

export interface BrowserShellDeleteWorktreeWithConfirmationRequest extends BrowserShellDeleteWorktreeRequest {
  label?: string | null
}

export type BrowserShellDeleteWorktreeResponse =
  | {
      success: true
      workspaceId: string
    }
  | {
      success: false
      error: string
      errorType: 'not-found' | 'not-managed' | 'git-command-failed' | 'activity-shutdown-failed'
    }

export type BrowserShellDeleteWorktreeWithConfirmationResponse =
  | BrowserShellDeleteWorktreeResponse
  | {
      success: false
      error: string
      errorType: 'cancelled'
    }

export type BrowserShellListWorktreesResponse = {
  success: true
  worktrees: BrowserShellWorkspaceRecord[]
}

export interface BrowserShellWorktreeSetupRequest extends BrowserShellDeleteWorktreeRequest {
  /** Development-only fault injection used by the worktree creation lab. */
  debugForceFailure?: boolean
  automationContext?: {
    groupId?: string
    tabId?: string
    windowId?: string
  }
}

export interface BrowserShellWorktreeSetupSnapshot {
  workspaceId: string
  projectPath: string
  status: BrowserShellWorktreeSetupStatus
  startedAt?: number | null
  completedAt?: number | null
  exitCode?: number | null
  error?: string | null
  output: string
}

export type BrowserShellWorktreeSetupResponse =
  | { success: true; snapshot: BrowserShellWorktreeSetupSnapshot }
  | { success: false; error: string }
