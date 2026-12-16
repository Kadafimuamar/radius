import type { BrowserTabContext, ChatAttachment, MentionContextDescriptor } from '@inspector/contracts'
import type {
  BrowserShellBrowserViewContext,
  BrowserShellRuntimeSelection,
} from '@shared/chat/contracts'
import {
  PI_CODEX_DEFAULT_INTELLIGENCE_LEVEL,
  PI_CODEX_DEFAULT_SPEED,
  parsePiCodexIntelligenceLevel,
  parsePiCodexSpeed,
} from '@shared/pi/codex-runtime-settings'
import type { BrowserTabFaviconStatus } from '@renderer/features/tabs/lib/browser-tab-display-metadata'
import {
  clampRuntimeIntelligenceLevelForRuntimeModel,
  clampRuntimeSpeedForRuntimeModel,
  credentialSourceForRuntimeModel,
  defaultModelForProvider,
} from '../runtime/browser-shell-runtime-provider-data'
import {
  normalizeBrowserShellRuntimeProvider,
} from '../runtime/browser-shell-runtime-selection'
import {
  loadInitialChatConversationsState,
  type ChatConversationsState,
} from '../context/chat-conversations-state'
import type { ChatHostReducerDeps } from './browser-shell-chat-host-reducer'

export interface BrowserShellHostBrowserTab {
  tabId: number
  browserTabId?: number
  title: string
  url: string
  favicon?: string
  active: boolean
}

// Runtime objects are immutable in host state. A local composer change creates
// a new object, while one loaded from storage can be refreshed on the next open
// and may only backfill an absent database value.
export const conversationRuntimePersistence = new WeakMap<Partial<BrowserShellRuntimeSelection>, 'cached' | 'saved'>()

export type RuntimeSelectionByConversationId = Record<
  string,
  Partial<BrowserShellRuntimeSelection>
>

export type BrowserShellChatHostState = ChatConversationsState & {
  activeBrowserTabId: number | null
  activeBrowserViewContext: BrowserShellBrowserViewContext | null
  pendingSeedByBrowserTabId: Record<number, string | null>
  pendingSeedMentionContextsByBrowserTabId: Record<number, MentionContextDescriptor[]>
  pendingSeedHtmlContentByBrowserTabId: Record<number, string | undefined>
  pendingSeedImageAttachmentsByBrowserTabId: Record<number, ChatAttachment[]>
  browserTabs: BrowserShellHostBrowserTab[]
  runtimeByConversationId: RuntimeSelectionByConversationId
  runtimeSelectionRevision: number
  dismissedCurrentTabByConversationId: Record<string, true>
  displayedCurrentTabByConversationId: Record<
    string,
    { url: string; title: string; tabId?: string; favicon?: string }
  >
  conversationFaviconStatusById: Record<
    string,
    BrowserTabFaviconStatus | null | undefined
  >
  conversationHoverPreviewTextById: Record<string, string | null | undefined>
}

export const CHAT_HOST_REDUCER_DEPS: ChatHostReducerDeps = {
  normalizeRuntimeProvider: normalizeBrowserShellRuntimeProvider,
  defaultModelForProvider,
  credentialSourceForRuntimeModel,
  defaultIntelligenceLevel: PI_CODEX_DEFAULT_INTELLIGENCE_LEVEL,
  defaultSpeed: PI_CODEX_DEFAULT_SPEED,
  normalizeIntelligenceLevel: (level, model) => (
    model
      ? clampRuntimeIntelligenceLevelForRuntimeModel(model, level)
      : parsePiCodexIntelligenceLevel(level)
  ),
  normalizeSpeed: (speed, model) => (
    model ? clampRuntimeSpeedForRuntimeModel(model, speed) : parsePiCodexSpeed(speed)
  ),
}

export function createInitialBrowserShellChatHostState(): BrowserShellChatHostState {
  const persisted = loadInitialChatConversationsState()
  return {
    ...persisted,
    activeBrowserTabId: null,
    activeBrowserViewContext: null,
    pendingSeedByBrowserTabId: {},
    pendingSeedMentionContextsByBrowserTabId: {},
    pendingSeedHtmlContentByBrowserTabId: {},
    pendingSeedImageAttachmentsByBrowserTabId: {},
    browserTabs: [],
    runtimeSelectionRevision: 0,
    dismissedCurrentTabByConversationId: persisted.dismissedCurrentTabByConversationId ?? {},
    displayedCurrentTabByConversationId: persisted.displayedCurrentTabByConversationId ?? {},
    conversationFaviconStatusById: {},
    conversationHoverPreviewTextById: {},
  }
}

export function browserTabContextFromHostTab(
  tab: BrowserShellHostBrowserTab,
): BrowserTabContext {
  return {
    tabId: String(tab.tabId),
    title: tab.title || 'Untitled',
    url: tab.url || '',
    ...(tab.favicon ? { favicon: tab.favicon } : {}),
  }
}
