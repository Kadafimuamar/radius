import type { NativeBrowserShellTabsSource } from '@renderer/features/native-shell/native-browser-shell-tabs-source'
import { isMainOwnedWindow } from '@renderer/browser-runtime/window-session'
import { synchronizeMainWindowTabContext } from '@renderer/browser-runtime/tab-context-adapter'
import { jsonValueSignature } from '@shared/state/json-value-signature'
import { recordChatDeliveryDiagnostic } from '@shared/observability/chat-delivery-diagnostics'
import {
  browserShellMetadataHasPersistentTabIdentity,
  browserShellMetadataWithTabExtras,
  browserShellTabExtrasEqual,
  browserShellTabExtrasFromMetadata,
  browserShellTabExtrasStore,
  resolveBrowserShellTabExtrasSync,
  tabExtrasHaveOnlyProfile,
  type BrowserShellTabExtras,
  type BrowserShellTabExtrasState,
  type BrowserShellTabExtrasSyncSnapshot,
} from '@renderer/features/tabs/state/tab-extras-store'
import type { WebContentsHandle, WebContentsObservedState } from './tab-manager'
import type { BrowserTab } from './browser-tab-model'
import { chatRestoreMetadataFromNativeMetadata, tabMetadataWithChatRestore, type PersistedTabChatRestoreMetadata } from '@shared/tabs/chat-restore-metadata'

type TabMetadataSyncSource = Pick<NativeBrowserShellTabsSource, 'getSnapshot' | 'subscribe'>

type TabMetadataSyncManager = {
  updateObservedState: (webContents: WebContentsHandle, state: WebContentsObservedState) => void
}

export interface RendererTabMetadataSyncBinding {
  /** undefined means not ready; null explicitly removes a previous binding. */
  getTabChatRestoreMetadata?: (tab: BrowserTab) => PersistedTabChatRestoreMetadata | null | undefined
}

type MetadataCapableWebContents = WebContentsHandle & {
  readonly metadata?: unknown
  setMetadata?: (metadata: unknown) => boolean
  setMetadataAsync?: (metadata: unknown) => Promise<boolean>
}

interface MetadataCommitState {
  handle: MetadataCapableWebContents | null
  signature: string
  extras: BrowserShellTabExtras | undefined
  pending: boolean
  echoObserved: boolean
  acceptingEchoes: boolean
}

export interface RendererTabMetadataSyncDependencies {
  mainOwned(): boolean
  commitManaged(tabId: number, base: unknown, desired: unknown): Promise<boolean>
  extras: {
    getSnapshot: () => BrowserShellTabExtrasState
    replacePersistedExtras: (tabId: number, extras: BrowserShellTabExtras) => BrowserShellTabExtras
    subscribe: (listener: () => void) => () => void
  }
  isClosing: (tabId: number) => boolean
  timers: {
    clearTimeout: (handle: unknown) => void
    setTimeout: (callback: () => void, delayMs: number) => unknown
  }
  warn: (message: string, error: unknown) => void
}

const DEFAULT_DEPENDENCIES: RendererTabMetadataSyncDependencies = {
  mainOwned: isMainOwnedWindow,
  commitManaged: synchronizeMainWindowTabContext,
  extras: browserShellTabExtrasStore,
  isClosing: () => false,
  timers: {
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  },
  warn: (message, error) => console.warn(message, error),
}

function metadataSignature(metadata: unknown, managed: boolean): string {
  return jsonValueSignature(managed ? { extras: browserShellTabExtrasFromMetadata(metadata) ?? {},
    chat: chatRestoreMetadataFromNativeMetadata(metadata) ?? null } : metadata ?? {})
}

/**
 * Reconciles Radius tab extras with Electron-owned persistent tab metadata.
 *
 * Electron remains authoritative for persistent identity. The service keeps a
 * previous-snapshot cursor to import external edits. Our own write echoes are
 * acknowledgements, not new edits. Only one write per holder may be in flight;
 * subsequent edits are coalesced from the latest extras after it completes.
 */
