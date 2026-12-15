import {
  chatConversationsPersistenceState,
  persistChatConversationsState,
  type ChatConversationsState,
} from '../context/chat-conversations-state'
import { browserShellTabExtrasStore } from '@renderer/features/tabs/state/tab-extras-store'
import type { LiveBrowserTabIdsResponse } from '@shared/tabs/live-browser-tab-ids'
import type { ChatHostBrowserProjection } from '@renderer/features/tabs/runtime/renderer-chat-browser-projection'
import { planPersistedTabStatePrune, recordPersistedTabStatePrune } from './persisted-tab-state-prune'
import {
  rendererProjectTabBindingService,
  type ProjectTabBindingEvent,
} from '@renderer/features/tabs/runtime/project-tab-binding-service'
import {
  applyProjectTabBindingEventToChatHostState,
  chatHostReducer,
  type ChatHostAction,
  type ChatHostReducerDeps,
} from './browser-shell-chat-host-reducer'
import {
  buildChatConversationIndexEntries,
  chatMetadataSignature,
  restoredChatMetadata,
} from './chat-conversation-index-sync'
import {
  conversationRuntimePersistence,
  CHAT_HOST_REDUCER_DEPS,
  createInitialBrowserShellChatHostState,
  type BrowserShellChatHostState,
} from './browser-shell-chat-host-state'

export interface RendererChatHostPersistenceHost {
  persist: (state: ChatConversationsState) => boolean
  publishConversationIndex: (
    entries: ReturnType<typeof buildChatConversationIndexEntries>,
    backfillRuntime: boolean,
    cachedMetadata?: boolean,
    cachedMetadataProfileId?: string,
  ) => Promise<void>
}

interface RendererChatHostProjectBindingSource {
  subscribe: (listener: (event: ProjectTabBindingEvent) => void) => () => void
}

interface RendererChatHostTabExtrasSource {
  getSnapshot: typeof browserShellTabExtrasStore.getSnapshot
  subscribe: typeof browserShellTabExtrasStore.subscribe
  pruneExtras: typeof browserShellTabExtrasStore.pruneExtras
  installCheckpoint?: typeof browserShellTabExtrasStore.installCheckpoint
}

function createWindowRendererChatHostPersistenceHost(): RendererChatHostPersistenceHost {
  return {
    persist: persistChatConversationsState,
    publishConversationIndex: async (conversations, backfillRuntime, cachedMetadata, cachedMetadataProfileId) => {
      const result = await window.browserShell.upsertChatConversations({ conversations, backfillRuntime, cachedMetadata, cachedMetadataProfileId })
      if (!result.ok) throw new Error('Chat conversation index update failed')
    },
  }
}

export type RendererChatHostStateUpdate =
  | BrowserShellChatHostState
  | ((previous: BrowserShellChatHostState) => BrowserShellChatHostState)

/** Renderer-window owner of chat/project state and persistence side effects. */
export class RendererChatHostStore {
  private snapshot: BrowserShellChatHostState
  private started = false
  private checkpointPaused = false
  private installingCheckpoint = false
  private checkpointGeneration = 0
  private updatingState = 0
  private pendingReconciliations = 0
  private lifecycle = 0
  private subscriptions: Array<() => void> = []
  private publishedConversationIndexSignature = ''
  private readonly publishedRuntimeSignatures = new Map<string, string>()
  private publishingIndex = false
  private indexPublishQueued = false
  private persistedInputs: readonly unknown[] | null = null
  private indexedInputs: readonly unknown[] | null = null
  private readonly listeners = new Set<() => void>()
  private cachedMetadata: { profileId: string; signatures: Map<string, string> } | null = null

  constructor(
    initialState: BrowserShellChatHostState = createInitialBrowserShellChatHostState(),
    private readonly reducerDeps: ChatHostReducerDeps = CHAT_HOST_REDUCER_DEPS,
    private readonly projectBindings: RendererChatHostProjectBindingSource =
      rendererProjectTabBindingService,
    private readonly tabExtras: RendererChatHostTabExtrasSource = browserShellTabExtrasStore,
    private readonly persistence: RendererChatHostPersistenceHost =
      createWindowRendererChatHostPersistenceHost(),
    private readonly readTabIds: () => Promise<LiveBrowserTabIdsResponse> = () => (
      window.browserShell.tabIdentity.liveBrowserTabIds()
    ),
  ) {
    this.snapshot = initialState
    this.adoptRestoredMetadata(initialState)
    for (const runtime of Object.values(initialState.runtimeByConversationId)) conversationRuntimePersistence.set(runtime, 'cached')
  }

