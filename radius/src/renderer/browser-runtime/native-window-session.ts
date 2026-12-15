/** Cached native identity only. Product metadata and UI projections live elsewhere. */
export type NativeWindowIdentity = ReturnType<
  ElectronWebContentsNamespace['tabStripStore']['getSnapshot']
>

export interface NativeWindowSessionSnapshot {
  /** Delivery revision, distinct from Chromium's tab and layout revisions. */
  readonly revision: number
  readonly native: NativeWindowIdentity
}

export type NativeWindowSessionPort = Pick<
  ElectronWebContentsNamespace,
  | 'tabStripStore'
  | 'onCurrentWindowSnapshotChanged'
  | 'onCurrentWindowChanged'
  | 'applyTabTransactionAsync'
  | 'createActiveTab'
  | 'closeTabs'
>

type SnapshotListener = (snapshot: NativeWindowSessionSnapshot) => void
type NativeSnapshotListener = Parameters<NativeWindowSessionPort['onCurrentWindowSnapshotChanged']>[0]
type NativeChangeListener = Parameters<NativeWindowSessionPort['onCurrentWindowChanged']>[0]

/** A cached, asynchronous transport projection; no native read on attachment. */
export interface WindowSnapshotSource {
  getSnapshot(): BrowserShellElectronWebContentsCurrentWindowSnapshot
  subscribe(listener: () => void): () => void
}

/**
 * Window-lifetime client of the Electron-owned browser model. No React, DOM,
 * Radius policy, additional native queries, or local browser mutations.
 *
 * The window entry owns start/dispose. Adapters only own subscriptions. The
 * full native event channels are transitional inputs to the existing Radius
 * projection services, not a second state store or a new wire protocol.
 */
export class NativeWindowSession {
  /** Optional application content services share the document's lifetime.
   * React components own projections/subscriptions, never this owner. */
  readonly applicationServicesOwner = {}
  private readonly applicationServices = new Map<string, () => void>()
  private applicationServicesPaused = false
  private releasingApplicationServices = false
  private readonly applicationServiceWaiters = new Map<string, Set<{ resolve(): void; reject(error: Error): void }>>()
  private status: 'new' | 'running' | 'disposed' = 'new'
  private snapshot: NativeWindowSessionSnapshot | null = null
  private nativeSnapshot: BrowserShellElectronWebContentsCurrentWindowSnapshot | null = null
  private readonly cleanup: Array<() => void> = []
  private readonly listeners = new Set<SnapshotListener>()
  private readonly nativeSnapshotListeners = new Set<NativeSnapshotListener>()
  private readonly nativeChangeListeners = new Set<NativeChangeListener>()
  private readonly deliveries: Array<(() => void) | undefined> = []
  private delivering = false

  constructor(
    private readonly native: NativeWindowSessionPort,
    private readonly reportError: (error: unknown) => void = (error) => {
      console.error('[browser-window-session] subscriber failed', error)
    },
    private readonly source?: WindowSnapshotSource,
  ) {}

