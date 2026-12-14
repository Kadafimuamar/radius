/** Keep a native click across activation of a discarded / not-yet-mounted chat. */
export type ChatInspectorOpenTarget = 'panel' | 'toggle'
const listeners = new Map<string, Set<(target: ChatInspectorOpenTarget) => void>>()
const pending = new Map<string, { expires: number; target: ChatInspectorOpenTarget }>()
export function requestChatInspectorOpen(conversationId: string, target: ChatInspectorOpenTarget = 'panel'): void {
  const current = listeners.get(conversationId)
  if (current?.size) {
    pending.delete(conversationId)
    for (const listener of current) listener(target)
  } else {
    if (pending.size >= 64) {
      const oldest = pending.keys().next().value
      if (oldest !== undefined) pending.delete(oldest)
    }
    pending.set(conversationId, { expires: Date.now() + 30_000, target })
  }
}
export function subscribeChatInspectorOpen(conversationId: string, listener: (target: ChatInspectorOpenTarget) => void): () => void {
  let current = listeners.get(conversationId)
  if (!current) { current = new Set(); listeners.set(conversationId, current) }
  current.add(listener)
  const request = pending.get(conversationId)
  if (request) {
    pending.delete(conversationId)
    if (request.expires > Date.now()) listener(request.target)
  }
  return () => { current.delete(listener); if (!current.size) listeners.delete(conversationId) }
}