  readonly getSnapshot = (): BrowserShellChatHostState => this.snapshot

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  readonly setState = (update: RendererChatHostStateUpdate): boolean => {
    if (this.checkpointPaused || this.installingCheckpoint) throw new Error('Chat host state is paused for checkpointing.')
    this.updatingState++
    try {
      const next = typeof update === 'function' ? update(this.snapshot) : update
      if (next === this.snapshot) return false
      this.snapshot = next
      this.adoptRestoredMetadata(next)
      for (const listener of this.listeners) listener()
      if (this.started) this.publishSideEffects()
      return true
    } finally { this.updatingState-- }
  }

  readonly dispatch = (action: ChatHostAction): boolean => (
    this.setState((previous) => chatHostReducer(previous, action, this.reducerDeps))
  )

  start(): boolean {
    if (this.started || this.checkpointPaused || this.installingCheckpoint) return false
    this.started = true
    const lifecycle = ++this.lifecycle
    this.persistedInputs = null
    this.indexedInputs = null
    const current = () => this.started && this.lifecycle === lifecycle
    // Subscribing can synchronously invoke consumers, stop this lifetime, or
    // start a replacement. Never assign a late handle to the replacement owner.
    const retain = (unsubscribe: () => void) => {
      if (current()) this.subscriptions.push(unsubscribe)
      else unsubscribe()
    }
    try {
      retain(this.projectBindings.subscribe((event) => {
        if (!current()) return
        this.setState((previous) => applyProjectTabBindingEventToChatHostState(
          previous,
          event,
          this.reducerDeps,
        ))
      }))
      if (!current()) return true
      retain(this.tabExtras.subscribe(() => {
        if (current()) this.publishSideEffects()
      }))
      if (!current()) return true
      this.publishSideEffects()
      if (current()) void this.reconcilePersistedTabState(lifecycle)
    } catch (error) {
      // Preserve the startup failure and leave any replacement lifetime alone.
      if (current()) { try { this.stop() } catch { /* Release every handle below. */ } }
      throw error
    }
    return true
  }

  dispose(): boolean {
    this.checkpointGeneration++
    const paused = this.checkpointPaused
    this.checkpointPaused = false
    return this.stop() || paused
  }

  /** Quiesce only this product-state owner, not the entire renderer. The
   * enclosing product lifecycle must first stop its other writers/interactions.
   * No timers, native eligibility policy or browser-state ownership live here.
   * A failed/declined native retirement calls resumeFromCheckpoint; explicit
   * disposal revokes that resumption so it cannot resurrect a retired owner. */
  tryPauseForCheckpoint(): BrowserShellChatHostState | null {
    if (!this.started || this.checkpointPaused || this.updatingState || this.pendingReconciliations
      || this.publishingIndex || this.indexPublishQueued) return null
    // These seeds are pending submit commands, not passive composer drafts:
    // use-chat-submission consumes them automatically. A quiet persistence
    // queue does not make that command handoff quiescent. Keep the live owner
    // until the consumer clears the entire payload; never drop or replay it to
    // make room in the resource budget. Ordinary conversation inputState and
    // guest-owned drafts remain losslessly checkpointable.
    if (Object.values(this.snapshot.pendingSeedByBrowserTabId).some(Boolean)
      || Object.values(this.snapshot.pendingSeedHtmlContentByBrowserTabId).some(Boolean)
      || Object.values(this.snapshot.pendingSeedMentionContextsByBrowserTabId).some(items => items.length > 0)
      || Object.values(this.snapshot.pendingSeedImageAttachmentsByBrowserTabId).some(items => items.length > 0)) return null
    const extras = this.tabExtras.getSnapshot()
    const persisted = chatConversationsPersistenceState(this.snapshot)
    persisted.tabExtrasById = extras
    // Non-null caches alone are insufficient: a failed newer write may have
    // left the last successful inputs behind. Require the current exact inputs.
    if (!sameInputs(this.persistedInputs, Object.values(persisted))
      || !sameInputs(this.indexedInputs, this.indexInputs(this.snapshot, extras))) return null
    this.checkpointPaused = true
    this.stop()
    return this.checkpointPaused && !this.started ? this.snapshot : null
  }

  resumeFromCheckpoint(): boolean {
    if (!this.checkpointPaused || this.installingCheckpoint) return false
    this.checkpointPaused = false
    return this.start()
  }