  start(): void {
    if (this.status === 'disposed') throw new Error('Browser window session is disposed')
    if (this.status === 'running') return
    this.status = 'running'
    try {
      if (this.source) {
        const source = this.source
        const accept = () => {
          if (this.status !== 'running') return
          const snapshot = source.getSnapshot()
          if (this.status !== 'running') return
          if (!snapshot.membershipComplete) throw Error('Incomplete native window session snapshot')
          const previous = this.nativeSnapshot
          if (previous && (snapshot.revision < previous.revision || snapshot.layoutRevision < previous.layoutRevision)) return
          // Publish both caches and queue both observer streams before invoking
          // application code. Reentry must see one current native projection,
          // and a newer update must not overtake this full-snapshot delivery.
          const delivering = this.delivering
          this.delivering = true
          try {
            this.nativeSnapshot = snapshot
            this.acceptIdentity({ revision: snapshot.revision, layoutRevision: snapshot.layoutRevision,
              ids: snapshot.ids, activeTabId: snapshot.activeTabId,
              pinnedTabIds: snapshot.states.filter(state => state.pinned).map(state => state.id) })
            this.deliver(this.nativeSnapshotListeners, listener => listener(snapshot))
          } finally {
            this.delivering = delivering
            this.flushDeliveries()
          }
        }
        this.own(source.subscribe(accept))
        accept()
        return
      }
      // Register first. The snapshot subscription supplies its initial native
      // snapshot inline; the compact store alone is empty before its first
      // event, even if Chromium restored tabs before this renderer started.
      // The current fork performs a synchronous read inside this subscription.
      // Replacing that transport is a separate native API migration, not an
      // excuse to present the uninitialized cache as an empty browser window.
      this.own(this.native.tabStripStore.subscribe(this.readIdentity))
      let initialized = false
      let incomplete = false
      this.own(this.native.onCurrentWindowSnapshotChanged((snapshot) => {
        if (this.status !== 'running') return
        if (!initialized) {
          initialized = true
          if (!snapshot.membershipComplete) {
            incomplete = true
            return
          }
          this.acceptIdentity({
            revision: snapshot.revision,
            layoutRevision: snapshot.layoutRevision,
            ids: snapshot.ids,
            activeTabId: snapshot.activeTabId,
            pinnedTabIds: snapshot.states.filter((state) => state.pinned).map((state) => state.id),
          })
        }
        this.nativeSnapshot = snapshot
        this.deliver(this.nativeSnapshotListeners, (listener) => listener(snapshot))
      }))
      // Validate after registration returns its disposer so a bad initial
      // payload cannot strand a partially installed native subscription.
      if (incomplete) throw new Error('Incomplete initial native window snapshot')
      if (!initialized) throw new Error('Missing initial native window snapshot')
      this.own(this.native.onCurrentWindowChanged((ids, details) => {
        this.deliver(this.nativeChangeListeners, (listener) => listener(ids, details))
      }))
    } catch (error) {
      this.dispose()
      throw error
    }
  }

  /** Stable until a native identity update; safe for useSyncExternalStore. */
  readonly getSnapshot = (): NativeWindowSessionSnapshot => {
    this.requireRunning()
    if (!this.snapshot) throw new Error('Browser window session has no initial snapshot')
    return this.snapshot
  }

  /** Latest native payload for adapters that project groups, layouts, and navigation. */
  readonly getNativeSnapshot = (): BrowserShellElectronWebContentsCurrentWindowSnapshot => {
    this.requireRunning()
    if (!this.nativeSnapshot) throw new Error('Browser window session has no native snapshot')
    return this.nativeSnapshot
  }

  /** Delivers the initial snapshot followed by ordered changes, without a read/subscribe race. */
  readonly subscribe = (listener: SnapshotListener): (() => void) => {
    const initial = this.getSnapshot()
    // Each subscription has its own identity, even when callbacks are reused.
    const subscription: SnapshotListener = (snapshot) => listener(snapshot)
    this.listeners.add(subscription)
    this.enqueue(() => {
      if (this.listeners.has(subscription)) subscription(initial)
    })
    return () => { this.listeners.delete(subscription) }
  }

  /** Migration bridge: latest complete payload plus events, with no per-adapter native query. */
  readonly subscribeNativeSnapshots = (listener: NativeSnapshotListener): (() => void) => {
    this.requireRunning()
    const subscription: NativeSnapshotListener = (snapshot) => listener(snapshot)
    this.nativeSnapshotListeners.add(subscription)
    const initial = this.nativeSnapshot
    if (initial) this.enqueue(() => {
      if (this.nativeSnapshotListeners.has(subscription)) subscription(initial)
    })
    return () => { this.nativeSnapshotListeners.delete(subscription) }
  }

  readonly subscribeNativeWindowChanges = (listener: NativeChangeListener): (() => void) => {
    this.requireRunning()
    const subscription: NativeChangeListener = (ids, details) => listener(ids, details)
    this.nativeChangeListeners.add(subscription)
    return () => { this.nativeChangeListeners.delete(subscription) }
  }

  /** Native transactions preserve atomicity and revision conflicts. Never retry or repair locally. */
  readonly execute = async (
    transaction: BrowserShellElectronWebContentsTabTransaction,
  ): Promise<BrowserShellElectronWebContentsTabTransactionResult> => {
    this.requireUnmanagedMutation()
    return this.native.applyTabTransactionAsync(transaction)
  }

