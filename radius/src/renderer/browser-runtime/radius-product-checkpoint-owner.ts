import type { HostCheckpointScope } from '@shared/browser-runtime/host-product-lifecycle'
import type { ProductCheckpointOwner } from './product-checkpoint-startup'
import type { NativeWindowSession } from './native-window-session'
import type { RadiusWindowBootstrap } from './radius-window-bootstrap'
import { rendererChatHostStore } from '@renderer/features/chat/host/renderer-chat-host-store'
import { rendererChatRuntimeService } from '@renderer/features/chat/host/renderer-chat-runtime-service'
import { encodeChatHostCheckpoint, restoreChatHostCheckpoint, reconcileChatHostCheckpointNativeMetadata } from '@renderer/features/chat/host/renderer-chat-host-checkpoint'
import { browserShellTabExtrasStore } from '@renderer/features/tabs/state/tab-extras-store'
import { rendererPendingOpenUrlService } from '@renderer/features/tabs/runtime/renderer-pending-open-url-service'
import { chatBrowserProjectionFromNativeSnapshot } from '@renderer/features/tabs/runtime/renderer-chat-browser-projection'

/** Radius-only state and producers. The native session keeps observing tabs;
 * stopping these owners never closes, freezes or reorders their native guests. */
export function createRadiusProductCheckpointOwner(options: {
  session: NativeWindowSession
  bootstrap(): RadiusWindowBootstrap | undefined
  readScope(): Promise<HostCheckpointScope | null>
  start(signal: AbortSignal): Promise<void>
  unmount(): void
  mount(signal: AbortSignal): Promise<void>
}): ProductCheckpointOwner {
  let scope: HostCheckpointScope | null = null
  let bootstrapPaused = false
  let presentationPaused = false
  let checkpoint: ReturnType<typeof rendererChatHostStore.tryPauseForCheckpoint> = null
  return {
    start: options.start,
    async pause(signal) {
      scope = await options.readScope()
      signal.throwIfAborted()
      if (!scope || scope.private || !options.bootstrap()?.tryPauseForCheckpoint()) return false
      bootstrapPaused = true
      signal.throwIfAborted()
      // Reserve before unmount/cleanup: either can synchronously reenter. A
      // partial failure must still remount through the explicit resume path.
      presentationPaused = true
      options.unmount()
      signal.throwIfAborted()
      if (!options.session.pauseApplicationServices()) return false
      signal.throwIfAborted()
      rendererChatRuntimeService.dispose()
      signal.throwIfAborted()
      const activity = rendererPendingOpenUrlService.getPendingActivity()
      signal.throwIfAborted()
      if (activity.queued || activity.inFlight || activity.dispatching) return false
      const prepared = rendererChatHostStore.tryPauseForCheckpoint()
      signal.throwIfAborted()
      checkpoint = prepared
      return checkpoint !== null
    },
    async resume(signal) {
      signal.throwIfAborted()
      checkpoint = null
      if (bootstrapPaused) {
        if (!options.bootstrap()?.resumeFromCheckpoint()) throw new Error('Product bootstrap could not resume.')
        bootstrapPaused = false
        signal.throwIfAborted()
      }
      if (!presentationPaused) return
      // Each owner can synchronously publish into application code (including
      // document disposal). Never let that retired lifetime restart the next
      // producer; completed pause/resume progress remains available for retry.
      options.session.resumeApplicationServices()
      signal.throwIfAborted()
      rendererChatHostStore.resumeFromCheckpoint()
      signal.throwIfAborted()
      rendererChatRuntimeService.start()
      signal.throwIfAborted()
      await options.mount(signal)
      signal.throwIfAborted()
      presentationPaused = false
    },
    encode(maximumBytes) {
      return scope && checkpoint ? encodeChatHostCheckpoint(scope, checkpoint,
        browserShellTabExtrasStore.getSnapshot(), maximumBytes) : null
    },
    async restore(bytes, signal) {
      scope = await options.readScope()
      signal.throwIfAborted()
      if (!scope || scope.private) throw new Error('This document has no authorized restorable Space scope.')
      const restoreScope = scope
      // No normal product writer has started in a recovery document. The codec
      // revalidates scope and fresh durable metadata; failed preparation leaves
      // native-owned checkpoint bytes intact and never starts the product.
      await restoreChatHostCheckpoint(bytes, restoreScope, 4 * 1024 * 1024, signal,
        { getSnapshot: rendererChatHostStore.getSnapshot,
          getNativeSnapshot: () => options.session.getNativeSnapshot(),
          installPreparedCheckpoint: (prepared, expected, extras) => {
            const native = options.session.getNativeSnapshot()
            const reconciled = reconcileChatHostCheckpointNativeMetadata(prepared, native, restoreScope)
            return rendererChatHostStore.installPreparedCheckpoint(reconciled, expected, extras,
              chatBrowserProjectionFromNativeSnapshot(native))
          },
        }, browserShellTabExtrasStore)
    },
  }
}