export class RendererTabMetadataSyncService {
  private lifetime = 0
  private owner: object | null = null
  private source: TabMetadataSyncSource | null = null
  private manager: TabMetadataSyncManager | null = null
  private binding: RendererTabMetadataSyncBinding = {}
  private unsubscribeSource: (() => void) | null = null
  private unsubscribeExtras: (() => void) | null = null
  private readonly snapshots = new Map<number, BrowserShellTabExtrasSyncSnapshot>()
  private readonly resyncTimers = new Map<number, unknown>()
  private readonly commits = new Map<number, MetadataCommitState>()
  private reconciling = false
  private reconcilePending = false

  private readonly dependencies: RendererTabMetadataSyncDependencies

  constructor(dependencies: Partial<RendererTabMetadataSyncDependencies> = {}) {
    this.dependencies = {
      ...DEFAULT_DEPENDENCIES,
      ...dependencies,
      extras: dependencies.extras ?? DEFAULT_DEPENDENCIES.extras,
      timers: {
        ...DEFAULT_DEPENDENCIES.timers,
        ...dependencies.timers,
      },
    }
  }

  bind(owner: object, source: TabMetadataSyncSource, manager: TabMetadataSyncManager,
    binding: RendererTabMetadataSyncBinding = {}): void {
    if (this.owner !== owner || this.source !== source || this.manager !== manager) {
      const lifetime = this.lifetime + 1
      this.stop()
      // Cleanup may synchronously bind a replacement. The outer bind no longer
      // owns this service and must not overwrite the newer subscriptions.
      if (this.lifetime !== lifetime) return
      this.owner = owner
      this.source = source
      this.manager = manager
      this.binding = binding
      const current = () => this.lifetime === lifetime && this.owner === owner
      const notify = () => { if (current()) this.reconcile() }
      try {
        const sourceRelease = source.subscribe(notify)
        if (!current()) { sourceRelease(); return }
        this.unsubscribeSource = sourceRelease
        const extrasRelease = this.dependencies.extras.subscribe(notify)
        if (!current()) { extrasRelease(); return }
        this.unsubscribeExtras = extrasRelease
        this.reconcile()
      } catch (error) {
        if (current()) {
          try { this.stop() } catch { /* Preserve the startup failure after draining handles. */ }
        }
        throw error
      }
      return
    }
    this.binding = binding
    this.reconcile()
  }

  release(owner: object): boolean {
    if (this.owner !== owner) return false
    this.stop()
    return true
  }

  private readonly reconcile = (): void => {
    if (this.reconciling) {
      this.reconcilePending = true
      return
    }
    this.reconciling = true
    try {
      do {
        this.reconcilePending = false
        this.reconcileOnce()
      } while (this.reconcilePending)
    } finally {
      this.reconciling = false
    }
  }