  /** Open an active tab using the fork's asynchronous create primitive. */
  readonly openTab = async (
    options: BrowserShellElectronWebContentsCreateActiveTabOptions,
  ): Promise<BrowserShellElectronWebContentsCreateActiveTabResult> => {
    this.requireUnmanagedMutation()
    // Creation is not supported by applyTabTransactionAsync's native-only
    // planner. Do not silently downgrade to a synchronous transaction.
    return this.native.createActiveTab(options)
  }

  readonly activateTab = (
    tabId: number,
    expectedRevision?: number,
  ): Promise<BrowserShellElectronWebContentsTabTransactionResult> => this.execute({
    expectedRevision,
    operations: [{ type: 'activateTab', tab: tabId }],
  })

  readonly closeTabs = async (
    tabIds: readonly number[],
    options?: BrowserShellElectronWebContentsCloseTabsOptions,
  ): Promise<BrowserShellElectronWebContentsCloseTabsResult> => {
    this.requireUnmanagedMutation()
    // Keep native beforeunload/blocked-close results intact. Disposing this
    // client cannot cancel a mutation already accepted by Chromium.
    return this.native.closeTabs(tabIds, options)
  }

  retainApplicationServices(key: string, dispose: () => void): void {
    this.requireRunning()
    if (this.applicationServicesPaused) {
      // A late mount is not permission to restart producers during a product
      // checkpoint. The native observation stream remains live independently.
      const releasing = this.releasingApplicationServices
      this.releasingApplicationServices = true
      try { dispose() } finally { this.releasingApplicationServices = releasing }
      return
    }
    // Remounting refreshes the disposer for the same stable owner; it must not
    // release the live service while a replacement adapter is attaching.
    this.applicationServices.set(key, dispose)
    const waiters = this.applicationServiceWaiters.get(key)
    this.applicationServiceWaiters.delete(key)
    for (const waiter of waiters ?? []) waiter.resolve()
  }

