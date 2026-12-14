import type { NativeBrowserShellBrowserTabViewport } from '@shared/native-shell/viewport-geometry-controller'

interface FocusWebContents {
  readonly id?: number
  isDestroyed(): boolean
  on(event: 'focus' | 'destroyed', listener: () => void): unknown
  removeListener(event: 'focus' | 'destroyed', listener: () => void): unknown
}

export interface NativeViewportFocusTab {
  id: number
  webContentsHandleId?: number
  webContents?: FocusWebContents | null
  focused?: boolean
  browserSurfaceHosted?: boolean
}

export interface NativeViewportFocusTarget {
  isDestroyed(): boolean
  getBrowserTabs(): readonly NativeViewportFocusTab[]
  getBrowserTab?(tabId: number): NativeViewportFocusTab | null
  focusBrowserTabViewport?(handleId: number): boolean
  setBrowserTabHighlighted(tabId: number, highlighted: boolean): NativeViewportFocusTab | null
  setBrowserTabViewports(viewports: NativeBrowserShellBrowserTabViewport[]): boolean
}

interface FocusSubscription {
  tabId: number
  webContents: FocusWebContents
  dispose(): void
}

/**
 * Input adapter for BrowserWindow-owned viewports, which have no DOM
 * contentview/guest-focus listener. Translate native page focus into a native
 * activation synchronously, before a following main-process Cmd+W. The map is
 * only a set of visible input subscriptions, never a second selection model.
 */
export class NativeBrowserShellViewportFocusController {
  private readonly subscriptions = new Map<number, FocusSubscription>()
  private visibleHandleIds: Set<number> | null = null
  private applyingViewports = false
  private activating = false
  private handingOff = false
  private pendingFocus: { tabId: number; page: FocusWebContents | null; removedHandleId?: number; authorize(): boolean; complete(): void } | null = null

  constructor(
    private readonly target: NativeViewportFocusTarget,
    private readonly reportFailure: (error: unknown) => void,
  ) {}

  /** Selection is already committed. Wait only for the exact viewport, never
   * activate again or focus a different tab when an old presentation arrives. */
  requestFocus(tabId: number | null, authorize: () => boolean, complete: () => void, removedHandleId?: number): void {
    this.pendingFocus = null
    if (tabId === null) return
    if (typeof this.target.getBrowserTab !== 'function' || typeof this.target.focusBrowserTabViewport !== 'function') {
      throw Error('Native selection requires targeted viewport focus APIs')
    }
    const tab = this.target.getBrowserTab(tabId)
    if (!tab || !authorize() || tab.focused !== true || tab.browserSurfaceHosted === true) return
    this.pendingFocus = { tabId, page: tab.webContents ?? null, removedHandleId, authorize, complete }
    this.flushFocus()
  }

  setViewports(viewports: readonly NativeBrowserShellBrowserTabViewport[]): boolean {
    this.applyingViewports = true
    try {
      // Ignore incidental focus while native views attach/reorder. Only focus
      // in the successfully hosted, visible pane set may activate a tab.
      const applied = this.target.setBrowserTabViewports([...viewports])
      if (!applied) {
        this.release()
        return false
      }
      const visible = new Set(viewports.filter((viewport) => viewport.visible)
        .map((viewport) => viewport.webContentsHandleId))
      // Resizing publishes geometry every frame. Subscription membership does
      // not change with bounds; do not serialize the whole native tab list on
      // that hot path.
      if (this.visibleHandleIds?.size === visible.size
        && [...visible].every((id) => this.visibleHandleIds?.has(id))) return true
      const tabs = visible.size > 1 ? this.target.getBrowserTabs() : []
      const eligible = new Map(tabs.flatMap((tab) => {
        const handleId = tab.webContentsHandleId
        return typeof handleId === 'number' && visible.has(handleId)
          && Number.isSafeInteger(tab.id) && tab.id > 0
          && tab.browserSurfaceHosted !== true && tab.webContents
          && !tab.webContents.isDestroyed()
          ? [[handleId, tab] as const] : []
      }))
      for (const [handleId, subscription] of this.subscriptions) {
        const tab = eligible.get(handleId)
        if (tab?.id !== subscription.tabId || tab?.webContents !== subscription.webContents) {
          subscription.dispose()
          this.subscriptions.delete(handleId)
          this.visibleHandleIds = null
        }
      }
      for (const [handleId, tab] of eligible) {
        if (this.subscriptions.has(handleId)) continue
        const webContents = tab.webContents
        if (!webContents) continue
        const onFocus = () => this.focus(handleId, subscription)
        const onDestroyed = () => {
          if (this.subscriptions.get(handleId) !== subscription) return
          subscription.dispose()
          this.subscriptions.delete(handleId)
          this.visibleHandleIds = null
        }
        const subscription: FocusSubscription = {
          tabId: tab.id, webContents,
          dispose: () => {
            webContents.removeListener('focus', onFocus)
            webContents.removeListener('destroyed', onDestroyed)
          },
        }
        this.subscriptions.set(handleId, subscription)
        webContents.on('focus', onFocus)
        webContents.on('destroyed', onDestroyed)
      }
      this.visibleHandleIds = visible
      return true
    } catch (error) {
      this.release()
      throw error
    } finally {
      this.applyingViewports = false
      this.flushFocus()
    }
  }

