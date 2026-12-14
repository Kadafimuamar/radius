import type { LocalGroupTitleRequest } from '@shared/tabs/group-metadata-contracts'

export interface LocalGroupTitleProviderPort {
  onRequest(listener: (request: LocalGroupTitleRequest) => void): () => void
  onCancel(listener: (id: string) => void): () => void
  respond(id: string, title: string | null): void
}

/** Optional inference provider, not a browser-state owner. Loaded with the
 * document session; UI mounting/unmounting neither starts nor stops naming. */
export function startLocalGroupTitleProvider(port: LocalGroupTitleProviderPort,
  generate = async (tabs: LocalGroupTitleRequest['tabs'], signal: AbortSignal) =>
    (await import('../features/tabs/groups/automatic-group-title')).generateLocalGroupTitle(tabs, signal),
): () => void {
  const pending = new Map<string, AbortController>()
  let disposed = false
  // Cancellation requests cooperation; an inference provider may still be
  // importing, cleaning up or finishing native work. Keep its slot until the
  // promise settles so rapid group changes cannot start unbounded producers.
  const cancel = (id: string) => { pending.get(id)?.abort() }
  const offRequest = port.onRequest(request => {
    if (disposed || !request || typeof request.requestId !== 'string'
      || pending.has(request.requestId) || !Array.isArray(request.tabs) || request.tabs.length > 8
      || request.tabs.some(tab => typeof tab?.title !== 'string' || tab.title.length > 120
        || typeof tab.hostname !== 'string' || tab.hostname.length > 253)) return
    if (pending.size >= 2) { port.respond(request.requestId, null); return }
    const controller = new AbortController()
    pending.set(request.requestId, controller)
    void (async () => {
      try {
        let title: string | null = null
        try { title = await generate(request.tabs, controller.signal) } catch { /* Optional inference may fail. */ }
        if (!disposed && !controller.signal.aborted) port.respond(request.requestId, title)
      } finally {
        if (pending.get(request.requestId) === controller) pending.delete(request.requestId)
      }
    })().catch(() => { console.warn('[group-title] response delivery failed') })
  })
  const offCancel = port.onCancel(cancel)
  return () => {
    if (disposed) return
    disposed = true
    offRequest(); offCancel()
    for (const id of pending.keys()) cancel(id)
  }
}
