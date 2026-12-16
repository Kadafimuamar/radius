// Renderer ↔ main IPC contract for the native site / page-info menu.
//
// The address-bar trigger button computes its on-screen rect, then asks
// the main process to display a real AppKit NSMenu anchored to that rect
// (HTML overlays don't paint above compositor-native `<contentview>`).
// The main process replies with the user's chosen action token; the
// renderer translates that into a `cv.*` namespace call.

export const SITE_MENU_SHOW_CHANNEL = 'browser-shell:site-menu:show'
export const SITE_MENU_SHOW_CERTIFICATE_CHANNEL = 'browser-shell:site-menu:show-certificate'

export type SiteMenuAction =
  | 'share'
  | 'copy-link'
  | 'toggle-ads'
  | 'toggle-auto-pip'
  | 'clear-cache'
  | 'clear-cookies'
  | 'open-advanced-settings'
  | 'open-threat-protection-settings'
  | 'prune-expired-threat-rules'
  | 'show-certificate'

export interface SiteMenuThreatProtectionSummary {
  enabled: boolean
  threatRuleCount: number
  allowRuleCount: number
  lookalikeTargetCount: number
  visitedLookalikeTargetCount: number
}

export interface SiteMenuShowRequest {
  /** The toolbar's quick actions card; omission preserves the permissions menu. */
  presentation?: 'page-actions'
  /** Refresh only this already-open native card; never reopen a dismissed card. */
  pageActionsSessionId?: string
  siteControls?: SiteControlsState
  /** Exact native-shell source identity; omitted by legacy DOM callers. */
  sourceTabId?: number
  sourceCellId?: string | null
  /** Full URL of the active tab. */
  url: string
  /** Display hostname rendered in the "Connection is secure" footer. */
  host: string
  /** True iff the URL scheme is `https:` or `wss:`. */
  secure: boolean
  /** Whether ads are currently blocked for this host. */
  adsBlocked: boolean
  /** Whether automatic Picture-in-Picture is effectively allowed for this site. */
  autoPip: boolean
  /** Profile-backed local threat protection state for read-only menu summary. */
  threatProtection?: SiteMenuThreatProtectionSummary
  /**
   * Anchor point in screen coordinates (Electron coords, origin top-left).
   * The main process converts to AppKit's bottom-left coordinate space.
   */
  screenX: number
  screenY: number
}

export interface SiteControlsState {
  /** null means unavailable, not Off. */
  adsBlocked: boolean | null
  autoPip: boolean | null
  developerMode: boolean | null
}

export type PageSiteControlCommand = 'refresh' | 'toggle-ads' | 'toggle-auto-pip' | 'toggle-developer-mode'

export interface SiteMenuShowResponse {
  action: SiteMenuAction | null
}

export interface SiteMenuShowCertificateRequest {
  /**
   * Native browser tab whose committed page's certificate to show. Main reads
   * the chain Chromium verified for that page (`webContents.getCertificate()`);
   * it never opens its own connection to the host.
   */
  tabId: number
}

export interface SiteMenuShowCertificateResponse {
  shown: boolean
  /**
   * Set when there is no certificate to show (unknown tab, page not loaded
   * over TLS, fork without `getCertificate`). The renderer surfaces this as a
   * console.warn — the panel itself just doesn't appear.
   */
  reason?: string
}
