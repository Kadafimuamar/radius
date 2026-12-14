import type { ChatConversationOpenFromHistoryRequest } from '@shared/chat/history-contracts'

const DEFAULT_MAX_PENDING_HISTORY_OPENS = 32

export type OpenChatFromHistoryCallback = (request: ChatConversationOpenFromHistoryRequest) => void

/**
 * Holds open-from-history requests that arrive before the renderer subscribes.
 *
 * Policy while no subscriber exists:
 * - Repeated requests for one conversation collapse to a single entry. The
 *   newest payload wins and moves to the end, so delivery order still matches
 *   the order in which conversations were last asked for.
 * - Past `maxPending` distinct conversations, the oldest are dropped. Each
 *   open focuses its conversation, so the newest requests decide what the
 *   user sees.
 *
 * Retained requests are delivered once, to the first subscriber, in order.
 */
export function createPendingOpenChatFromHistoryQueue(
  maxPending = DEFAULT_MAX_PENDING_HISTORY_OPENS,
): {
  receive: (request: ChatConversationOpenFromHistoryRequest | null | undefined) => void
  subscribe: (callback: OpenChatFromHistoryCallback) => () => void
} {
  const callbacks = new Set<OpenChatFromHistoryCallback>()
  const pendingRequests: ChatConversationOpenFromHistoryRequest[] = []
  const pendingLimit = Math.max(1, Math.floor(maxPending))

  return {
    receive: (request) => {
      if (!request?.conversationId) return
      if (callbacks.size === 0) {
        const duplicateIndex = pendingRequests.findIndex(
          (pending) => pending.conversationId === request.conversationId,
        )
        if (duplicateIndex !== -1) pendingRequests.splice(duplicateIndex, 1)
        pendingRequests.push(request)
        if (pendingRequests.length > pendingLimit) pendingRequests.shift()
        return
      }
      for (const callback of callbacks) callback(request)
    },
    subscribe: (callback) => {
      callbacks.add(callback)
      const pending = pendingRequests.splice(0)
      for (const request of pending) callback(request)
      return () => {
        callbacks.delete(callback)
      }
    },
  }
}
