import type { BrowserShellBrowserViewContext } from '@shared/chat/contracts'
import type { BrowserShellChatHostState, BrowserShellHostBrowserTab } from '@renderer/features/chat/host/browser-shell-chat-host-state'
import { getBrowserTabChromeTitle } from '@renderer/features/tabs/lib/browser-tab-title'
import { tabTitleOverrideFromMetadata } from '@renderer/features/tabs/lib/tab-title-override-metadata'
import { tabSlotViews, type TabSlotView } from '@renderer/features/tabs/lib/tab-slots'
import { getCachedFaviconDataUri } from '@renderer/shared/lib/favicon-cache'
import { toUserFacingInternalPageUrl } from '@shared/internal-pages/urls'
import type { BrowserTab } from './browser-tab-model'

export type ChatHostBrowserProjection = Pick<BrowserShellChatHostState,
  'activeBrowserTabId' | 'activeBrowserViewContext' | 'browserTabs'>

export function browserHostTabFromBrowserTab(tab: BrowserTab): BrowserShellHostBrowserTab {
  const rawFavicon = tab.favicons?.[0]
  return {
    tabId: tab.tabId,
    title: getBrowserTabChromeTitle(tab),
    url: tab.url,
    favicon: rawFavicon ? getCachedFaviconDataUri(rawFavicon) : undefined,
    active: tab.active,
  }
}

export function browserViewContextFromTabSlots(
  tabSlots: readonly TabSlotView[],
  activeTabId: number | null,
  focusedCellId: string | null,
): BrowserShellBrowserViewContext | null {
  const focusedSlot = focusedCellId
    ? tabSlots.find((slot) => slot.leaves.some((leaf) => leaf.id === focusedCellId))
    : null
  const activeSlot = focusedSlot
    ?? tabSlots.find((slot) => slot.active)
    ?? (activeTabId === null
      ? null
      : tabSlots.find((slot) => slot.leaves.some((leaf) => leaf.tabId === activeTabId)))
    ?? null
  if (!activeSlot) return null

  const visibleBrowserTabIds: number[] = []
  const visible = new Set<number>()
  for (const leaf of activeSlot.leaves) {
    if (visible.has(leaf.tabId)) continue
    visible.add(leaf.tabId)
    visibleBrowserTabIds.push(leaf.tabId)
  }
  if (visibleBrowserTabIds.length === 0) return null

  const activeTabIsVisible = activeTabId !== null && visible.has(activeTabId)
  const focusedLeaf = focusedCellId
    ? activeSlot.leaves.find((leaf) => leaf.id === focusedCellId)
    : undefined
  return {
    id: `tab-slot:${activeSlot.slotId}`,
    slotId: activeSlot.slotId,
    focusedBrowserTabId: focusedLeaf?.tabId ?? (
      activeTabIsVisible ? activeTabId : visibleBrowserTabIds[0] ?? null
    ),
    visibleBrowserTabIds,
  }
}

/** Cold restoration has no mounted tab projection yet. Project the latest
 * cached native payload in one pass, without native queries, handle adoption,
 * favicon fetches, browser mutations or replaying the checkpoint's tab state. */
export function chatBrowserProjectionFromNativeSnapshot(
  snapshot: BrowserShellElectronWebContentsCurrentWindowSnapshot,
): ChatHostBrowserProjection {
  if (!snapshot.membershipComplete) throw new Error('Chat restoration requires complete native membership.')
  const states = new Map(snapshot.states.map(state => [state.id, state]))
  const browserTabs = snapshot.ids.map(tabId => {
    const state = states.get(tabId)
    if (!state) throw new Error('Chat restoration requires complete native tab observations.')
    const url = toUserFacingInternalPageUrl(state.url ?? '')
    const rawFavicon = state.favicons?.[0]
    return {
      tabId,
      title: getBrowserTabChromeTitle({ title: state.title, url,
        displayTitle: tabTitleOverrideFromMetadata(state.metadata) }),
      url,
      favicon: typeof rawFavicon === 'string' ? getCachedFaviconDataUri(rawFavicon) : undefined,
      active: tabId === snapshot.activeTabId,
    }
  })
  return {
    activeBrowserTabId: snapshot.activeTabId,
    activeBrowserViewContext: browserViewContextFromTabSlots(
      tabSlotViews(snapshot.layout), snapshot.activeTabId, snapshot.layout.focusedCellId),
    browserTabs,
  }
}
