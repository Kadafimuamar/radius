import type { HostProductLifecycleHandlers, HostProductLifecyclePort } from '@shared/browser-runtime/host-product-lifecycle'

/** Preserve the normal product AbortSignal contract in this context, without
 * trying to clone DOM signal state or prototypes across an isolated preload. */
export function installHostProductLifecycle(port: HostProductLifecyclePort, handlers: HostProductLifecycleHandlers): void {
  port.install({
    async prepare({ maximumBytes, onAbort }) {
      const controller = new AbortController()
      const unsubscribe = onAbort(() => controller.abort())
      try { return await handlers.prepare({ signal: controller.signal, maximumBytes }) }
      finally { unsubscribe() }
    },
    abort: () => handlers.abort(),
    restore: checkpoint => handlers.restore(checkpoint),
  })
}