  private reconcileOnce(): void {
    const owner = this.owner
    const source = this.source
    const manager = this.manager
    const lifetime = this.lifetime
    const current = () => this.lifetime === lifetime
    if (!owner || !source || !manager) return
    const sourceSnapshot = source.getSnapshot()
    if (!current()) return
    const extrasById = this.dependencies.extras.getSnapshot()
    if (!current()) return
    const liveTabIds = new Set<number>()
    const persistentGroupIdByTabId = new Map<number, string>()
    for (const group of sourceSnapshot.tabGroups) {
      if (group.pinned !== true) continue
      for (const tabId of group.tabIds) persistentGroupIdByTabId.set(tabId, group.id)
    }

    for (const tab of sourceSnapshot.tabs) {
      if (!current()) return
      if (this.dependencies.isClosing(tab.tabId)) continue
      liveTabIds.add(tab.tabId)
      const managed = this.dependencies.mainOwned()
      const handle = managed ? null : sourceSnapshot.getWebContentsById(tab.tabId) as MetadataCapableWebContents | null
      if (!managed && (!handle || handle.isDestroyed || typeof handle.setMetadata !== 'function')) continue

      let currentMetadata = tab.metadata
      // Managed publications arrive from the revisioned main session. The
      // legacy holder cache can lag them and is not another source of truth.
      if (handle) {
        try {
          if (handle.metadata !== undefined) currentMetadata = handle.metadata
        } catch {
          // Preserve the accepted renderer projection if the holder races close.
        }
      }
      if (!current()) return
      const currentSnapshot = {
        metadataExtras: browserShellTabExtrasFromMetadata(currentMetadata),
        storedExtras: extrasById[tab.tabId],
      }
      const currentSerialized = metadataSignature(currentMetadata, managed)
      const pendingCommit = this.commits.get(tab.tabId)
      if (pendingCommit && pendingCommit.handle !== handle) {
        this.commits.delete(tab.tabId)
        this.cancelResync(tab.tabId)
        if (!current()) return
      }
      const isWriteEcho = pendingCommit?.handle === handle
        && pendingCommit.acceptingEchoes
        && browserShellTabExtrasEqual(pendingCommit.extras, currentSnapshot.metadataExtras)
      if (isWriteEcho && pendingCommit.signature === currentSerialized) pendingCommit.echoObserved = true
      const resolution = resolveBrowserShellTabExtrasSync(
        this.snapshots.get(tab.tabId),
        currentSnapshot,
        browserShellMetadataHasPersistentTabIdentity(currentMetadata),
        isWriteEcho,
      )
      if (!this.snapshots.has(tab.tabId) && currentSnapshot.metadataExtras?.projectPath
        && tabExtrasHaveOnlyProfile(currentSnapshot.storedExtras)) {
        const metadataMatches = resolution.effectiveExtras?.projectPath === currentSnapshot.metadataExtras.projectPath
        recordChatDeliveryDiagnostic(metadataMatches ? 'workspace.resolved' : 'workspace.binding_mismatch', {
          browserTabId: tab.tabId, entryPoint: 'tab-metadata-sync', workspaceSource: 'native',
          workspaceKind: currentSnapshot.metadataExtras.workspaceKind ?? 'project',
          reason: 'initial-workspace-seed', metadataMatches,
        })
        if (!current()) return
      }
      // Importing a native change also advances the stored side of the cursor.
      // Otherwise its synchronous notification looks like a new local edit.
      this.snapshots.set(tab.tabId, {
        ...currentSnapshot,
        storedExtras: resolution.replaceStoredExtras
          ? currentSnapshot.metadataExtras
          : currentSnapshot.storedExtras,
      })
      if (resolution.replaceStoredExtras) {
        this.dependencies.extras.replacePersistedExtras(
          tab.tabId,
          currentSnapshot.metadataExtras ?? {},
        )
        if (!current()) return
      }

      const extrasMetadata = browserShellMetadataWithTabExtras(
        currentMetadata,
        resolution.effectiveExtras,
        tab.pinned,
        persistentGroupIdByTabId.get(tab.tabId),
      )
      // One metadata writer joins product annotations before native commit.
      // Session capture can then retain a chat-page binding without asking a
      // renderer to assemble it during quit. Never derive this from sidechat.
      let chat: PersistedTabChatRestoreMetadata | null | undefined
      try {
        chat = this.binding.getTabChatRestoreMetadata?.(tab)
      } catch (error) {
        // A temporarily unavailable application context cannot erase the last
        // accepted binding or prevent unrelated native extras reconciliation.
        this.dependencies.warn('[browser-shell] failed to resolve chat restore metadata', error)
      }
      if (!current()) return
      const nextMetadata = chat === undefined ? extrasMetadata : tabMetadataWithChatRestore(extrasMetadata, chat) ?? {}
      const nextSerialized = metadataSignature(nextMetadata, managed)
      if (nextSerialized !== currentSerialized) {
        this.commitMetadata(
          owner,
          source,
          manager,
          tab.tabId,
          handle,
          currentMetadata,
          nextMetadata,
          nextSerialized,
        )
        if (!current()) return
      }
      if (handle && currentSerialized !== jsonValueSignature(tab.metadata ?? {})) {
        // Project only observed native state. Desired metadata is not a native
        // snapshot and must not compete with the lifecycle transaction.
        manager.updateObservedState(handle, { metadata: currentMetadata })
        if (!current()) return
      }
    }

    for (const tabId of this.snapshots.keys()) {
      if (liveTabIds.has(tabId)) continue
      this.snapshots.delete(tabId)
      this.cancelResync(tabId)
      if (!current()) return
      this.commits.delete(tabId)
    }
  }