  release(): void {
    this.pendingFocus = null
    for (const subscription of this.subscriptions.values()) subscription.dispose()
    this.subscriptions.clear()
    this.visibleHandleIds = null
  }

  private flushFocus(): void {
    const pending = this.pendingFocus
    if (!pending || this.applyingViewports || this.handingOff) return
    this.handingOff = true
    try {
      const tab = this.target.isDestroyed() ? null : this.target.getBrowserTab?.(pending.tabId)
      if (!pending.authorize() || !tab || tab.focused !== true || tab.browserSurfaceHosted === true
        || tab.webContents?.isDestroyed() || pending.page && tab.webContents !== pending.page) {
        this.pendingFocus = null
        return
      }
      const handleId = tab.webContentsHandleId
      if (handleId === undefined) return
      // Native selection/promotion can already attach this page before our
      // geometry projection names it. Let the fork validate its current
      // binding, visibility and presentation owner; a stale JS visible set
      // must not postpone input until a later model publication. A genuinely
      // unbound page returns false below and retains the one pending handoff.
      // A surviving split pane can already be visible in the OLD layout.
      // Focusing it before the closed pane is removed loses the responder
      // again when native collapses/rebinds the remaining viewports.
      if (pending.removedHandleId !== undefined &&
        (!this.visibleHandleIds || this.visibleHandleIds.has(pending.removedHandleId))) return
      if (!this.target.focusBrowserTabViewport?.(handleId)) return
      // Native focus may synchronously cause reentrant presentation/selection.
      if (this.pendingFocus !== pending) return
      this.pendingFocus = null
      if (pending.authorize() && this.target.getBrowserTab?.(pending.tabId)?.focused === true) pending.complete()
    } catch (error) {
      this.pendingFocus = null
      this.reportFailure(error)
    } finally {
      this.handingOff = false
    }
  }

  private focus(handleId: number, subscription: FocusSubscription): void {
    if (this.applyingViewports || this.activating || this.target.isDestroyed()
      || this.subscriptions.get(handleId) !== subscription
      || subscription.webContents.isDestroyed()) return
    try {
      // Native selection/Space presentation already committed this focus.
      // Validate the exact page, not a serialized list of every background tab.
      // Non-active focus still uses the complete ambiguity/visible-set checks
      // below before it is allowed to activate a different pane.
      const focused = this.target.getBrowserTab?.(subscription.tabId)
      if (focused?.id === subscription.tabId && focused.webContentsHandleId === handleId
        && focused.webContents === subscription.webContents && focused.browserSurfaceHosted !== true
        && focused.focused === true) return
      const tabs = this.target.getBrowserTabs()
      const tab = tabs.find((candidate) => candidate.webContentsHandleId === handleId)
      if (tab?.id !== subscription.tabId || tab.webContents !== subscription.webContents
        || tab.browserSurfaceHosted === true) {
        subscription.dispose()
        this.subscriptions.delete(handleId)
        this.visibleHandleIds = null
        return
      }
      if (tab.focused === true) return
      const active = tabs.filter((candidate) => candidate.focused === true)
      // A delayed focus from an old/hidden slot must not reactivate it after
      // a tab switch. Both the current native active tab and the event source
      // must still belong to this visible pane set.
      const activeHandleId = active[0]?.webContentsHandleId
      if (active.length !== 1 || activeHandleId === undefined
        || !this.subscriptions.has(activeHandleId)) return
      this.activating = true
      // BrowserWindow commands use browser-tab identity, NOT the holder ID.
      const accepted = this.target.setBrowserTabHighlighted(tab.id, true)
      if (accepted?.id !== tab.id || accepted.focused !== true) {
        throw new Error(`Native split-pane activation was rejected for tab ${tab.id}.`)
      }
    } catch (error) {
      this.reportFailure(error)
    } finally {
      this.activating = false
    }
  }
}
