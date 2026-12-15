import { isChatPageUrl } from '@shared/chat/chat-url'
import { parseTerminalPopoutPageUrl } from '@shared/internal-pages/urls'
import type {
  ChatBridgeWebContents,
  ChatCommandBridgeDeps,
  ChatCommandBridgeSurfaceBinding,
} from '../hooks/chat-command-bridge'
import type { BrowserTab } from './browser-tab-model'
import type { WebContentsHandle } from './tab-manager'

export interface RendererChatInternalPageBridgeInput {
  activeTab: BrowserTab | null
  activeWebContents: WebContentsHandle | null
  tabs: readonly BrowserTab[]
  getWebContentsById: (tabId: number | null | undefined) => WebContentsHandle | null
  deps: ChatCommandBridgeDeps
  runtimeSelectionRevision: number
}

interface InstalledBridge {
  cleanup: () => void
  input: RendererChatInternalPageBridgeInput
  surfaceBinding: ChatCommandBridgeSurfaceBinding | null
  tabId: number | null
}

interface DesiredBridge {
  surfaceBinding: ChatCommandBridgeSurfaceBinding | null
  tabId: number | null
  webContents: ChatBridgeWebContents
}

export interface RendererChatInternalPageBridgeRuntime {
  debugRefresh: (payload: {
    webContentsIds: number[]
    runtimeSelectionRevision: number
  }) => void
  install: (
    webContents: ChatBridgeWebContents,
    getTab: () => BrowserTab | null,
    getDeps: () => ChatCommandBridgeDeps,
    options: { getSurfaceBinding?: () => ChatCommandBridgeSurfaceBinding | null },
  ) => () => void
  refresh: (webContentsId: number | null | undefined) => void
  postLatestAppearance: (webContents: ChatBridgeWebContents | null) => void
  registerAppearanceSurface: (webContents: ChatBridgeWebContents | null) => () => void
  subscribeReady: (
    listener: (event: { browserTabId: number }) => void,
  ) => () => void
}

/**
 * Owns chat-page bridge installation and replacement for one renderer window.
 *
 * The React adapter still publishes runtime command dependencies, but listener
 * identity, per-WebContents ownership, and refresh fencing live here.
 */
export class RendererChatInternalPageBridgeService {
  private owner: object | null = null
  private input: RendererChatInternalPageBridgeInput | null = null
  private readonly installed = new Map<number, InstalledBridge>()
  private desiredSignature = ''
  private browserTabsSnapshotSignature = ''
  private runtimeSelectionRevision: number | null = null
  private readonly appearanceSurfaces = new Map<number, {
    surface: ChatBridgeWebContents
    release: () => void
  }>()
  private unsubscribeReady: (() => void) | null = null
  private lifetime = 0
  private updateRevision = 0

  constructor(private readonly runtime: RendererChatInternalPageBridgeRuntime) {}

  update(owner: object, input: RendererChatInternalPageBridgeInput): void {
    const revision = ++this.updateRevision
    const current = () => this.updateRevision === revision && this.owner === owner && this.input === input
    if (this.owner !== owner) {
      this.releaseLifetime()
      if (this.updateRevision !== revision) return
      this.owner = owner
      this.input = input
      const lifetime = this.lifetime
      try {
        const unsubscribe = this.runtime.subscribeReady(({ browserTabId }) => {
          if (this.lifetime !== lifetime || this.owner !== owner) return
          const entry = this.appearanceSurfaces.get(browserTabId)
          if (entry) this.runtime.postLatestAppearance(entry.surface)
        })
        if (this.lifetime === lifetime && this.owner === owner) this.unsubscribeReady = unsubscribe
        else unsubscribe()
      } catch (error) {
        if (this.lifetime === lifetime) {
          try { this.releaseLifetime() } catch { /* Preserve the subscription failure. */ }
        }
        throw error
      }
      if (!current()) return
    }
    this.input = input
    const desired = this.desiredBridges(input)
    if (!current()) return
    this.reconcileAppearanceSurfaces(desired)
    if (!current()) return
    const nextDesiredSignature = desired
      .map((entry) => `${entry.webContents.id}:${entry.tabId ?? ''}`)
      .sort()
      .join('|')
    // Snapshots embed the open-tab list; re-send them when a tab's visible
    // identity (title, url, favicon) changes, not only when bridges change.
    const browserTabsSnapshotSignature = input.deps.browserTabs
      .map((tab) => [tab.tabId, tab.browserTabId ?? '', tab.title, tab.url, tab.favicon ?? ''].join('\u0000'))
      .join('\u0001')
    const refreshAll = (
      nextDesiredSignature !== this.desiredSignature
      || input.runtimeSelectionRevision !== this.runtimeSelectionRevision
      || browserTabsSnapshotSignature !== this.browserTabsSnapshotSignature
    )

    this.reconcile(desired)
    // A ready callback may synchronously publish chat state, replace this
    // owner, or release the window while a bridge is being installed.
    if (!current()) return
    this.desiredSignature = nextDesiredSignature
    this.runtimeSelectionRevision = input.runtimeSelectionRevision
    this.browserTabsSnapshotSignature = browserTabsSnapshotSignature

    if (refreshAll) {
      this.runtime.debugRefresh({
        webContentsIds: [...this.installed.keys()],
        runtimeSelectionRevision: input.runtimeSelectionRevision,
      })
      for (const webContentsId of [...this.installed.keys()]) {
        if (!current()) return
        this.runtime.refresh(webContentsId)
      }
    }
  }