  /** Install a prepared product snapshot in an inactive owner. Native state is
   * taken from the CURRENT projection, never from the earlier metadata read.
   * Cold owners supply the native session's cached projection explicitly since
   * their mounted UI projection has not been initialized yet.
   * Writers remain stopped; the outer lifecycle owns readiness and resumption.
   * A compare-and-swap conflict means prepare again, not overwrite newer state. */
  installPreparedCheckpoint(
    prepared: BrowserShellChatHostState,
    expected: BrowserShellChatHostState,
    expectedExtras: BrowserShellChatHostState['tabExtrasById'],
    browserProjection: ChatHostBrowserProjection = expected,
  ): boolean {
    if (this.started || this.installingCheckpoint || this.updatingState || (this.checkpointGeneration > 0 && !this.checkpointPaused) || this.pendingReconciliations
      || this.publishingIndex || this.indexPublishQueued || this.snapshot !== expected) return false
    const installExtras = this.tabExtras.installCheckpoint
    if (!installExtras) throw new Error('Tab extras checkpoint installation is unavailable.')
    const metadata = restoredChatMetadata.get(prepared)
    if (!metadata?.prepared) throw new Error('Chat checkpoint metadata must be prepared before installation.')
    const next = { ...prepared, activeBrowserTabId: browserProjection.activeBrowserTabId,
      activeBrowserViewContext: browserProjection.activeBrowserViewContext, browserTabs: browserProjection.browserTabs,
      runtimeSelectionRevision: expected.runtimeSelectionRevision + 1,
      conversationFaviconStatusById: expected.conversationFaviconStatusById,
      conversationHoverPreviewTextById: expected.conversationHoverPreviewTextById }
    restoredChatMetadata.set(next, metadata)
    const previousMetadata = this.cachedMetadata
    const generation = this.checkpointGeneration
    let committed = false
    this.installingCheckpoint = true
    try {
      this.snapshot = next
      this.adoptRestoredMetadata(next)
      const accepted = installExtras.call(this.tabExtras, expectedExtras, next.tabExtrasById, () => {
        committed = true
        let failed = false, failure: unknown
        for (const listener of this.listeners) {
          try { listener() } catch (error) {
            if (!failed) { failed = true; failure = error }
          }
        }
        if (failed) throw failure
      })
      if (!accepted) return false
      if (!committed) throw new Error('Tab extras checkpoint installation did not publish the host.')
      if (generation !== this.checkpointGeneration) throw new Error('Chat checkpoint installation was revoked.')
      return true
    } finally {
      if (!committed) { this.snapshot = expected; this.cachedMetadata = previousMetadata }
      this.installingCheckpoint = false
    }
  }

  private stop(): boolean {
    if (!this.started) return false
    this.started = false
    this.persistedInputs = null
    this.indexedInputs = null
    this.lifecycle += 1
    const subscriptions = this.subscriptions
    this.subscriptions = []
    let failed = false, failure: unknown
    for (const unsubscribe of subscriptions) {
      try { unsubscribe() } catch (error) {
        if (!failed) { failed = true; failure = error }
      }
    }
    if (failed) throw failure
    return true
  }

