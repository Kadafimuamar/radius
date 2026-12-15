import type { HostProductLifecyclePort } from '@shared/browser-runtime/host-product-lifecycle'
import { installHostProductLifecycle } from './host-product-lifecycle'

export interface ProductCheckpointOwner {
  /** Resolve only after the product's writers/consumers have been installed. */
  start(signal: AbortSignal): void | Promise<void>
  /** Stop producers first; false declines checkpointing without losing state. */
  pause(signal: AbortSignal): boolean | Promise<boolean>
  /** Must tolerate a partial or declined pause. Never replay issued commands. */
  resume(signal: AbortSignal): void | Promise<void>
  encode(maximumBytes: number): Uint8Array | null
  /** Prepare and install product state before any startup writer runs. */
  restore(checkpoint: Uint8Array, signal: AbortSignal): void | Promise<void>
}

/** Product startup/resumption barrier only. The fork still owns admission,
 * cancellation sequencing, storage, recovery, native guests and queued IPC.
 * This owner neither invents a native phase nor implements a timeout/retry. */
export function installProductCheckpointStartup(port: HostProductLifecyclePort, owner: ProductCheckpointOwner) {
  let live = true
  const lifetime = new AbortController()
  let ready = false
  let paused = false
  let starting: Promise<void> | undefined
  let resuming: Promise<void> | undefined
  let restoring = false
  let checkpointInstalled = false
  let releaseRecovery!: () => void
  let rejectRecovery!: (error: unknown) => void
  const recovery = port.isRecovery ? new Promise<void>((resolve, reject) => {
    releaseRecovery = resolve
    rejectRecovery = reject
  }) : null
  // Disposal can arrive before the entry awaits start(). Keep its rejection
  // for that await without an unhandled-rejection gap.
  void recovery?.catch(() => {})
  const requireLive = () => { if (!live) throw new Error('Product checkpoint owner is disposed.') }
  const start = (): Promise<void> => {
    requireLive()
    if (recovery) return recovery
    return starting ??= Promise.resolve().then(async () => {
      requireLive()
      await owner.start(lifetime.signal)
      requireLive()
      ready = true
    })
  }
  const resume = (): Promise<void> => {
    if (!live || !paused) return Promise.resolve()
    if (resuming) return resuming
    const pending = Promise.resolve().then(async () => {
      requireLive()
      await owner.resume(lifetime.signal)
      requireLive()
      paused = false
      ready = true
    })
    resuming = pending
    // Preserve a failed resume as paused, so it cannot authorize retirement.
    void pending.then(() => { if (resuming === pending) resuming = undefined },
      () => { if (resuming === pending) resuming = undefined })
    return pending
  }
  installHostProductLifecycle(port, {
    async prepare({ signal, maximumBytes }) {
      if (!live || !ready || paused || signal.aborted) return null
      paused = true
      ready = false
      try {
        const accepted = await owner.pause(AbortSignal.any([signal, lifetime.signal]))
        requireLive()
        if (!accepted || signal.aborted) { await resume(); return null }
        const bytes = owner.encode(maximumBytes)
        requireLive()
        if (!bytes || signal.aborted) { await resume(); return null }
        return bytes
      } catch (error) {
        // The original preparation error remains primary. A failed resume
        // leaves this owner paused and not ready; abort may explicitly retry.
        try { await resume() } catch { /* Never acknowledge this checkpoint. */ }
        throw error
      }
    },
    abort: resume,
    async restore(checkpoint) {
      requireLive()
      if (!recovery || ready || restoring) throw new Error('Unexpected product checkpoint restoration.')
      restoring = true
      // A native restore failure retains the checkpoint and permits a retry.
      // Reject that operation, not the document's one-time startup barrier:
      // a later successful native restore must still release the entry.
      try {
        if (!checkpointInstalled) {
          await owner.restore(checkpoint, lifetime.signal)
          requireLive()
          checkpointInstalled = true
        }
        // Once installation succeeded, a mount retry cannot overwrite state
        // already observed by partially started writers with old bytes again.
        await owner.start(lifetime.signal)
        requireLive()
        ready = true
        paused = false
        releaseRecovery()
      } finally { restoring = false }
    },
  })
  return {
    start,
    /** Window/document disposal already owns resource teardown. Fence every
     * pending continuation so it cannot resurrect that document's writers. */
    dispose() {
      if (!live) return
      live = false
      ready = false
      lifetime.abort()
      rejectRecovery?.(new Error('Product checkpoint owner is disposed.'))
    },
  }
}
