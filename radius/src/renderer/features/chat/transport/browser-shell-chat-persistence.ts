import type {
  ChatMessage,
  ChatPersistence,
  ChatPersistenceContext,
  PersistedChatSession,
} from '@inspector/contracts'
import type { BrowserShellChatPersistenceState, ChatHistoryLoadRequest, BrowserShellPersistedChatSession } from '@shared/chat/history-contracts'

function rootFromContext(scopeId: string, context?: ChatPersistenceContext): string {
  return context?.persistenceRootPath?.trim() || scopeId
}

export const browserShellChatPersistence: ChatPersistence<
  ChatMessage,
  BrowserShellChatPersistenceState
> & {
  loadOpening(request: ChatHistoryLoadRequest): Promise<BrowserShellPersistedChatSession & { openingTail?: true }>
} = {
  loadOpening(request) {
    return window.browserShell.loadChatHistory({
      ...request, opening: true, persistenceRootPath: rootFromContext(request.scopeId, request),
    })
  },

  async load(
    scopeId,
    sessionId,
    context,
  ): Promise<PersistedChatSession<ChatMessage, BrowserShellChatPersistenceState>> {
    const persistenceRootPath = rootFromContext(scopeId, context)
    return window.browserShell.loadChatHistory({ scopeId, sessionId, persistenceRootPath })
  },

  async save(scopeId, sessionId, state, context): Promise<void> {
    const persistenceRootPath = rootFromContext(scopeId, context)
    const nextState = {
      messages: state.messages,
      persistence: state.persistence ?? { updatedAt: Date.now() },
    }

    await window.browserShell.saveChatHistory({ scopeId, sessionId, persistenceRootPath, state: nextState })
  },
}
