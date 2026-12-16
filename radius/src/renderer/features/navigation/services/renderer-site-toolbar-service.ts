import type { NativeBrowserShellAnchorRect } from '@shared/native-shell/contracts'
import type {
  SiteMenuAction,
  SiteMenuShowRequest,
  SiteMenuShowResponse,
  SiteControlsState,
  PageSiteControlCommand,
} from '@shared/site-menu/contracts'

type SecurityCapableWebContents = {
  security?: {
    getThreatProtectionState?: () => Promise<{
      enabled?: boolean
      rules?: unknown[]
      allowRules?: unknown[]
      lookalikeTargets?: unknown[]
      visitedLookalikeTargets?: unknown[]
    }>
    pruneExpiredThreatRules?: () => Promise<number>
    pruneExpiredThreatAllowRules?: () => Promise<number>
  }
}

export interface RendererSiteToolbarTarget {
  tabId: number
  url: string
  webContents: SecurityCapableWebContents | null
  copyLink: () => Promise<void>
  share: () => Promise<void>
  clearCache: () => Promise<void>
  clearCookies: () => Promise<void>
  getAdsBlocked: () => Promise<boolean>
  setAdsBlocked: (blocked: boolean) => Promise<void>
  getAutoPipEnabled: () => Promise<boolean>
  setAutoPipEnabled: (enabled: boolean) => Promise<void>
  getDeveloperModeEnabled?: () => Promise<boolean>
  setDeveloperModeEnabled?: (enabled: boolean) => Promise<void>
  openAdvancedSettings: () => void
  openThreatProtectionSettings: () => Promise<void> | void
}

export interface RendererSiteToolbarSnapshot {
  menuOpen: boolean
  revision: number
  tabId: number | null
}

export interface RendererSiteToolbarHost {
  getWindowScreenOrigin: () => { x: number; y: number }
  showMenu: (request: SiteMenuShowRequest) => Promise<SiteMenuShowResponse>
  showCertificate: (tabId: number) => Promise<{ shown: boolean; reason?: string }>
}

function createWindowRendererSiteToolbarHost(): RendererSiteToolbarHost {
  return {
    getWindowScreenOrigin: () => ({ x: window.screenX, y: window.screenY }),
    showMenu: (request) => window.browserShell.showSiteMenu(request),
    showCertificate: (tabId) => window.browserShell.showSiteCertificatePanel({ tabId }),
  }
}

function snapshotsEqual(
  left: RendererSiteToolbarSnapshot,
  right: RendererSiteToolbarSnapshot,
): boolean {
  return left.tabId === right.tabId && left.menuOpen === right.menuOpen
}

/**
 * Window-lifetime site-menu service for AppKit browser chrome. It owns only
 * transient command presentation; URL, content settings, storage, cookies,
 * and threat-protection state remain authoritative in the target WebContents.
 */
export class RendererSiteToolbarService {
  private target: RendererSiteToolbarTarget | null = null
  private targetGeneration = 0
  private menuOpen = false
  // Pending writes belong to a document target, not the current selection.
  // Switching A -> B -> A must still wait for A's original write.
  private readonly pageActionSettlements = new Map<string, Promise<void>>()
  private readonly listeners = new Set<() => void>()
  private snapshot: RendererSiteToolbarSnapshot = {
    menuOpen: false,
    revision: 0,
    tabId: null,
  }

  constructor(
    private readonly host: RendererSiteToolbarHost = createWindowRendererSiteToolbarHost(),
  ) {}

  readonly getSnapshot = (): RendererSiteToolbarSnapshot => this.snapshot

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  updateTarget(target: RendererSiteToolbarTarget | null): void {
    const normalizedTarget = target ? { ...target, url: target.url.trim() } : null
    const sourceChanged = this.target?.tabId !== normalizedTarget?.tabId ||
      this.target?.url !== normalizedTarget?.url ||
      this.target?.webContents !== normalizedTarget?.webContents
    this.target = normalizedTarget
    if (!sourceChanged) return
    this.targetGeneration += 1
    this.menuOpen = false
    this.publish()
  }

  release(): void {
    this.targetGeneration += 1
    this.target = null
    this.menuOpen = false
    this.publish()
  }

  openMenuFromShortcut(tabId: number): Promise<boolean> {
    // The native host resolves sourceTabId to the actual site control, including
    // split panes. No renderer geometry exists for that AppKit-owned button.
    return this.openMenu(tabId, { x: 0, y: 0, width: 0, height: 0 }, null, 'page-actions')
  }

