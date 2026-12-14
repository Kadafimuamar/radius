import type { BrowserTabFaviconStatus, BrowserTabFaviconTheme } from './chat-page-favicon'

export type { BrowserTabFaviconStatus, BrowserTabFaviconTheme } from './chat-page-favicon'

// 'terminal-osc' marks titles taken live from the foreground app's OSC 0/2
// sequence; unlike 'terminal' context labels they must not be re-adopted once
// the app exits and the live title clears.
import type { BrowserTabDisplayTitleSource } from '@shared/tabs/browser-tab-display-types'
export type { BrowserTabDisplayTitleSource } from '@shared/tabs/browser-tab-display-types'

export type BrowserTabDisplayMetadata = {
  chatIndicators?: import('@shared/chat/inspector').ChatTabIndicators | null
  displayTitle?: string | null
  displayTitleSource?: BrowserTabDisplayTitleSource | null
  faviconOverride?: string | null
  faviconStatus?: BrowserTabFaviconStatus | null
  faviconBadgeColor?: string | null
  faviconTheme?: BrowserTabFaviconTheme | null
  hoverPreviewText?: string | null
  diffStats?: {
    additions: number
    deletions: number
  } | null
}
