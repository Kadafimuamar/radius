import type { BrowserShellChatHostState } from '@renderer/features/chat/host/browser-shell-chat-host-state'
import type { NativeBrowserShellTabsSource } from '@renderer/features/native-shell/native-browser-shell-tabs-source'
import {
  internalPageProfilePayload,
} from '@renderer/features/profiles/renderer-internal-page-profile-service'
import {
  type RendererProfilesSnapshot,
} from '@renderer/features/profiles/state/renderer-profiles-store'
import {
  resolveAppearanceSnapshotForMode,
} from '@renderer/shared/appearance/renderer-appearance-store'
import type { BrowserShellPermissionMode } from '@shared/chat/contracts'
import type { AppearanceSnapshot } from '@shared/appearance/contracts'
import type { PiCodexIntelligenceLevel } from '@shared/pi/codex-runtime-settings'
import {
  type ChatCommandBridgeDeps,
} from '../hooks/chat-command-bridge'
import {
  type RendererChatInternalPageBridgeService,
} from './renderer-chat-internal-page-bridge-service'

type ChatInternalPageSource = Pick<NativeBrowserShellTabsSource, 'getSnapshot' | 'subscribe'>

type ChatInternalPageStaticDeps = Pick<
  ChatCommandBridgeDeps,
  | 'beginConversationTurn'
  | 'clearPendingSeedForBrowserTab'
  | 'getBrowserTabExtras'
  | 'markConversationMessageActivity'
  | 'openChatInCurrentTab'
  | 'openChatLink'
  | 'openChatSplit'
  | 'resolveChatContext'
  | 'selectConversationForTab'
  | 'setConversationFaviconStatus'
  | 'setConversationHoverPreviewText'
  | 'setPopoverPreviewTabId'
  | 'setRuntimeSelection'
  | 'updateConversationLabel'
  | 'updateConversationInputState'
>

interface RendererChatInternalPageStateSource<T> {
  getSnapshot: () => T
  subscribe: (listener: () => void) => () => void
}

export interface RendererChatInternalPageRuntimeBinding {
  source: ChatInternalPageSource
  focusContentViewGuestForTab: (tabId: number) => boolean
  setDefaultChatEffort: (effort: PiCodexIntelligenceLevel) => Promise<unknown>
  setDefaultChatPermissions: (permissionMode: BrowserShellPermissionMode) => Promise<unknown>
}

export interface RendererChatInternalPageRuntimeDependencies {
  appearance: RendererChatInternalPageStateSource<AppearanceSnapshot>
  available: () => boolean
  bridge: Pick<RendererChatInternalPageBridgeService, 'release' | 'update'>
  chatState: RendererChatInternalPageStateSource<BrowserShellChatHostState>
  profiles: RendererChatInternalPageStateSource<RendererProfilesSnapshot>
  staticDeps: ChatInternalPageStaticDeps
}

// Only these fields cross into page command dependencies. Transcript/history
// bookkeeping must not rescan the native tab list and reconcile every bridge.
const projectedChatKeys = [
  'activeBrowserViewContext', 'browserTabs', 'conversationFaviconStatusById',
  'pendingSeedByBrowserTabId', 'pendingSeedHtmlContentByBrowserTabId',
  'pendingSeedImageAttachmentsByBrowserTabId', 'pendingSeedMentionContextsByBrowserTabId',
  'runtimeSelectionRevision',
] as const satisfies readonly (keyof BrowserShellChatHostState)[]
type ProjectedChatState = Pick<BrowserShellChatHostState, typeof projectedChatKeys[number]>

interface ChatRuntimeLifetime {
  owner: object
  binding: RendererChatInternalPageRuntimeBinding | null
  releases: Array<() => void>
  projectedChatState: ProjectedChatState | null
  refreshRevision: number
}

/**
 * Window-lifetime transport host for Chromium-backed chat pages.
 *
 * It projects the latest authoritative tab snapshot and renderer service
 * stores into each page bridge. React no longer owns bridge installation,
 * appearance-ready listeners, or chat-state refresh timing.
 */
export class RendererChatInternalPageRuntimeService {
  private lifetime: ChatRuntimeLifetime | null = null
  private bindRevision = 0

  constructor(
    private readonly dependencies: RendererChatInternalPageRuntimeDependencies,
  ) {}

