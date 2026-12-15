import type {
  BrowserShellChatConversationIndexEntry,
  BrowserShellChatConversationWorkspaceKind,
} from '@shared/chat/history-contracts'

import type {
  BrowserShellChatConversation,
  BrowserShellChatTabExtras,
  ProjectRecord,
} from '../context/chat-conversations-state'
import type { BrowserShellChatHostState } from './browser-shell-chat-host-state'
import {
  getProjectForConversation,
  projectPathFromScopeId,
} from '../lib/chat-project-domain'
import {
  persistenceRootForConversation,
} from '../lib/conversation-persistence-root'

/** An immutable checkpoint may outlive the durable metadata it observed.
 * Keep semantic metadata authority separate from runtime choice and activity.
 * The store retains only these bounded signatures, never the checkpoint graph. */
export const restoredChatMetadata = new WeakMap<BrowserShellChatHostState, {
  profileId: string
  signatures: ReadonlyMap<string, string>
  /** Decoding alone does not establish that durable metadata was refreshed. */
  prepared: boolean
  /** A live read imports only these IDs, not unrelated local edits. */
  merge?: boolean
}>()

export function chatMetadataSignature(entry: BrowserShellChatConversationIndexEntry, profileId: string): string {
  return JSON.stringify([entry.scopeId, entry.sessionId, entry.persistenceRootPath, entry.label,
    entry.workspaceKind, entry.projectId, entry.projectPath, entry.projectLabel, entry.profileId ?? profileId])
}

export function markRestoredChatMetadata(state: BrowserShellChatHostState, profileId: string, prepared = false): void {
  restoredChatMetadata.set(state, { profileId, prepared, signatures: new Map(buildChatConversationIndexEntries(state, state.tabExtrasById)
    .map(entry => [entry.conversationId, chatMetadataSignature(entry, profileId)])) })
}

export function markImportedChatMetadata(state: BrowserShellChatHostState, profileId: string,
  entries: readonly BrowserShellChatConversationIndexEntry[]): void {
  restoredChatMetadata.set(state, { profileId, prepared: false, merge: true,
    signatures: new Map(entries.map(entry => [entry.conversationId, chatMetadataSignature(entry, profileId)])) })
}

function nonEmptyString(value: string | null | undefined): string | undefined {
  const normalized = value?.trim()
  return normalized || undefined
}

function scopeWorkspaceKind(scopeId: string): BrowserShellChatConversationWorkspaceKind {
  if (scopeId.startsWith('scope:project:')) return 'project'
  if (scopeId.startsWith('no-project:')) return 'no-project'
  return 'unknown'
}

function workspaceKindForConversation(
  scopeId: string,
  conversation: BrowserShellChatConversation,
  project: ProjectRecord | null,
): BrowserShellChatConversationWorkspaceKind {
  if (project || conversation.workspace?.kind === 'project') return 'project'
  if (conversation.workspace?.kind === 'scratch') return 'scratch'
  return scopeWorkspaceKind(scopeId)
}

function buildEntry(
  scopeId: string,
  conversation: BrowserShellChatConversation,
  projectsById: Record<string, ProjectRecord>,
  extrasByConversationId: ReadonlyMap<string, BrowserShellChatTabExtras>,
): BrowserShellChatConversationIndexEntry | null {
  const project = getProjectForConversation(conversation, projectsById)
  const extras = extrasByConversationId.get(conversation.id)
  const projectPath = project?.rootPath ?? (
    conversation.workspace?.kind === 'project'
      ? conversation.workspace.cwdPath
      : nonEmptyString(extras?.projectPath) ?? projectPathFromScopeId(scopeId) ?? undefined
  )
  const persistenceRootPath = persistenceRootForConversation(
    conversation,
    project,
    extras?.persistenceRootPath,
  ) ?? projectPath ?? scopeId
  const createdAt = conversation.createdAt || conversation.lastUsedAt || Date.now()
  const lastUsedAt = conversation.lastUsedAt || createdAt
  const lastMessageAt = conversation.lastMessageAt
  const updatedAt = Math.max(lastMessageAt ?? 0, lastUsedAt, createdAt)
  const projectId = project?.id ?? conversation.projectId
  const projectLabel = project?.label ?? nonEmptyString(extras?.projectLabel)
  const profileId = nonEmptyString(extras?.profileId)

  return {
    conversationId: conversation.id,
    sessionId: conversation.id,
    scopeId,
    persistenceRootPath,
    label: conversation.label,
    createdAt,
    updatedAt,
    lastUsedAt,
    ...(lastMessageAt ? { lastMessageAt } : {}),
    workspaceKind: workspaceKindForConversation(scopeId, conversation, project),
    ...(projectId ? { projectId } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(projectLabel ? { projectLabel } : {}),
    ...(profileId ? { profileId } : {}),
  }
}

export function buildChatConversationIndexEntries(
  state: Pick<
    BrowserShellChatHostState,
    'conversationsByScopeId' | 'conversationHistoryByScopeId' | 'projectsById'
    | 'runtimeByConversationId' | 'runtimeStatusByConversationId'
  >,
  tabExtrasById: Record<number, BrowserShellChatTabExtras | undefined>,
): BrowserShellChatConversationIndexEntry[] {
  // Preserve Object.values/find's first-binding order, but scan tab extras
  // once per publication, not once per open/history conversation.
  const extrasByConversationId = new Map<string, BrowserShellChatTabExtras>()
  for (const extras of Object.values(tabExtrasById)) {
    const id = extras?.activeConversationId
    if (extras && typeof id === 'string' && !extrasByConversationId.has(id)) extrasByConversationId.set(id, extras)
  }
  const byConversationId = new Map<string, BrowserShellChatConversationIndexEntry>()
  const addBucket = (scopeId: string, conversations: readonly BrowserShellChatConversation[] | undefined) => {
    for (const conversation of conversations ?? []) {
      const entry = buildEntry(scopeId, conversation, state.projectsById, extrasByConversationId)
      if (!entry) continue
      const existing = byConversationId.get(entry.conversationId)
      if (!existing || entry.updatedAt >= existing.updatedAt) {
        const { model, provider, credentialSource, intelligenceLevel, speed } =
          state.runtimeByConversationId[entry.conversationId] ?? {}
        if (model) {
          entry.runtime = {
            selection: { model, provider, credentialSource, intelligenceLevel, speed },
            status: state.runtimeStatusByConversationId[entry.conversationId] ?? 'inheriting',
          }
        }
        byConversationId.set(entry.conversationId, entry)
      }
    }
  }

  for (const [scopeId, conversations] of Object.entries(state.conversationsByScopeId)) {
    addBucket(scopeId, conversations)
  }
  for (const [scopeId, conversations] of Object.entries(state.conversationHistoryByScopeId)) {
    addBucket(scopeId, conversations)
  }

  return Array.from(byConversationId.values())
}
