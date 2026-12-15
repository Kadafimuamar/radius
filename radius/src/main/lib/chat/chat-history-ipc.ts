import { BrowserWindow, ipcMain } from 'electron'
import { getProfileWindowManager } from '@main/features/profiles/window-manager/profile-window-manager'
import { CHAT_CONVERSATIONS_UPSERT_CHANNEL, CHAT_CONVERSATION_LOOKUP_CHANNEL, CHAT_CONVERSATIONS_LOOKUP_CHANNEL,
  parseChatConversationsLookupRequest,
  CHAT_HISTORY_LOAD_CHANNEL, CHAT_HISTORY_SAVE_CHANNEL,
  type ChatConversationsUpsertRequest, type ChatHistoryLoadRequest, type ChatHistorySaveRequest,
  type ChatConversationLookupRequest } from '@shared/chat/history-contracts'
import type { ChatStorage } from './chat-storage-contracts'

/** Register inexpensive routes; storage work starts only when dispatched. */
export function registerChatStorageHistoryHandlers(storage: Pick<ChatStorage,
  'loadHistory' | 'saveHistory' | 'upsertConversations' | 'lookupConversation' | 'lookupConversations'>,
onConversationIndexChanged: () => void = () => {}): void {
  ipcMain.handle(CHAT_CONVERSATIONS_LOOKUP_CHANNEL, async (event, value: unknown) => {
    const request = parseChatConversationsLookupRequest(value)
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window || window.isDestroyed() || event.sender.isDestroyed()
      || getProfileWindowManager().getWindowProfileId(window.id) !== request.profileId) return null
    const entries = await storage.lookupConversations(request)
    // null is not an empty snapshot: restore must decline on a changed owner.
    if (window.isDestroyed() || event.sender.isDestroyed()
      || BrowserWindow.fromWebContents(event.sender) !== window
      || getProfileWindowManager().getWindowProfileId(window.id) !== request.profileId) return null
    return entries
  })
  ipcMain.handle(CHAT_CONVERSATION_LOOKUP_CHANNEL, async (event, request: ChatConversationLookupRequest) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    const profileId = window && getProfileWindowManager().getWindowProfileId(window.id)
    if (!profileId || typeof request?.conversationId !== 'string') return null
    const entry = await storage.lookupConversation(request.conversationId)
    // The asynchronous query cannot carry a prior profile's entry across a
    // window/profile handoff.
    if (!window || window.isDestroyed() || event.sender.isDestroyed()
      || getProfileWindowManager().getWindowProfileId(window.id) !== profileId) return null
    if (!entry || (entry.profileId && entry.profileId !== profileId)) return null
    if (!entry.profileId && entry.scopeId.startsWith('no-project:')
      && !entry.scopeId.startsWith(`no-project:${profileId}:`)) return null
    return entry
  })
  ipcMain.handle(CHAT_HISTORY_LOAD_CHANNEL, (_event, request: ChatHistoryLoadRequest) => storage.loadHistory(request))
  ipcMain.handle(CHAT_HISTORY_SAVE_CHANNEL, async (_event, request: ChatHistorySaveRequest) => {
    await storage.saveHistory(request)
    onConversationIndexChanged()
  })
  ipcMain.handle(CHAT_CONVERSATIONS_UPSERT_CHANNEL, async (event, request: ChatConversationsUpsertRequest) => {
    if (request.cachedMetadata) {
      const window = BrowserWindow.fromWebContents(event.sender)
      if (!window || window.isDestroyed() || event.sender.isDestroyed() || !request.cachedMetadataProfileId
        || getProfileWindowManager().getWindowProfileId(window.id) !== request.cachedMetadataProfileId) {
        throw new Error('Cached conversation metadata profile ownership changed')
      }
    }
    await storage.upsertConversations(request)
    onConversationIndexChanged()
    return { ok: true }
  })
}