  bind(owner: object, binding: RendererChatInternalPageRuntimeBinding): void {
    const revision = ++this.bindRevision
    if (!this.dependencies.available()) {
      this.stop()
      return
    }
    if (this.lifetime?.owner !== owner || this.lifetime.binding?.source !== binding.source) {
      this.stop()
      // Cleanup may synchronously install a newer binding. Its ownership wins.
      if (this.bindRevision !== revision) return
      const lifetime: ChatRuntimeLifetime = { owner, binding, releases: [], projectedChatState: null, refreshRevision: 0 }
      this.lifetime = lifetime
      try {
        for (const source of [binding.source, this.dependencies.appearance,
          this.dependencies.chatState, this.dependencies.profiles]) {
          if (this.lifetime !== lifetime) return
          const release = source.subscribe(() => this.refresh(lifetime, source === this.dependencies.chatState))
          if (this.lifetime === lifetime) lifetime.releases.push(release)
          else release()
        }
      } catch (error) {
        if (this.lifetime === lifetime) {
          try { this.stop() } catch { /* Preserve the subscription failure. */ }
        }
        throw error
      }
    } else {
      this.lifetime.binding = binding
    }
    if (this.bindRevision === revision && this.lifetime) this.refresh(this.lifetime)
  }

  release(owner: object): boolean {
    if (this.lifetime?.owner !== owner) return false
    this.bindRevision++
    this.stop()
    return true
  }

  private refresh(lifetime: ChatRuntimeLifetime, chatOnly = false): void {
    if (this.lifetime !== lifetime) return
    const { owner, binding } = lifetime
    if (!binding) return
    let revision = lifetime.refreshRevision
    const current = () => this.lifetime === lifetime && lifetime.binding === binding && lifetime.refreshRevision === revision
    const chatState = this.dependencies.chatState.getSnapshot()
    if (!current()) return
    const projected = lifetime.projectedChatState
    if (chatOnly && projected && projectedChatKeys.every(key => projected[key] === chatState[key])) return
    revision = ++lifetime.refreshRevision
    const snapshot = binding.source.getSnapshot()
    if (!current()) return
    const activeTab = snapshot.activeTabId === null
      ? snapshot.tabs.find((tab) => tab.active) ?? null
      : snapshot.tabs.find((tab) => tab.tabId === snapshot.activeTabId) ?? null
    const activeWebContents = activeTab
      ? snapshot.getWebContentsById(activeTab.tabId)
      : null
    if (!current()) return
    const currentProfile = this.dependencies.profiles.getSnapshot().currentProfile
    if (!current()) return
    const appearanceSnapshot = resolveAppearanceSnapshotForMode(
      this.dependencies.appearance.getSnapshot(),
      currentProfile?.offTheRecord === true ? 'private' : 'standard',
    )
    if (!current()) return

    // Retain the small projection, not the whole conversation/history graph.
    // Reserve it before update(), whose ready callbacks can publish recursively.
    const nextProjection = Object.fromEntries(projectedChatKeys.map(key => [key, chatState[key]])) as ProjectedChatState
    lifetime.projectedChatState = nextProjection
    try { this.dependencies.bridge.update(owner, {
      activeTab,
      activeWebContents,
      tabs: snapshot.tabs,
      getWebContentsById: snapshot.getWebContentsById,
      deps: {
        ...this.dependencies.staticDeps,
        activeBrowserViewContext: chatState.activeBrowserViewContext,
        appearanceSnapshot,
        browserTabs: chatState.browserTabs,
        conversationFaviconStatusById: chatState.conversationFaviconStatusById,
        currentProfileId: currentProfile?.id ?? null,
        focusContentViewGuestForTab: binding.focusContentViewGuestForTab,
        getWebContentsById: snapshot.getWebContentsById,
        pendingSeedByBrowserTabId: chatState.pendingSeedByBrowserTabId,
        pendingSeedHtmlContentByBrowserTabId: chatState.pendingSeedHtmlContentByBrowserTabId,
        pendingSeedImageAttachmentsByBrowserTabId: chatState.pendingSeedImageAttachmentsByBrowserTabId,
        pendingSeedMentionContextsByBrowserTabId: chatState.pendingSeedMentionContextsByBrowserTabId,
        profilePayload: internalPageProfilePayload(currentProfile),
        setDefaultChatEffort: binding.setDefaultChatEffort,
        setDefaultChatPermissions: binding.setDefaultChatPermissions,
      },
      runtimeSelectionRevision: chatState.runtimeSelectionRevision,
    }) } catch (error) {
      if (lifetime.projectedChatState === nextProjection) lifetime.projectedChatState = null
      throw error
    }
  }

  private stop(): void {
    const lifetime = this.lifetime
    if (!lifetime) return
    // Fence refresh before cleanup: releasing a bridge can synchronously
    // publish store changes or complete an already-dispatched notification.
    this.lifetime = null
    lifetime.binding = null
    lifetime.projectedChatState = null
    const releases = lifetime.releases.splice(0)
    // Retire the bridge before a subscription's cleanup can bind the same
    // product owner again. Always release all handles, even after an exception.
    let failed = false, failure: unknown
    for (const release of [() => this.dependencies.bridge.release(lifetime.owner), ...releases]) {
      try { release() } catch (error) {
        if (!failed) { failed = true; failure = error }
      }
    }
    if (failed) throw failure
  }
}
