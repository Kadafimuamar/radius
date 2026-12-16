import type { ChatPageConversationSnapshot, ChatPageGitSnapshot, ChatPageProjectSnapshot } from '@shared/internal-pages/contracts/chat'
import type { useBrowserShellChatHost } from '@renderer/features/chat/host/browser-shell-chat-host'
import { getCachedProjectGitSurfaceStatus } from '@renderer/features/tabs/internal-pages/project-git-surface-state'

type ActiveChatIdentity = NonNullable<ReturnType<typeof useBrowserShellChatHost>['activeConversation']>

export function buildProjectSnapshot(
  context?: {
    identity: {
      projectPath?: string | null
      projectLabel?: string | null
      workspaceKind?: ChatPageProjectSnapshot['workspaceKind']
      workspaceId?: string | null
      sourceProjectPath?: string | null
    }
  } | null,
  extras?: {
    projectPath?: string | null
    projectLabel?: string | null
    workspaceKind?: ChatPageProjectSnapshot['workspaceKind']
    workspaceId?: string | null
    sourceProjectPath?: string | null
    worktreeStatus?: ChatPageProjectSnapshot['worktreeStatus']
    worktreeError?: string | null
    worktreeRetrying?: boolean
  },
): ChatPageProjectSnapshot {
  const identity = context?.identity
  return {
    projectPath: identity?.projectPath ?? extras?.projectPath ?? null,
    projectLabel: identity?.projectLabel ?? extras?.projectLabel ?? null,
    workspaceKind: identity?.workspaceKind ?? extras?.workspaceKind ?? null,
    workspaceId: identity?.workspaceId ?? extras?.workspaceId ?? null,
    sourceProjectPath: identity?.sourceProjectPath ?? extras?.sourceProjectPath ?? null,
    worktreeStatus: extras?.worktreeStatus ?? null,
    worktreeError: extras?.worktreeError ?? null,
    worktreeRetrying: extras?.worktreeRetrying ?? false,
  }
}

function emptyGitSnapshot(projectPath: string | null): ChatPageGitSnapshot {
  return {
    projectPath,
    currentBranch: null,
    defaultBranch: null,
    dirtyFileCount: 0,
    branches: [],
    status: projectPath ? 'loading' : 'idle',
  }
}

export function buildGitSnapshot(projectPath: string | null): ChatPageGitSnapshot {
  if (!projectPath) return emptyGitSnapshot(null)
  const cached = getCachedProjectGitSurfaceStatus(projectPath)
  if (!cached) return emptyGitSnapshot(projectPath)
  const { response, updatedAt } = cached
  if (!response.success) {
    return {
      projectPath,
      currentBranch: null,
      defaultBranch: null,
      dirtyFileCount: 0,
      branches: [],
      status: 'error',
      error: response.error,
      updatedAt,
    }
  }
  return {
    projectPath,
    currentBranch: response.currentBranch,
    defaultBranch: response.defaultBranch,
    dirtyFileCount: response.dirtyFileCount,
    branches: response.branches,
    status: 'ready',
    updatedAt,
  }
}

export function toConversationSnapshot(identity: ActiveChatIdentity): ChatPageConversationSnapshot {
  const { conversation } = identity
  return {
    id: conversation.id,
    scopeId: identity.scopeId,
    browserTabId: identity.browserTabId,
    label: conversation.label,
    createdAt: conversation.createdAt,
    lastUsedAt: conversation.lastUsedAt,
    ...(conversation.lastMessageAt ? { lastMessageAt: conversation.lastMessageAt } : {}),
    ...(conversation.projectId ? { projectId: conversation.projectId } : {}),
    ...(conversation.workspace
      ? {
          workspace: {
            kind: conversation.workspace.kind,
            ...(conversation.workspace.cwdPath ? { cwdPath: conversation.workspace.cwdPath } : {}),
            ...(conversation.workspace.kind === 'project' ? { projectId: conversation.workspace.projectId } : {}),
            ...(conversation.workspace.kind === 'scratch' ? { scratchId: conversation.workspace.scratchId } : {}),
          },
        }
      : {}),
  }
}
