import type { ChatMessage, PersistedChatSession } from '@inspector/contracts'
import type { BrowserShellRuntimeSelection } from './contracts'

export const CHAT_HISTORY_LOAD_CHANNEL = 'browser-shell:chat-history:load'
export const CHAT_HISTORY_SAVE_CHANNEL = 'browser-shell:chat-history:save'
export const CHAT_CONVERSATIONS_UPSERT_CHANNEL = 'browser-shell:chat-conversations:upsert'
export const CHAT_CONVERSATION_LOOKUP_CHANNEL = 'browser-shell:chat-conversations:lookup'
export const CHAT_CONVERSATIONS_LOOKUP_CHANNEL = 'browser-shell:chat-conversations:lookup-many'
export const CHAT_CONVERSATION_OPEN_FROM_HISTORY_EVENT = 'browser-shell:chat-conversation:open-from-history'

export type BrowserShellChatPersistenceState = {
  updatedAt: number
}

export type BrowserShellPersistedChatSession = PersistedChatSession<
  ChatMessage,
  BrowserShellChatPersistenceState
>

export type ChatHistoryLoadRequest = {
  scopeId: string
  sessionId: string
  persistenceRootPath?: string
}

export type ChatHistorySaveRequest = ChatHistoryLoadRequest & {
  state: BrowserShellPersistedChatSession
}

export type BrowserShellChatConversationWorkspaceKind =
  | 'project'
  | 'scratch'
  | 'no-project'
  | 'unknown'

export type ConversationRuntimeStatus = 'inheriting' | 'conversation-scoped'

export type BrowserShellChatConversationRuntime = {
  selection: Pick<BrowserShellRuntimeSelection, 'model'> & Partial<
    Pick<BrowserShellRuntimeSelection, 'provider' | 'credentialSource' | 'intelligenceLevel' | 'speed'>
  >
  status: ConversationRuntimeStatus
}

export type BrowserShellChatConversationIndexEntry = {
  conversationId: string
  sessionId: string
  scopeId: string
  persistenceRootPath: string
  label: string
  preview?: string
  createdAt: number
  updatedAt: number
  lastUsedAt: number
  lastMessageAt?: number
  workspaceKind: BrowserShellChatConversationWorkspaceKind
  projectId?: string
  projectPath?: string
  projectLabel?: string
  profileId?: string
  archived?: boolean
  runtime?: BrowserShellChatConversationRuntime
  lastTurnRuntime?: BrowserShellChatConversationRuntime
}

export type ChatConversationsUpsertRequest = {
  conversations: BrowserShellChatConversationIndexEntry[]
  /** A startup snapshot may backfill data from localStorage. */
  backfillRuntime?: boolean
  /** Restored metadata is observational, not a new rename or ownership change. */
  cachedMetadata?: boolean
  cachedMetadataProfileId?: string
}

export type ChatConversationsUpsertResponse = {
  ok: boolean
}

export type ChatConversationOpenFromHistoryRequest = BrowserShellChatConversationIndexEntry

export type ChatConversationLookupRequest = { conversationId: string }

export type ChatConversationsLookupRequest = { profileId: string; conversationIds: string[] }

/** Bound restore work before crossing either IPC boundary. Reject rather than
 * truncate: a partial snapshot must never be mistaken for complete restoration. */
export function parseChatConversationsLookupRequest(value: unknown): ChatConversationsLookupRequest {
  if (!value || typeof value !== 'object') throw new Error('Invalid conversation snapshot request')
  const { profileId, conversationIds } = value as Partial<ChatConversationsLookupRequest>
  if (typeof profileId !== 'string' || !profileId.trim() || profileId.length > 1024
    || !Array.isArray(conversationIds) || conversationIds.length > 4096) {
    throw new Error('Invalid conversation snapshot request')
  }
  let units = 0
  const ids = new Set<string>()
  for (const id of conversationIds) {
    if (typeof id !== 'string' || !id || id.trim() !== id || (units += id.length) > 65536) {
      throw new Error('Invalid conversation snapshot request')
    }
    ids.add(id)
  }
  return { profileId, conversationIds: [...ids] }
}