  release(owner: object): void {
    if (this.owner !== owner) return
    this.updateRevision++
    this.releaseLifetime()
  }

  private desiredBridges(input: RendererChatInternalPageBridgeInput): DesiredBridge[] {
    const desired: DesiredBridge[] = []
    const seenWebContentsIds = new Set<number>()
    if (input.activeWebContents) {
      desired.push({
        webContents: input.activeWebContents as ChatBridgeWebContents,
        tabId: input.activeTab?.tabId ?? null,
        surfaceBinding: null,
      })
      seenWebContentsIds.add(input.activeWebContents.id)
    }
    for (const tab of input.tabs) {
      const webContents = input.getWebContentsById(tab.tabId)
      if (!webContents || seenWebContentsIds.has(webContents.id)) continue
      const webContentsUrl = (webContents as { url?: string }).url ?? null
      if (!isChatPageUrl(webContentsUrl) && !isChatPageUrl(tab.url)
        && !parseTerminalPopoutPageUrl(webContentsUrl) && !parseTerminalPopoutPageUrl(tab.url)) continue
      seenWebContentsIds.add(webContents.id)
      desired.push({
        webContents: webContents as ChatBridgeWebContents,
        tabId: tab.tabId,
        surfaceBinding: null,
      })
    }
    return desired
  }

  private reconcile(desired: readonly DesiredBridge[]): void {
    const owner = this.owner
    const input = this.currentInput()
    const desiredIds = new Set(desired.map((entry) => entry.webContents.id))
    for (const [webContentsId, entry] of [...this.installed]) {
      if (this.owner !== owner || this.input !== input) return
      if (desiredIds.has(webContentsId)) continue
      this.installed.delete(webContentsId)
      entry.cleanup()
    }
    for (const desiredEntry of desired) {
      if (this.owner !== owner || this.input !== input) return
      const existing = this.installed.get(desiredEntry.webContents.id)
      if (existing) {
        existing.input = this.currentInput()
        existing.tabId = desiredEntry.tabId ?? existing.tabId
        existing.surfaceBinding = desiredEntry.surfaceBinding
        continue
      }
      const entry: InstalledBridge = {
        input: this.currentInput(),
        tabId: desiredEntry.tabId,
        surfaceBinding: desiredEntry.surfaceBinding,
        cleanup: () => {},
      }
      const webContentsId = desiredEntry.webContents.id
      // observeState delivers the current ready state synchronously. Reserve
      // ownership first: selecting its conversation can re-enter update().
      this.installed.set(webContentsId, entry)
      try {
        const cleanup = this.runtime.install(
          desiredEntry.webContents,
          () => this.tabForEntry(entry),
          // Retired callbacks retain only their own lifetime's dependencies.
          () => entry.input.deps,
          { getSurfaceBinding: () => entry.surfaceBinding },
        )
        if (this.installed.get(webContentsId) === entry) entry.cleanup = cleanup
        else cleanup() // Released/replaced before install returned.
      } catch (error) {
        if (this.installed.get(webContentsId) === entry) this.installed.delete(webContentsId)
        throw error
      }
    }
  }

  private tabForEntry(entry: InstalledBridge): BrowserTab | null {
    const input = entry.input
    if (entry.tabId !== null) {
      return input.tabs.find((tab) => tab.tabId === entry.tabId) ?? null
    }
    return input.activeTab
  }

  private currentInput(): RendererChatInternalPageBridgeInput {
    if (!this.input) throw new Error('Chat internal-page bridge service is not bound')
    return this.input
  }

  private reconcileAppearanceSurfaces(desired: readonly DesiredBridge[]): void {
    const owner = this.owner
    const input = this.input
    const surfaces = new Map(desired.map(entry => [entry.webContents.id, entry.webContents]))
    for (const [id, entry] of this.appearanceSurfaces) {
      if (this.owner !== owner || this.input !== input) return
      if (surfaces.get(id) === entry.surface) continue
      this.appearanceSurfaces.delete(id)
      entry.release()
    }
    // A split child stays visible while its parent owns focus. Keep every
    // chat/terminal bridge subscribed, including ready events after an unfocused reload.
    for (const [id, surface] of surfaces) {
      if (this.owner !== owner || this.input !== input) return
      if (this.appearanceSurfaces.has(id)) continue
      const entry = { surface, release: () => {} }
      this.appearanceSurfaces.set(id, entry)
      const release = this.runtime.registerAppearanceSurface(surface)
      if (this.appearanceSurfaces.get(id) === entry) entry.release = release
      else release()
    }
  }

  private releaseLifetime(): void {
    // Detach every resource before invoking external cleanup. A cleanup can
    // synchronously bind a new lifetime, including with the same owner object.
    this.lifetime++
    this.owner = null
    this.input = null
    this.desiredSignature = ''
    this.browserTabsSnapshotSignature = ''
    this.runtimeSelectionRevision = null
    const installed = [...this.installed.values()]
    this.installed.clear()
    const appearances = [...this.appearanceSurfaces.values()]
    this.appearanceSurfaces.clear()
    const unsubscribe = this.unsubscribeReady
    this.unsubscribeReady = null
    let failed = false, failure: unknown
    for (const cleanup of [...installed.map(entry => entry.cleanup),
      ...appearances.map(entry => entry.release), ...(unsubscribe ? [unsubscribe] : [])]) {
      try { cleanup() } catch (error) {
        if (!failed) { failed = true; failure = error }
      }
    }
    if (failed) throw failure
  }
}