  private async reconcilePersistedTabState(lifecycle: number): Promise<void> {
    // Only reconcile state that existed when this owner started. A tab or
    // binding created while IPC is pending must not be removed by an older
    // native snapshot. Readiness is owned by main, not a React mount timer.
    this.pendingReconciliations++
    const current = () => this.started && this.lifecycle === lifecycle
    try {
      const initialExtras = this.tabExtras.getSnapshot()
      if (!current()) return
      const initialHostExtras = this.snapshot.tabExtrasById
      const initialActive = this.snapshot.activeConversationIdByBrowserTabId
      const { ids, persistedIds, windowCount } = await this.readTabIds()
      if (!current()) return
      const currentExtras = this.tabExtras.getSnapshot()
      if (!current()) return
      const expected = this.snapshot
      const currentHostExtras = expected.tabExtrasById
      const currentActive = expected.activeConversationIdByBrowserTabId
      const initialIds = new Set([
        ...Object.keys(initialExtras), ...Object.keys(initialHostExtras), ...Object.keys(initialActive),
      ].map(Number))
      const unchangedIds = [...initialIds].filter(id => (
        initialExtras[id] === currentExtras[id] &&
        initialHostExtras[id] === currentHostExtras[id] &&
        initialActive[id] === currentActive[id]
      ))
      const plan = planPersistedTabStatePrune({
        extrasTabIds: unchangedIds.filter(id => currentExtras[id] || currentHostExtras[id]),
        activeConversationTabIds: unchangedIds.filter(id => currentActive[id]),
        liveTabIds: ids,
        persistedTabIds: persistedIds,
        windowCount,
      })
      if (plan.drop.length > 0) {
        const activeConversationIdByBrowserTabId = { ...currentActive }
        const tabExtrasById = { ...currentHostExtras }
        for (const { browserTabId } of plan.drop) {
          delete activeConversationIdByBrowserTabId[browserTabId]
          delete tabExtrasById[browserTabId]
        }
        const next = { ...expected, activeConversationIdByBrowserTabId, tabExtrasById }
        let committed = false, failed = false, failure: unknown
        const capture = (error: unknown) => { if (!failed) { failed = true; failure = error } }
        try {
          const accepted = this.tabExtras.pruneExtras(currentExtras, plan.drop.map(drop => drop.browserTabId), () => {
            // Pure paired commit: extras checks its own exact snapshot before
            // invoking this callback. Neither owner notifies until both exist.
            if (!current() || this.snapshot !== expected || this.installingCheckpoint || this.updatingState) return false
            this.snapshot = next
            committed = true
            return true
          })
          if (!accepted) return
        } catch (error) { capture(error) }
        // An extras observer may throw, replace state or dispose/restart us.
        // Publish an already committed pair despite an observer error, but
        // never overwrite or perform work for a superseded owner/snapshot.
        if (committed && current() && this.snapshot === next) {
          for (const listener of this.listeners) {
            if (!current() || this.snapshot !== next) break
            try { listener() } catch (error) { capture(error) }
          }
          if (current() && this.snapshot === next) {
            try { this.publishSideEffects() } catch (error) { capture(error) }
          }
        }
        if (failed) throw failure
        if (!committed || !current() || this.snapshot !== next) return
      }
      const withState = new Set([
        ...Object.keys(currentExtras), ...Object.keys(currentHostExtras), ...Object.keys(currentActive),
      ].map(Number))
      recordPersistedTabStatePrune({
        ...plan, at: Date.now(), liveWithoutState: ids.filter(id => !withState.has(id)),
      })
    } catch (error) {
      if (this.started && this.lifecycle === lifecycle) {
        console.warn('[chat-host] per-tab state reconciliation did not finish', error)
      }
    } finally {
      this.pendingReconciliations--
    }
  }

  private readonly publishSideEffects = (): void => {
    if (!this.started) return
    const lifecycle = this.lifecycle
    const current = () => this.started && this.lifecycle === lifecycle
    const tabExtrasById = this.tabExtras.getSnapshot()
    if (!current()) return
    // Reducers/extras replace changed containers. Window selection, favicon
    // and pending-seed updates do not invalidate the durable chat schema.
    const persisted = chatConversationsPersistenceState(this.snapshot)
    persisted.tabExtrasById = tabExtrasById
    const inputs = Object.values(persisted)
    if (!sameInputs(this.persistedInputs, inputs)) {
      const saved = this.persistence.persist(persisted)
      if (!current()) return
      if (saved) this.persistedInputs = inputs
    }
    if (this.publishingIndex) {
      this.indexPublishQueued = true
      return
    }
    void this.publishIndex()
  }

