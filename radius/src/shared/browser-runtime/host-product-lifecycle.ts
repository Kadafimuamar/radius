/** Product-only handlers. The fork owns operation identity, admission, native
 * activity protection, cancellation ordering, checkpoint storage and wake-up. */
export interface HostCheckpointScope {
  windowId: number
  profileId: string
  spaceId: string
  partition: string
  private: boolean
}

export interface HostProductLifecycleHandlers {
  prepare(options: { signal: AbortSignal; maximumBytes: number }): Uint8Array | null | Promise<Uint8Array | null>
  abort(): void | Promise<void>
  restore(checkpoint: Uint8Array): void | Promise<void>
}

/** Functions and bytes cross contextBridge; an AbortSignal never does. */
export interface HostProductLifecyclePort {
  /** Native document startup reason, not readiness or eviction permission. */
  readonly isRecovery: boolean
  install(handlers: {
    prepare(options: { maximumBytes: number; onAbort(listener: () => void): () => void }): Promise<Uint8Array | null>
    abort(): void | Promise<void>
    restore(checkpoint: Uint8Array): void | Promise<void>
  }): void
}
