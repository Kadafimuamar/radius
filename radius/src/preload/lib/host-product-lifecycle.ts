import type { HostProductLifecycleHandlers, HostProductLifecyclePort } from '@shared/browser-runtime/host-product-lifecycle'

/** Structural type for the paired fork API, until the published dependency
 * includes it. Installing callbacks alone never registers a host for eviction. */
export interface RestorableHostFrame {
  readonly isRestorableHostRecovery: boolean
  setRestorableHostLifecycleHandlers(handlers: HostProductLifecycleHandlers): void
}

export function createHostProductLifecyclePort(frame: RestorableHostFrame): HostProductLifecyclePort {
  type ProductHandlers = Parameters<HostProductLifecyclePort['install']>[0]
  const isRecovery = frame.isRestorableHostRecovery
  const supported = typeof frame.setRestorableHostLifecycleHandlers === 'function' && typeof isRecovery === 'boolean'
  let handlers: ProductHandlers | undefined
  let installed: ((handlers: ProductHandlers) => void) | undefined
  let installation: Promise<ProductHandlers> | undefined
  // The native restore message may arrive before the renderer bundle evaluates.
  // Register in preload, leaving all operation sequencing/bounds in the fork.
  // This is one installation barrier, not another lifecycle or request queue.
  if (supported) {
    frame.setRestorableHostLifecycleHandlers({
      async prepare({ signal, maximumBytes }) {
        const product = handlers
        if (!product) return null
        const subscriptions = new Set<() => void>()
        let settled = false
        try {
          return await product.prepare({ maximumBytes, onAbort(listener) {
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
      abort: () => handlers?.abort(),
      restore(checkpoint) {
        if (handlers) return handlers.restore(checkpoint)
        // Ordinary startup allocates no pending restore promise.
        installation ??= new Promise<ProductHandlers>(resolve => { installed = resolve })
        return installation.then(product => product.restore(checkpoint))
      },
    })
  }
  return Object.freeze({
    isRecovery: isRecovery === true,
    install(product: ProductHandlers) {
      if (!product || [product.prepare, product.abort, product.restore].some(value => typeof value !== 'function')) {
        throw new TypeError('All product lifecycle handlers are required.')
      }
      if (!supported) {
        throw new Error('Product lifecycle requires the paired Electron restorable-host startup API.')
      }
      if (handlers) throw new Error('Product lifecycle handlers are already installed.')
      handlers = product
      installed?.(product)
    },
  })
}
