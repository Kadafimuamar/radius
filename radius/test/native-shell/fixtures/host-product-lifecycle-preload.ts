import { contextBridge } from 'electron'
import { createHostProductLifecyclePort } from '../../../src/preload/lib/host-product-lifecycle'
import type { HostProductLifecycleHandlers } from '../../../src/shared/browser-runtime/host-product-lifecycle'

// Only the native protocol endpoint is controlled. Transport crosses the real
// sandboxed contextBridge in both directions with the production adapters.
let handlers: HostProductLifecycleHandlers | undefined
let controller: AbortController | undefined
contextBridge.exposeInMainWorld('lifecyclePort', createHostProductLifecyclePort({
  isRestorableHostRecovery: false,
  setRestorableHostLifecycleHandlers(value) {
    if (handlers) throw new Error('Duplicate lifecycle installation')
    handlers = value
  },
}))
contextBridge.exposeInMainWorld('lifecycleDriver', {
  async prepare(early: boolean) {
    if (!handlers) throw new Error('Lifecycle not installed')
    controller = new AbortController()
    if (early) controller.abort()
    const bytes = await handlers.prepare({ signal: controller.signal, maximumBytes: 4194304 })
    if (bytes !== null && !(bytes instanceof Uint8Array)) throw new Error('Checkpoint lost its native byte type')
    return bytes === null ? null : Array.from(bytes)
  },
  cancel() { controller?.abort() },
  abort() { return handlers!.abort() },
  restore() { return handlers!.restore(new Uint8Array([7, 0, 255])) },
  isolatedWorld() { return process.contextIsolated && process.sandboxed },
})
