/** Product-only handlers. The fork owns operation identity, admission, native
 * activity protection, cancellation ordering, checkpoint storage and wake-up. */
export interface HostProductLifecycleHandlers {
  prepare(options: { signal: AbortSignal; maximumBytes: number }): Uint8Array | null | Promise<Uint8Array | null>
  abort(): void | Promise<void>
  restore(checkpoint: Uint8Array): void | Promise<void>
}

/** Functions and bytes cross contextBridge; an AbortSignal never does. */
export interface HostProductLifecyclePort {
  install(handlers: {
    prepare(options: { maximumBytes: number; onAbort(listener: () => void): () => void }): Promise<Uint8Array | null>
    abort(): void | Promise<void>
    restore(checkpoint: Uint8Array): void | Promise<void>
  }): void
}