  /** An exact document/session command from the native card, never the next active tab. */
  async performPageAction(tabId: number, url: string, command: PageSiteControlCommand,
    sessionId: string, sourceCellId: string | null): Promise<boolean> {
    const target = this.target
    const generation = this.targetGeneration
    const mutating = command !== 'refresh'
    const targetKey = JSON.stringify([tabId, url])
    if (!target || target.tabId !== tabId || target.url !== url || !/^https?:\/\//i.test(url) ||
        (mutating && this.pageActionSettlements.has(targetKey))) return false
    let settle = () => {}
    let settlement: Promise<void> | undefined
    if (mutating) {
      settlement = new Promise<void>(resolve => { settle = resolve })
      this.pageActionSettlements.set(targetKey, settlement)
    }
    try {
      if (!mutating) await this.waitForPageAction(target)
      if (!this.isCurrent(target, generation)) return false
      const controls = await this.readSiteControls(target)
      if (!this.isCurrent(target, generation)) return false
      switch (command) {
        case 'toggle-ads':
          if (controls.adsBlocked === null) return false
          await target.setAdsBlocked(!controls.adsBlocked)
          return true
        case 'toggle-auto-pip':
          if (controls.autoPip === null) return false
          await target.setAutoPipEnabled(!controls.autoPip)
          return true
        case 'toggle-developer-mode':
          if (controls.developerMode === null || !target.setDeveloperModeEnabled) return false
          await target.setDeveloperModeEnabled(!controls.developerMode)
          return true
        case 'refresh': {
          const { host, secure } = this.describeUrl(url)
          await this.host.showMenu({ presentation: 'page-actions', pageActionsSessionId: sessionId,
            sourceTabId: tabId, sourceCellId, url, host, secure, siteControls: controls,
            adsBlocked: controls.adsBlocked ?? false, autoPip: controls.autoPip ?? false, screenX: 0, screenY: 0 })
          return this.isCurrent(target, generation)
        }
      }
      return false
    } catch (error) {
      console.error('[browser-shell] site control failed', error)
      return false
    } finally {
      // Update the existing native card after success or failure. Never reopen
      // it: the host validates the original session, tab, pane and document.
      if (mutating && this.isCurrent(target, generation)) {
        try {
          const controls = await this.readSiteControls(target)
          if (this.isCurrent(target, generation)) {
            const { host, secure } = this.describeUrl(url)
            await this.host.showMenu({ presentation: 'page-actions', pageActionsSessionId: sessionId,
              sourceTabId: tabId, sourceCellId, url, host, secure, siteControls: controls,
              adsBlocked: controls.adsBlocked ?? false, autoPip: controls.autoPip ?? false, screenX: 0, screenY: 0 })
          }
        } catch (error) {
          console.error('[browser-shell] site control readback failed', error)
        }
      }
      if (settlement && this.pageActionSettlements.get(targetKey) === settlement) this.pageActionSettlements.delete(targetKey)
      settle()
    }
  }

  private async readSiteControls(target: RendererSiteToolbarTarget): Promise<SiteControlsState> {
    const read = async (get?: () => Promise<boolean>): Promise<boolean | null> => {
      try {
        const value = await get?.()
        return typeof value === 'boolean' ? value : null
      } catch { return null }
    }
    const [adsBlocked, autoPip, developerMode] = await Promise.all([
      read(target.getAdsBlocked), read(target.getAutoPipEnabled), read(target.getDeveloperModeEnabled),
    ])
    return { adsBlocked, autoPip, developerMode }
  }

  private async waitForPageAction(target: RendererSiteToolbarTarget): Promise<void> {
    const key = JSON.stringify([target.tabId, target.url])
    let pending: Promise<void> | undefined
    while ((pending = this.pageActionSettlements.get(key))) await pending
  }