  private async publishIndex(): Promise<void> {
    if (!this.started) return
    const lifecycle = this.lifecycle
    const snapshot = this.snapshot
    const extras = this.tabExtras.getSnapshot()
    const inputs = this.indexInputs(snapshot, extras)
    if (sameInputs(this.indexedInputs, inputs)) return
    const entries = buildChatConversationIndexEntries(snapshot, extras)
    const cachedMetadata = this.cachedMetadata
    const cachedIds = new Set(cachedMetadata ? entries.filter(entry => cachedMetadata.signatures.has(entry.conversationId)
      && cachedMetadata.signatures.get(entry.conversationId) === chatMetadataSignature(entry, cachedMetadata.profileId))
      .map(entry => entry.conversationId) : [])
    if (cachedMetadata) {
      const ids = new Set(entries.map(entry => entry.conversationId))
      for (const id of cachedMetadata.signatures.keys()) if (!ids.has(id)) cachedMetadata.signatures.delete(id)
    }
    const isBackfill = (id: string) => conversationRuntimePersistence.get(snapshot.runtimeByConversationId[id]) === 'cached'
    // Choosing the same model shown by a stale startup snapshot is still a
    // user write. Only the cached version is restricted to filling empty rows.
    const signature = JSON.stringify(entries.map(entry => [entry, isBackfill(entry.conversationId), cachedIds.has(entry.conversationId)]))
    if (!entries.length || signature === this.publishedConversationIndexSignature) {
      if (!entries.length) {
        this.publishedRuntimeSignatures.clear()
        this.publishedConversationIndexSignature = signature
      }
      this.indexedInputs = inputs
      return
    }

    const backfills: typeof entries = []
    const updates: typeof entries = []
    const cachedBackfills: typeof entries = []
    const cachedUpdates: typeof entries = []
    const runtimeIds = new Set<string>()
    for (const entry of entries) {
      const { runtime, ...metadata } = entry
      const id = entry.conversationId
      const backfill = isBackfill(id)
      const backfillBatch = cachedIds.has(id) ? cachedBackfills : backfills
      const updateBatch = cachedIds.has(id) ? cachedUpdates : updates
      const runtimeSignature = runtime && JSON.stringify([runtime, backfill])
      if (runtime) runtimeIds.add(id)
      if (!runtimeSignature || this.publishedRuntimeSignatures.get(id) === runtimeSignature) {
        updateBatch.push(metadata)
      } else if (backfill) {
        backfillBatch.push(entry)
      } else {
        updateBatch.push(entry)
      }
    }

    // These are deduplication hints, not authoritative product state. Forget
    // unreachable signatures even if a later batch fails, otherwise repeated
    // partial writes can accumulate every historical runtime. Dropping a hint
    // may repeat a legitimate write on reappearance; it never acknowledges one.
    for (const id of this.publishedRuntimeSignatures.keys()) {
      if (!runtimeIds.has(id)) this.publishedRuntimeSignatures.delete(id)
    }
    this.publishingIndex = true
    try {
      for (const batch of [backfills, updates, cachedBackfills, cachedUpdates]) {
        if (!batch.length) continue
        if (!this.started || this.lifecycle !== lifecycle) return
        const cached = batch === cachedBackfills || batch === cachedUpdates
        const backfill = batch === backfills || batch === cachedBackfills
        await this.persistence.publishConversationIndex(batch, backfill, cached, cached ? cachedMetadata?.profileId : undefined)
        // Disposal cannot retract an already-issued write. It must prevent
        // follow-up batches and cache acknowledgements from the old lifetime,
        // especially when the replacement owner has newer product metadata.
        if (!this.started || this.lifecycle !== lifecycle) return
        for (const entry of batch) {
          if (!cached && this.cachedMetadata === cachedMetadata) cachedMetadata?.signatures.delete(entry.conversationId)
          if (entry.runtime) {
            if (!backfill) conversationRuntimePersistence.set(snapshot.runtimeByConversationId[entry.conversationId], 'saved')
            this.publishedRuntimeSignatures.set(entry.conversationId, JSON.stringify([entry.runtime, backfill]))
          }
        }
      }
      this.publishedConversationIndexSignature = signature
      this.indexedInputs = inputs
    } catch {
      // The next publish retries unacknowledged choices against the latest metadata.
      this.publishedConversationIndexSignature = ''
      this.indexedInputs = null
    } finally {
      this.publishingIndex = false
      if (this.indexPublishQueued) {
        this.indexPublishQueued = false
        if (this.started) void this.publishIndex()
      }
    }
  }

  private indexInputs(snapshot: BrowserShellChatHostState,
    extras: ReturnType<RendererChatHostTabExtrasSource['getSnapshot']>): readonly unknown[] {
    return [snapshot.conversationsByScopeId, snapshot.conversationHistoryByScopeId,
      snapshot.projectsById, snapshot.runtimeByConversationId, snapshot.runtimeStatusByConversationId, extras]
  }

  private adoptRestoredMetadata(state: BrowserShellChatHostState): void {
    const restored = restoredChatMetadata.get(state)
    if (restored) {
      const signatures = restored.merge && this.cachedMetadata?.profileId === restored.profileId
        ? new Map(this.cachedMetadata.signatures) : new Map<string, string>()
      for (const [id, signature] of restored.signatures) signatures.set(id, signature)
      this.cachedMetadata = { profileId: restored.profileId, signatures }
    }
  }
}

function sameInputs(previous: readonly unknown[] | null, next: readonly unknown[]): boolean {
  return previous !== null && previous.length === next.length && next.every((value, index) => value === previous[index])
}

export const rendererChatHostStore = new RendererChatHostStore()

export function initializeWindowRendererChatHost(): void {
  rendererChatHostStore.start()
}
