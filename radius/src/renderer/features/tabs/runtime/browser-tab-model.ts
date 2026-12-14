import type {
  BrowserTabDisplayTitleSource,
  BrowserTabFaviconStatus,
} from '@renderer/features/tabs/lib/browser-tab-display-metadata'
import type { ActiveGuestFocusMode } from '@renderer/features/tabs/lib/active-guest-focus'
import type { BrowserShellPersistedNavigationHistory } from '@shared/tabs/tab-session'

export type BrowserTabMediaCaptureState = {
  capturingAudio: boolean
  capturingVideo: boolean
  capturingTab: boolean
  capturingWindow: boolean
  capturingDisplay: boolean
  beingMirrored: boolean
  beingCaptured: boolean
}

export type BrowserTab = {
  chatIndicators?: import('@shared/chat/inspector').ChatTabIndicators | null
  tabId: number
  openerTabId: number
  webContentsId: number
  /** Actual Electron WebContents id when the renderer can resolve it. */
  rendererWebContentsId?: number | null
  browserTabId: number
  browserOpenerTabId: number
  browserWindowId: number
  url: string
  title: string
  displayTitle?: string | null
  displayTitleSource?: BrowserTabDisplayTitleSource | null
  faviconStatus?: BrowserTabFaviconStatus | null
  hoverPreviewText?: string | null
  diffStats?: {
    additions: number
    deletions: number
  } | null
  navigationHistory?: BrowserShellPersistedNavigationHistory
  active: boolean
  pinned: boolean
  highlighted: boolean
  groupId: number
  frozen: boolean
  discarded: boolean
  needsAttention: boolean
  autoDiscardable: boolean
  audible: boolean
  muted: boolean
  mediaCapture: BrowserTabMediaCaptureState
  materialized?: boolean
  loading: boolean
  loadProgress: number
  canGoBack: boolean
  canGoForward: boolean
  devToolsOpened: boolean
  favicons: string[]
  topEdgeColor?: string | null
  metadata?: unknown
}

export type BrowserState = {
  ready: boolean
  loading: boolean
  loadProgress: number
  canGoBack: boolean
  canGoForward: boolean
  devToolsOpened: boolean
  currentUrl: string
  title: string
  tabs: BrowserTab[]
}

export type BrowserTabSelectionOptions = {
  focus?: ActiveGuestFocusMode
  forceFocus?: boolean
  focusedCellId?: string | null
}

export type MoveTabToSidebarSlotOptions = {
  operationId?: string
  /** Native tab-strip revision captured by the source AppKit snapshot. */
  expectedRevision?: number
  /** Final native pin band selected by the drop target. */
  targetPinned?: boolean
  /** Block index inside the pinned band when `targetPinned` is true. */
  targetPinnedIndex?: number | null
  /**
   * Called inside the same flushSync that folds the accepted native snapshot.
   * Sidebar drag callers use this to relinquish preview transforms before the
   * committed DOM order becomes paintable.
   */
  onBeforeAuthoritativeSnapshotFold?: () => void
  /**
   * Tab the moving block should land next to, resolved at release time from
   * the same render-time frame that produced `newIndex`. When set, the commit
   * re-resolves the drop index against the live tab order.
   */
  anchorTabId?: number | null
  /** Whether the block lands before (default) or after `anchorTabId`. */
  anchorPosition?: 'before' | 'after'
}

export type MoveTabToSidebarSlotResult = {
  acceptedRevision: number
  acceptedLayoutRevision: number
}
