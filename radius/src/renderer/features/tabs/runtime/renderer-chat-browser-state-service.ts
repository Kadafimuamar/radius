import {
  rendererChatConversationService,
  type RendererChatConversationService,
} from '@renderer/features/chat/host/renderer-chat-conversation-service'
import {
  rendererProfilesStore,
  type RendererProfilesStore,
} from '@renderer/features/profiles/state/renderer-profiles-store'
import type { NativeBrowserShellTabsSource } from '@renderer/features/native-shell/native-browser-shell-tabs-source'
import {
  DEFAULT_CHAT_CHROME_TITLE,
  getBrowserShellWindowTitle,
  getBrowserTabChromeTitle,
} from '@renderer/features/tabs/lib/browser-tab-title'
import {
  registerTabDestroyedCleanup,
} from '@renderer/features/tabs/state/tab-destroyed-cleanup'
import {
  ensureFaviconDataUri,
  getCachedFaviconDataUri,
  subscribeFaviconCache,
} from '@renderer/shared/lib/favicon-cache'
import type { BrowserTab } from './browser-tab-model'
import { browserHostTabFromBrowserTab, browserViewContextFromTabSlots } from './renderer-chat-browser-projection'
export { browserHostTabFromBrowserTab, browserViewContextFromTabSlots } from './renderer-chat-browser-projection'

type ChatBrowserStateSource = Pick<NativeBrowserShellTabsSource, 'getSnapshot' | 'subscribe'>

type ChatBrowserStateConversations = Pick<
  RendererChatConversationService,
  | 'removeBrowserTab'
  | 'setActiveBrowserTabContext'
  | 'setActiveBrowserViewContext'
  | 'syncBrowserTabs'
>

export interface RendererChatBrowserStateHost {
  registerTabDestroyedCleanup: (
    tabId: number,
    cleanupKey: string,
    cleanup: () => void,
  ) => void
  setWindowTitle: (title: string) => void
}


/**
 * Projects Electron-owned tab and split state into the renderer chat model.
 *
 * This service owns synchronization lifetime only. It never edits tab order,
 * selection, or split state; every refresh re-reads the authoritative source.
 */
export class RendererChatBrowserStateService {
  private generation = 0
  private refreshRevision = 0
  private owner: object | null = null
  private source: ChatBrowserStateSource | null = null
  private unsubscribeSource: (() => void) | null = null
  private unsubscribeProfiles: (() => void) | null = null
  private unsubscribeFavicons: (() => void) | null = null
  // Raw favicons already sent to the resolver; failed lookups are not cached,
  // so retrying on every refresh would repeat IPC for an unresolvable icon.
  private readonly warmedFavicons = new Set<string>()

  constructor(
    private readonly profiles: Pick<RendererProfilesStore, 'getSnapshot' | 'subscribe'> =
      rendererProfilesStore,
    private readonly conversations: ChatBrowserStateConversations =
      rendererChatConversationService,
    private readonly host: RendererChatBrowserStateHost = {
      registerTabDestroyedCleanup,
      setWindowTitle: (title) => {
        if (typeof document !== 'undefined') document.title = title
      },
    },
    private readonly subscribeFavicons: typeof subscribeFaviconCache = subscribeFaviconCache,
  ) {}

  bind(owner: object, source: ChatBrowserStateSource): void {
    if (this.owner === owner && this.source === source) {
      this.refresh(this.generation)
      return
    }
    const generation = this.generation + 1
    this.stop()
    // Cleanup may synchronously install a newer binding.
    if (this.generation !== generation) return
    this.owner = owner
    this.source = source
    const refresh = () => this.refresh(generation)
    try {
      const unsubscribeSource = source.subscribe(refresh)
      if (!this.isCurrent(generation)) { unsubscribeSource(); return }
      this.unsubscribeSource = unsubscribeSource
      const unsubscribeProfiles = this.profiles.subscribe(refresh)
      if (!this.isCurrent(generation)) { unsubscribeProfiles(); return }
      this.unsubscribeProfiles = unsubscribeProfiles
      // Restored tabs carry only a raw favicon URL; re-sync once it resolves.
      const unsubscribeFavicons = this.subscribeFavicons(refresh)
      if (!this.isCurrent(generation)) { unsubscribeFavicons(); return }
      this.unsubscribeFavicons = unsubscribeFavicons
      refresh()
    } catch (error) {
      if (this.isCurrent(generation)) {
        try { this.stop() } catch { /* Preserve the original startup failure. */ }
      }
      throw error
    }
  }