  /** Startup may wait for its actual product mount without polling or assuming
   * that scheduling a React render has already installed its consumers. */
  whenApplicationServicesRetained(key: string, signal?: AbortSignal): Promise<void> {
    this.requireRunning()
    signal?.throwIfAborted()
    if (!this.applicationServicesPaused && this.applicationServices.has(key)) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const waiters = this.applicationServiceWaiters.get(key) ?? new Set()
      const cleanup = () => {
        signal?.removeEventListener('abort', abort)
        waiters.delete(waiter)
        if (!waiters.size && this.applicationServiceWaiters.get(key) === waiters) {
          this.applicationServiceWaiters.delete(key)
        }
      }
      const waiter = {
        resolve() { cleanup(); resolve() },
        reject(error: Error) { cleanup(); reject(error) },
      }
      const abort = () => { cleanup(); reject(signal?.reason) }
      waiters.add(waiter)
      this.applicationServiceWaiters.set(key, waiters)
      signal?.addEventListener('abort', abort, { once: true })
    })
  }

  /** Product callbacks only; this neither discards a host nor pauses Chromium
   * observations. The application must stop mounting writers before calling it
   * and explicitly rebind them after resume. A cleanup failure is not quiescence. */
  pauseApplicationServices(): boolean {
    this.requireRunning()
    if (this.applicationServicesPaused || this.releasingApplicationServices) return false
    this.applicationServicesPaused = true
    const cleanup = [...this.applicationServices.values()].reverse()
    this.applicationServices.clear()
    this.releasingApplicationServices = true
    let failed = false, failure: unknown
    try {
      for (const dispose of cleanup) {
        try { dispose() } catch (error) {
          if (!failed) { failed = true; failure = error }
        }
      }
    } finally { this.releasingApplicationServices = false }
    if (failed) throw failure
    return this.status === 'running' && this.applicationServicesPaused
  }

  resumeApplicationServices(): boolean {
    if (this.status !== 'running' || !this.applicationServicesPaused || this.releasingApplicationServices) return false
    this.applicationServicesPaused = false
    return true
  }

  dispose(): void {
    if (this.status === 'disposed') return
    this.status = 'disposed'
    this.applicationServicesPaused = true
    for (const waiters of this.applicationServiceWaiters.values()) {
      for (const waiter of waiters) waiter.reject(new Error('Browser window session is disposed'))
    }
    this.applicationServiceWaiters.clear()
    this.listeners.clear()
    this.nativeSnapshotListeners.clear()
    this.nativeChangeListeners.clear()
    this.deliveries.length = 0
    for (const dispose of [...this.applicationServices.values()].reverse()) {
      try { dispose() } catch (error) { this.reportSubscriberError(error) }
    }
    this.applicationServices.clear()
    for (const dispose of this.cleanup.splice(0).reverse()) {
      try { dispose() } catch (error) { this.reportSubscriberError(error) }
    }
    this.snapshot = null
    this.nativeSnapshot = null
  }

  private own(dispose: () => void): void {
    if (this.status === 'disposed') dispose()
    else this.cleanup.push(dispose)
  }

  private requireRunning(): void {
    if (this.status !== 'running') throw new Error(`Browser window session is ${this.status}`)
  }

  private requireUnmanagedMutation(): void {
    this.requireRunning()
    // This compatibility transport exists for standalone windows only. A
    // managed adapter cannot bypass the main session's authorization/policy
    // through a handle-based mutation, even after attaching its projection.
    if (this.source) throw Error('Managed window mutations must use the main session')
  }

  private readonly readIdentity = (): void => {
    if (this.status !== 'running') return
    this.acceptIdentity(this.native.tabStripStore.getSnapshot())
  }

  private acceptIdentity(value: NativeWindowIdentity): void {
    const previous = this.snapshot?.native
    if (previous && (
      value.revision < previous.revision || value.layoutRevision < previous.layoutRevision
    )) return
    if (previous && value.revision === previous.revision
      && value.layoutRevision === previous.layoutRevision
      && value.activeTabId === previous.activeTabId
      && sameIds(value.ids, previous.ids)
      && sameIds(value.pinnedTabIds, previous.pinnedTabIds)) return

    // Freeze only this small projection, never native handles or native payloads.
    const snapshot: NativeWindowSessionSnapshot = Object.freeze({
      revision: (this.snapshot?.revision ?? 0) + 1,
      native: Object.freeze({
        ...value,
        ids: Object.freeze([...value.ids]),
        pinnedTabIds: Object.freeze([...value.pinnedTabIds]),
      }),
    })
    this.snapshot = snapshot
    this.deliver(this.listeners, (listener) => listener(snapshot))
  }

  private deliver<T>(listeners: Set<T>, notify: (listener: T) => void): void {
    if (this.status !== 'running') return
    // Capture recipients now. A subscriber attached during delivery receives
    // its own initial snapshot, not an older queued event for other adapters.
    const recipients = [...listeners]
    this.enqueue(() => {
      for (const listener of recipients) {
        if (this.status !== 'running') break
        if (!listeners.has(listener)) continue
        try { notify(listener) } catch (error) { this.reportSubscriberError(error) }
      }
    })
  }

  private enqueue(delivery: () => void): void {
    this.deliveries.push(delivery)
    this.flushDeliveries()
  }

  private flushDeliveries(): void {
    if (this.delivering) return
    this.delivering = true
    try {
      // Reentrant notifications append to this drain. A cursor avoids shifting
      // the remaining queue on every callback during a large native burst.
      for (let index = 0; this.status === 'running' && index < this.deliveries.length; index++) {
        const next = this.deliveries[index]
        // Release consumed snapshot closures before the rest of a burst drains.
        this.deliveries[index] = undefined
        try { next?.() } catch (error) { this.reportSubscriberError(error) }
      }
    } finally {
      this.deliveries.length = 0
      this.delivering = false
    }
  }

  private reportSubscriberError(error: unknown): void {
    // Even an adapter's error reporter must not break other adapters' delivery.
    try { this.reportError(error) } catch { /* Error isolation is intentional. */ }
  }
}

function sameIds(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}