  private commitMetadata(
    owner: object,
    source: TabMetadataSyncSource,
    manager: TabMetadataSyncManager,
    tabId: number,
    handle: MetadataCapableWebContents | null,
    base: unknown,
    metadata: unknown,
    signature: string,
  ): void {
    const previous = this.commits.get(tabId)
    if (previous?.handle === handle && previous.pending) return
    if (previous?.handle === handle && previous.signature === signature && !previous.echoObserved) return
    const commitState: MetadataCommitState = {
      handle,
      signature,
      extras: browserShellTabExtrasFromMetadata(metadata),
      pending: true,
      echoObserved: false,
      acceptingEchoes: true,
    }
    this.commits.set(tabId, commitState)
    const commit = !handle ? this.dependencies.commitManaged(tabId, base, metadata)
      : typeof handle.setMetadataAsync === 'function'
      ? handle.setMetadataAsync(metadata)
      : Promise.resolve(handle.setMetadata?.(metadata) !== false)
    void commit.then((metadataWasSet) => {
      commitState.pending = false
      if (!metadataWasSet) {
        if (this.owner === owner && !handle?.isDestroyed && !this.dependencies.isClosing(tabId)) {
          recordChatDeliveryDiagnostic('metadata.failed', { browserTabId: tabId, reason: 'rejected' })
        }
        if (this.commits.get(tabId) === commitState) this.commits.delete(tabId)
        return
      }
      if (
        this.owner !== owner
        || this.source !== source
        || this.manager !== manager
        || this.commits.get(tabId) !== commitState
      ) return
      // Re-read the latest desired extras; never replay the captured payload.
      this.reconcile()
      // The holder may emit both a native observation and a delayed mutation
      // acknowledgement. Protect through completion, then allow a later native
      // operation to legitimately return to the same metadata value.
      commitState.acceptingEchoes = false
      // The revisioned main subscription delivers observations. Managed tabs
      // never poll or materialize a renderer holder to manufacture an echo.
      if (!handle) return
      if (this.commits.get(tabId) !== commitState) return
      this.cancelResync(tabId)
      const timer = this.dependencies.timers.setTimeout(() => {
        this.resyncTimers.delete(tabId)
        if (
          this.owner !== owner
          || this.source !== source
          || this.manager !== manager
          || this.commits.get(tabId) !== commitState
        ) return
        const liveHandle = source.getSnapshot().getWebContentsById(tabId) as MetadataCapableWebContents | null
        if (!liveHandle || liveHandle !== handle || liveHandle.isDestroyed) return
        try {
          if (!this.dependencies.mainOwned() && liveHandle.metadata !== undefined) {
            manager.updateObservedState(liveHandle, { metadata: liveHandle.metadata })
          }
        } catch {
          // The holder may close between identity validation and metadata read.
        }
      }, 50)
      this.resyncTimers.set(tabId, timer)
    }).catch((error: unknown) => {
      commitState.pending = false
      if (this.owner === owner && this.commits.get(tabId) === commitState) {
        if (!handle?.isDestroyed && !this.dependencies.isClosing(tabId)) {
          recordChatDeliveryDiagnostic('metadata.failed', { browserTabId: tabId, reason: 'exception' })
        }
        this.commits.delete(tabId)
        this.dependencies.warn('[browser-shell] failed to synchronize persistent tab metadata', error)
      }
    })
  }

  private cancelResync(tabId: number): void {
    const timer = this.resyncTimers.get(tabId)
    this.resyncTimers.delete(tabId)
    if (timer !== undefined) this.dependencies.timers.clearTimeout(timer)
  }

  private stop(): void {
    this.lifetime++
    const subscriptions = [this.unsubscribeSource, this.unsubscribeExtras]
    const timers = [...this.resyncTimers.values()]
    this.unsubscribeSource = null
    this.unsubscribeExtras = null
    this.resyncTimers.clear()
    this.snapshots.clear()
    this.commits.clear()
    this.owner = null
    this.source = null
    this.manager = null
    this.binding = {}
    // An executing reconciliation owns its stack guard. A replacement queues
    // one pass behind it; cleanup must not allow two passes to run concurrently.
    this.reconcilePending = false
    let failed = false, failure: unknown
    const release = (callback: () => void) => {
      try { callback() } catch (error) {
        if (!failed) { failed = true; failure = error }
      }
    }
    for (const unsubscribe of subscriptions) if (unsubscribe) release(unsubscribe)
    for (const timer of timers) release(() => this.dependencies.timers.clearTimeout(timer))
    if (failed) throw failure
  }
}