  release(owner: object): boolean {
    if (this.owner !== owner) return false
    this.stop()
    return true
  }

  private isCurrent(generation: number): boolean {
    return this.generation === generation && this.source !== null
  }

  private refresh(generation: number): void {
    if (!this.isCurrent(generation)) return
    const revision = ++this.refreshRevision
    const current = () => this.isCurrent(generation) && this.refreshRevision === revision
    const snapshot = this.source?.getSnapshot()
    if (!snapshot || !current()) return
    const activeTab = snapshot.activeTabId === null
      ? snapshot.tabs.find((tab) => tab.active) ?? null
      : snapshot.tabs.find((tab) => tab.tabId === snapshot.activeTabId) ?? null
    const activeTabId = snapshot.activeTabId ?? activeTab?.tabId ?? null
    const browserViewContext = browserViewContextFromTabSlots(
      snapshot.tabSlots,
      activeTabId,
      snapshot.splitLayout.focusedCellId,
    )

    this.warmFavicons(snapshot.tabs, current)
    if (!current()) return
    this.conversations.syncBrowserTabs(snapshot.tabs.map(browserHostTabFromBrowserTab))
    if (!current()) return
    for (const tab of snapshot.tabs) {
      // Destruction belongs to the native tab, not this projection lifetime.
      this.host.registerTabDestroyedCleanup(
        tab.tabId,
        'chat-host:remove-browser-tab',
        () => this.conversations.removeBrowserTab(tab.tabId),
      )
      if (!current()) return
    }
    this.host.setWindowTitle(getBrowserShellWindowTitle(activeTab))
    if (!current()) return
    this.conversations.setActiveBrowserViewContext(browserViewContext)
    if (!current() || activeTabId === null) return
    const profileId = this.profiles.getSnapshot().currentProfile?.id ?? null
    if (!current()) return
    this.conversations.setActiveBrowserTabContext({
      browserTabId: activeTabId,
      profileId,
      label: getBrowserTabChromeTitle(activeTab, DEFAULT_CHAT_CHROME_TITLE),
    })
  }

  private warmFavicons(tabs: readonly BrowserTab[], current: () => boolean): void {
    for (const tab of tabs) {
      if (!current()) return
      const rawFavicon = tab.favicons?.[0]
      if (!rawFavicon || this.warmedFavicons.has(rawFavicon) || getCachedFaviconDataUri(rawFavicon)) continue
      this.warmedFavicons.add(rawFavicon)
      void ensureFaviconDataUri(rawFavicon).catch(() => undefined)
    }
  }

  private stop(): void {
    // Invalidate and detach before foreign cleanup can publish or rebind.
    this.generation++
    this.refreshRevision++
    const cleanups = [this.unsubscribeSource, this.unsubscribeProfiles, this.unsubscribeFavicons]
    this.unsubscribeSource = null
    this.unsubscribeProfiles = null
    this.unsubscribeFavicons = null
    this.warmedFavicons.clear()
    this.owner = null
    this.source = null
    let failed = false
    let firstError: unknown
    for (const cleanup of cleanups) {
      try { cleanup?.() } catch (error) {
        if (!failed) { failed = true; firstError = error }
      }
    }
    if (failed) throw firstError
  }
}

export const rendererChatBrowserStateService = new RendererChatBrowserStateService()
