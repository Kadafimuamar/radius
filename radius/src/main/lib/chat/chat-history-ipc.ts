import { BrowserWindow, ipcMain } from 'electron'
import { getProfileWindowManager } from '@main/features/profiles/window-manager/profile-window-manager'
import { CHAT_CONVERSATIONS_UPSERT_CHANNEL, CHAT_CONVERSATION_LOOKUP_CHANNEL,
  CHAT_HISTORY_LOAD_CHANNEL, CHAT_HISTORY_SAVE_CHANNEL,
  type ChatConversationsUpsertRequest, type ChatHistoryLoadRequest, type ChatHistorySaveRequest,
  type ChatConversationLookupRequest } from '@shared/chat/history-contracts'
import type { ChatStorage } from './chat-storage-contracts'

export async function lookupProfileConversation(
  storage: Pick<ChatStorage, 'lookupConversation'>,
  conversationId: string,
  profileId: string,
) {
  const entry = await storage.lookupConversation(conversationId)
  if (!entry || (entry.profileId && entry.profileId !== profileId)) return null
  if (!entry.profileId && entry.scopeId.startsWith('no-project:')
    && !entry.scopeId.startsWith(`no-project:${profileId}:`)) return null
  return entry
}

/** Register inexpensive routes; storage work starts only when dispatched. */
export function registerChatStorageHistoryHandlers(storage: Pick<ChatStorage,
  'loadHistory' | 'saveHistory' | 'upsertConversations' | 'lookupConversation'>,
onConversationIndexChanged: () => void = () => {}): void {
  ipcMain.handle(CHAT_CONVERSATION_LOOKUP_CHANNEL, async (event, request: ChatConversationLookupRequest) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    const profileId = window && getProfileWindowManager().getWindowProfileId(window.id)
    if (!profileId || typeof request?.conversationId !== 'string') return null
    const entry = await lookupProfileConversation(storage, request.conversationId, profileId)
    // The asynchronous query cannot carry a prior profile's entry across a
    // window/profile handoff.
    if (!window || window.isDestroyed() || event.sender.isDestroyed()
      || getProfileWindowManager().getWindowProfileId(window.id) !== profileId) return null
    return entry
  })
  ipcMain.handle(CHAT_HISTORY_LOAD_CHANNEL, (_event, request: ChatHistoryLoadRequest) => storage.loadHistory(request))
  ipcMain.handle(CHAT_HISTORY_SAVE_CHANNEL, async (_event, request: ChatHistorySaveRequest) => {
    await storage.saveHistory(request)
    onConversationIndexChanged()
  })
  ipcMain.handle(CHAT_CONVERSATIONS_UPSERT_CHANNEL, async (_event, request: ChatConversationsUpsertRequest) => {
    await storage.upsertConversations(request)
    onConversationIndexChanged()
    return { ok: true }
  })
}
