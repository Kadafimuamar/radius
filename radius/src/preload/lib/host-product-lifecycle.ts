import type { HostProductLifecycleHandlers, HostProductLifecyclePort } from '@shared/browser-runtime/host-product-lifecycle'

/** Structural type for the paired fork API, until the published dependency
 * includes it. Installing callbacks alone never registers a host for eviction. */
export interface RestorableHostFrame {
  setRestorableHostLifecycleHandlers(handlers: HostProductLifecycleHandlers): void
}

export function createHostProductLifecyclePort(frame: RestorableHostFrame): HostProductLifecyclePort {
  return {
    install(handlers) {
      if (!handlers || [handlers.prepare, handlers.abort, handlers.restore].some(value => typeof value !== 'function')) {
        throw new TypeError('All product lifecycle handlers are required.')
      }
      if (typeof frame.setRestorableHostLifecycleHandlers !== 'function') {
        throw new Error('Product lifecycle requires the paired Electron restorable-host API.')
      }
      // The fork enforces one installation per document and serializes prepare,
      // abort and restore. Do not add a second application operation state machine.
      frame.setRestorableHostLifecycleHandlers({
        async prepare({ signal, maximumBytes }) {
          const subscriptions = new Set<() => void>()
          let settled = false
          try {
            return await handlers.prepare({ maximumBytes, onAbort(listener) {
              if (settled) throw new Error('Product preparation has already settled.')
              if (typeof listener !== 'function') throw new TypeError('An abort listener is required.')
              if (signal.aborted) { listener(); return () => {} }
              const receive = () => listener()
              const unsubscribe = () => {
                signal.removeEventListener('abort', receive)
                subscriptions.delete(unsubscribe)
              }
              subscriptions.add(unsubscribe)
              signal.addEventListener('abort', receive, { once: true })
              return unsubscribe
            } })
          } finally {
            settled = true
            for (const unsubscribe of subscriptions) unsubscribe()
          }
        },
        abort: () => handlers.abort(),
        restore: checkpoint => handlers.restore(checkpoint),
      })
    },
  }
}
