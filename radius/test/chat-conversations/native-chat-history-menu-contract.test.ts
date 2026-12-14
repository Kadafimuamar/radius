import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

function source(path: string): string {
  return readFileSync(join(process.cwd(), path), 'utf8')
}

const APPLICATION_MENU_SOURCE = source('src/main/lib/application-menu.ts')
const MAIN_SOURCE = source('src/main/index.ts')
const PRELOAD_SOURCE = source('src/preload/lib/browser-shell.ts')
const CHAT_TAB_ROUTING_SOURCE = source(
  'src/renderer/features/tabs/runtime/renderer-chat-tab-routing-service.ts',
)
const CHAT_HOST_SOURCE = source('src/renderer/features/chat/host/browser-shell-chat-host.tsx')
const CHAT_HOST_STORE_SOURCE = source('src/renderer/features/chat/host/renderer-chat-host-store.ts')
const CHAT_INDEX_SYNC_SOURCE = source('src/renderer/features/chat/host/chat-conversation-index-sync.ts')
const CHAT_HISTORY_MENU_GROUPS_SOURCE = source('src/main/lib/chat/chat-history-menu-groups.ts')
const CHAT_STORAGE_SERVICE_SOURCE = source('src/main/lib/chat/chat-storage-service.ts')
const CHAT_STORAGE_RUNTIME_SOURCE = source('src/main/lib/chat/chat-storage-runtime.ts')
const HISTORY_CONTRACTS_SOURCE = source('src/shared/chat/history-contracts.ts')

test('application menu exposes recent chat history from durable metadata only', () => {
  assert.match(APPLICATION_MENU_SOURCE, /label:\s*'History'/)
  assert.match(APPLICATION_MENU_SOURCE, /listRecentChats/)
  assert.match(APPLICATION_MENU_SOURCE, /openRecentChat/)
  assert.match(APPLICATION_MENU_SOURCE, /label:\s*'Recent Chats'/)
  assert.match(APPLICATION_MENU_SOURCE, /label:\s*'See More'/)
  assert.match(APPLICATION_MENU_SOURCE, /slice\(0,\s*RECENT_CHAT_MENU_LIMIT\)/)
  assert.match(APPLICATION_MENU_SOURCE, /groupChatHistoryEntriesByCreatedDate\(recentChats\)/)
  assert.match(APPLICATION_MENU_SOURCE, /dateMenuLabel\(dayTimestamp\)/)
  assert.doesNotMatch(APPLICATION_MENU_SOURCE, /dateMenuLabel\(entry\.updatedAt\)/)
  assert.match(CHAT_HISTORY_MENU_GROUPS_SOURCE, /localDayTimestamp\(entry\.createdAt\)/)
  assert.match(CHAT_HISTORY_MENU_GROUPS_SOURCE, /sort\(\(left, right\) => right\.dayTimestamp - left\.dayTimestamp\)/)
})

test('native chat menu uses the asynchronous shared SQLite worker and a synchronous presentation cache', () => {
  assert.match(MAIN_SOURCE, /createRecentChatMenuCache\(\(\) => chatStorage\.listRecent\(45\), refreshApplicationMenu/)
  assert.match(MAIN_SOURCE, /listRecentChats:\s*recentChatMenu\.get/)
  assert.match(MAIN_SOURCE, /openRecentChat:\s*openRecentChatFromApplicationMenu/)
  assert.match(MAIN_SOURCE, /CHAT_CONVERSATION_OPEN_FROM_HISTORY_EVENT/)
  assert.match(MAIN_SOURCE, /sendOpenChatFromHistory/)
  assert.doesNotMatch(MAIN_SOURCE, /openAgentChatDatabase|new SqliteChatConversationIndexStore|new SqliteChatHistoryStore/)
  assert.match(CHAT_STORAGE_RUNTIME_SOURCE, /new Worker\(entry\)/)
  assert.match(CHAT_STORAGE_SERVICE_SOURCE, /new SqliteChatConversationIndexStore\(db\)/)
  assert.match(CHAT_STORAGE_SERVICE_SOURCE, /new SqliteChatHistoryStore\(db,\s*index\)/)
  assert.match(MAIN_SOURCE, /registerChatStorageHistoryHandlers\(chatStorage, refreshApplicationMenuDebounced\)/)
})

test('renderer publishes chat metadata and opens native history selections', () => {
  assert.match(PRELOAD_SOURCE, /upsertChatConversations/)
  assert.match(PRELOAD_SOURCE, /onOpenChatFromHistory/)
  assert.match(PRELOAD_SOURCE, /pendingOpenChatFromHistoryRequests/)
  assert.match(CHAT_TAB_ROUTING_SOURCE, /onOpenChatFromHistory/)
  assert.match(CHAT_TAB_ROUTING_SOURCE, /openOrFocusChatTab\(\{\s*chatId:\s*historyItem\.conversationId,\s*historyItem,/)
  assert.doesNotMatch(CHAT_HOST_SOURCE, /buildChatConversationIndexEntries/)
  assert.match(CHAT_HOST_STORE_SOURCE, /buildChatConversationIndexEntries/)
  assert.match(CHAT_HOST_STORE_SOURCE, /upsertChatConversations/)
  assert.match(CHAT_INDEX_SYNC_SOURCE, /conversationHistoryByScopeId/)
  assert.match(CHAT_INDEX_SYNC_SOURCE, /persistenceRootForConversation/)
})

test('chat history contract contains durable conversation metadata channels', () => {
  assert.match(HISTORY_CONTRACTS_SOURCE, /CHAT_CONVERSATIONS_UPSERT_CHANNEL/)
  assert.match(HISTORY_CONTRACTS_SOURCE, /CHAT_CONVERSATION_OPEN_FROM_HISTORY_EVENT/)
  assert.match(HISTORY_CONTRACTS_SOURCE, /BrowserShellChatConversationIndexEntry/)
  assert.match(HISTORY_CONTRACTS_SOURCE, /persistenceRootPath:\s*string/)
  assert.match(HISTORY_CONTRACTS_SOURCE, /workspaceKind:\s*BrowserShellChatConversationWorkspaceKind/)
})
