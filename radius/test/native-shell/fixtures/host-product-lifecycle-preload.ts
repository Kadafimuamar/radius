import { contextBridge, webFrame } from 'electron'
import { createHostProductLifecyclePort, type RestorableHostFrame } from '../../../src/preload/lib/host-product-lifecycle'
import type { HostProductLifecycleHandlers } from '../../../src/shared/browser-runtime/host-product-lifecycle'

// Register through the actual native endpoint as well as keeping the callbacks
// for controlled transport cases. These requests do not exercise retirement;
// registration must nevertheless succeed in the real sandboxed preload.
let handlers: HostProductLifecycleHandlers | undefined
let controller: AbortController | undefined
const nativeFrame = webFrame as unknown as RestorableHostFrame
contextBridge.exposeInMainWorld('lifecyclePort', createHostProductLifecyclePort({
  isRestorableHostRecovery: nativeFrame.isRestorableHostRecovery,
  setRestorableHostLifecycleHandlers(value) {
    if (handlers) throw new Error('Duplicate lifecycle installation')
    nativeFrame.setRestorableHostLifecycleHandlers(value)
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
  nativeRegistered() { return Boolean(handlers) },
})