  async openMenu(
    tabId: number,
    anchorRect: NativeBrowserShellAnchorRect,
    sourceCellId: string | null = null,
    presentation?: 'page-actions',
  ): Promise<boolean> {
    if (this.menuOpen) return false
    const target = this.target
    if (!target || target.tabId !== tabId || !target.url) return false

    const generation = this.targetGeneration
    this.menuOpen = true
    this.publish()
    try {
      await this.waitForPageAction(target)
      if (!this.isCurrent(target, generation)) return false
      const siteControls = presentation === 'page-actions' ? await this.readSiteControls(target) : undefined
      const [adsBlocked, autoPip, threatProtection] = siteControls
        ? [siteControls.adsBlocked ?? false, siteControls.autoPip ?? false, undefined] as const
        : await Promise.all([
        target.getAdsBlocked().catch(() => false),
        target.getAutoPipEnabled().catch(() => false),
        this.readThreatProtection(target.webContents),
      ])
      if (!this.isCurrent(target, generation)) return false

      const { host, secure } = this.describeUrl(target.url)
      const origin = this.host.getWindowScreenOrigin()
      const result = await this.host.showMenu({
        ...(presentation ? { presentation } : {}),
        ...(siteControls ? { siteControls } : {}),
        sourceTabId: tabId,
        sourceCellId,
        url: target.url,
        host,
        secure,
        adsBlocked,
        autoPip,
        threatProtection,
        screenX: Math.round(origin.x + anchorRect.x),
        screenY: Math.round(origin.y + anchorRect.y + anchorRect.height + 4),
      })
      if (!this.isCurrent(target, generation)) return false
      await this.dispatch(target, result.action)
      return true
    } catch (error) {
      console.error('[browser-shell] native site menu failed', error)
      return false
    } finally {
      if (generation === this.targetGeneration) {
        this.menuOpen = false
        this.publish()
      }
    }
  }

  private isCurrent(target: RendererSiteToolbarTarget, generation: number): boolean {
    return generation === this.targetGeneration &&
      this.target?.tabId === target.tabId &&
      this.target.url === target.url &&
      this.target.webContents === target.webContents
  }

  private describeUrl(url: string): { host: string; secure: boolean } {
    try {
      const parsed = new URL(url)
      return {
        host: parsed.hostname,
        secure: parsed.protocol === 'https:' || parsed.protocol === 'wss:',
      }
    } catch {
      return { host: '', secure: false }
    }
  }

  private async readThreatProtection(
    webContents: SecurityCapableWebContents | null,
  ): Promise<SiteMenuShowRequest['threatProtection']> {
    try {
      const state = await webContents?.security?.getThreatProtectionState?.()
      if (!state) return undefined
      return {
        enabled: Boolean(state.enabled),
        threatRuleCount: Array.isArray(state.rules) ? state.rules.length : 0,
        allowRuleCount: Array.isArray(state.allowRules) ? state.allowRules.length : 0,
        lookalikeTargetCount: Array.isArray(state.lookalikeTargets)
          ? state.lookalikeTargets.length
          : 0,
        visitedLookalikeTargetCount: Array.isArray(state.visitedLookalikeTargets)
          ? state.visitedLookalikeTargets.length
          : 0,
      }
    } catch {
      return undefined
    }
  }

  private async dispatch(
    target: RendererSiteToolbarTarget,
    action: SiteMenuAction | null,
  ): Promise<void> {
    switch (action) {
      case null:
        return
      case 'share':
        await target.share()
        return
      case 'copy-link':
        await target.copyLink()
        return
      case 'toggle-ads':
        await target.setAdsBlocked(!(await target.getAdsBlocked()))
        return
      case 'toggle-auto-pip':
        await target.setAutoPipEnabled(!(await target.getAutoPipEnabled()))
        return
      case 'clear-cache':
        await target.clearCache()
        return
      case 'clear-cookies':
        await target.clearCookies()
        return
      case 'open-advanced-settings':
        target.openAdvancedSettings()
        return
      case 'open-threat-protection-settings':
        await target.openThreatProtectionSettings()
        return
      case 'prune-expired-threat-rules':
        await target.webContents?.security?.pruneExpiredThreatRules?.()
        await target.webContents?.security?.pruneExpiredThreatAllowRules?.()
        return
      case 'show-certificate': {
        const result = await this.host.showCertificate(target.tabId)
        if (!result.shown && result.reason) {
          console.warn('[browser-shell] certificate panel unavailable', result.reason)
        }
      }
    }
  }

  private publish(): void {
    const candidate = {
      menuOpen: this.menuOpen,
      revision: this.snapshot.revision,
      tabId: this.target?.tabId ?? null,
    }
    if (snapshotsEqual(this.snapshot, candidate)) return
    this.snapshot = { ...candidate, revision: this.snapshot.revision + 1 }
    for (const listener of this.listeners) listener()
  }
}

export const rendererSiteToolbarService = new RendererSiteToolbarService()
