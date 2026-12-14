import { validateBrowserCursorInput } from '../cursor/activity-scope.ts'
import { recordBrowserMetric } from '../telemetry/scope.ts'
import { acquireBackgroundRendering, hasOtherBackgroundRenderingUsers } from './background-rendering.ts'
import { javaScriptDialogs, readOrNativeDialog } from '../../dialogs/javascript-dialog-registry.ts'
import type { WebContents } from 'electron'

import { withTimeout } from '../operations/browser-harness-utils.ts'
import type { PaneSize } from '../page-session/viewport-emulation.ts'
import {
  computeDesktopViewportPlan,
  isDesktopViewportEnabled,
  paneSizeFrom,
  type DesktopViewportPlan,
  type ViewportEmulationParams,
} from '../page-session/viewport-emulation.ts'
import {
  setBrowserHarnessRendererTabIdentity,
  type BrowserHarnessRendererTabIdentity,
} from './renderer-tab-identity.ts'

export type AgentPageKind = 'owned' | 'borrowed'
export type AgentPagePresentation = 'projected' | 'headless'
export type AgentPageState = 'creating' | 'ready' | 'destroyed'

/**
 * The slice of `BrowserPageSession` the page layer depends on. Structural so
 * tests can drive the navigation/emulation contract with a fake CDP session.
 */
export type AgentPageCdp = {
  sendJson(method: string, params?: Record<string, unknown>): Promise<unknown>
  evaluatePageFunction(
    source: string | ((...args: never[]) => unknown),
    args?: unknown[],
    options?: { world?: 'main' | 'isolated'; readonly?: boolean },
  ): Promise<unknown>
  waitForLoadState(state?: 'load' | 'domcontentloaded', timeoutMs?: number): Promise<void>
  detach(): Promise<void>
  /** Harness-owned device-metrics override; `inputScale` rescales CDP input coordinates. */
  applyViewportEmulation(params: ViewportEmulationParams, inputScale?: number): Promise<void>
  clearViewportEmulation(): Promise<void>
  /** Network buffer only: collect this tab's data responses until the returned release runs. */
  acquireNetworkCollection?(): Promise<() => Promise<void>>
}

/**
 * Layout size forced onto non-visible agent pages. A page that is not the
 * active visible tab has no laid-out render widget, so without this
 * `Page.getLayoutMetrics` reports `viewport {0,0}` and screenshots have no
 * surface to capture. Forcing device metrics gives the page a real viewport
 * (the same technique headless Chrome uses).
 */
export const AGENT_PAGE_VIEWPORT = { width: 1440, height: 900, deviceScaleFactor: 1 }

const DEFAULT_NAVIGATE_TIMEOUT_MS = 30_000
/** Document state a navigation resolves at. `commit` = main-frame navigation committed. */
export type AgentPageNavigationWaitUntil = 'commit' | 'domcontentloaded' | 'load'
export const DEFAULT_NAVIGATE_WAIT_UNTIL: AgentPageNavigationWaitUntil = 'domcontentloaded'

type NavigationProgress = {
  committed: boolean
  domReady: boolean
  waiters: Set<() => void>
  dispose: () => void
}

/**
 * A navigation that did not reach the requested state within its budget. The
 * message tells the model whether the navigation committed (so it reads the
 * page instead of re-navigating) and the fields carry the same facts for
 * callers that build structured results.
 */
export class AgentPageNavigationTimeoutError extends Error {
  readonly navigationCommitted: boolean
  readonly currentUrl: string
  readonly targetUrl: string
  readonly waitUntil: AgentPageNavigationWaitUntil

  constructor(input: {
    url: string
    label: string
    timeoutMs: number
    waitUntil: AgentPageNavigationWaitUntil
    committed: boolean
    currentUrl: string
  }) {
    const where = input.currentUrl ? ` Current page URL: ${input.currentUrl}.` : ''
    super(input.committed
      ? `${input.label} timed out after ${input.timeoutMs}ms waiting for ${input.waitUntil}; the navigation to ${input.url} already committed and the document is still loading.${where} Do not navigate again: read the page or wait for the element you need.`
      : `${input.label} timed out after ${input.timeoutMs}ms; the navigation to ${input.url} has not committed.${where} The request may still complete; observe the page before retrying.`)
    this.name = 'AgentPageNavigationTimeoutError'
    this.navigationCommitted = input.committed
    this.currentUrl = input.currentUrl
    this.targetUrl = input.url
    this.waitUntil = input.waitUntil
  }
}

function isNavigationTimeout(error: unknown, label: string): boolean {
  if (error instanceof AgentPageNavigationTimeoutError) return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  return message.startsWith(`${label} timed out after `)
}

export const AGENT_PAGE_CLAIM_READY_TIMEOUT_MS = 10_000
const AGENT_PAGE_CLAIM_READY_POLL_MS = 50
const AGENT_PAGE_CLAIM_PROBE_TIMEOUT_MS = 500
const AGENT_PAGE_BACKGROUND_EMULATION_TIMEOUT_MS = 2_000
const AGENT_PAGE_DESKTOP_VIEWPORT_PROBE_TIMEOUT_MS = 1_000
const AGENT_PAGE_DESKTOP_VIEWPORT_APPLY_TIMEOUT_MS = 2_000
const AGENT_PAGE_PANE_RESIZE_DEBOUNCE_MS = 250

function normalizedUrl(raw: string): string {
  try {
    const parsed = new URL(raw)
    parsed.hash = ''
    return `${parsed.origin}${parsed.pathname}${parsed.search}`
  } catch {
    return raw
  }
}

function isPlaceholderDocumentUrl(raw: string): boolean {
  const value = raw.trim()
  return (
    value === '' ||
    value === 'about:blank' ||
    value === 'about:srcdoc' ||
    value.startsWith('browser-shell://newtab') ||
    value.startsWith('radius://newtab')
  )
}

function normalizedHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, '')
}

/**
 * A restored external page may redirect while it wakes (for example to a
 * login or anti-bot challenge), so readiness cannot require exact URL
 * equality. It must, however, reject the temporary blank/new-tab document
 * that exists before the deferred restore navigation commits.
 */
export function isUsableClaimDocumentUrl(actualUrl: string, expectedUrl: string): boolean {
  if (isPlaceholderDocumentUrl(actualUrl)) return false
  if (!expectedUrl) return true
  if (normalizedUrl(actualUrl) === normalizedUrl(expectedUrl)) return true

  try {
    const expected = new URL(expectedUrl)
    const actual = new URL(actualUrl)
    if (expected.protocol === 'http:' || expected.protocol === 'https:') {
      if (actual.protocol !== 'http:' && actual.protocol !== 'https:') return false
      const expectedHost = normalizedHostname(expected.hostname)
      const actualHost = normalizedHostname(actual.hostname)
      return (
        actualHost === expectedHost ||
        actualHost.endsWith(`.${expectedHost}`) ||
        expectedHost.endsWith(`.${actualHost}`)
      )
    }
    return actual.protocol === expected.protocol && actual.host === expected.host
  } catch {
    return false
  }
}

/**
 * True for the `ERR_ABORTED (-3)` rejection Electron raises when a fresh
 * navigation cancels a WebContents' still-in-flight prior load. The new
 * navigation actually proceeds, so this is a false failure — but only when the
 * aborted URL differs from the target. A genuine failure to load the target
 * URL must still surface.
 */
export function isSupersededNavigationAbort(error: unknown, targetUrl: string): boolean {
  if (!error || typeof error !== 'object') return false
  const typed = error as { errno?: number; code?: string; url?: string }
  if (typed.errno !== -3 && typed.code !== 'ERR_ABORTED') return false
  if (!typed.url) return true
  const normalize = (raw: string): string => {
    try {
      const parsed = new URL(raw)
      parsed.hash = ''
      return `${parsed.origin}${parsed.pathname}${parsed.search}`
    } catch {
      return raw
    }
  }
  return normalize(typed.url) !== normalize(targetUrl)
}

export type AgentPagePresenter = {
  /** Adopt the page into the visible tab strip. False = degraded (page stays headless). */
  project(page: AgentPage): Promise<boolean>
  /** Remove the page's tab-strip projection, keeping the WebContents alive. */
  conceal(page: AgentPage): Promise<void>
}

export type AgentPageOptions = {
  wc: WebContents
  kind: AgentPageKind
  presentation: AgentPagePresentation
  cdp: AgentPageCdp
  /** Wired by the page factory for owned pages; absent for borrowed pages. */
  presenter?: AgentPagePresenter
  /** True once the page has a renderer-side tab + ownership record (adopted or claimed). */
  rendererManaged?: boolean
  /**
   * Subscribes to "the pane hosting this page changed size" (window resize).
   * The desktop-viewport letterbox is derived from the pane size, so it is
   * re-measured and re-applied on each signal. Returns the unsubscribe.
   */
  /**
   * Subscribe to pane changes. The listener receives the pane's new size when
   * the source knows it (shell ContentView box change) and nothing when it
   * does not (window resize); the page then re-measures in its real layout.
   */
  onPaneResize?: (listener: (pane?: PaneSize) => void) => () => void
}

type BackgroundEmulationState = { viewport: boolean; focus: boolean; queue: Promise<unknown> }
const backgroundEmulationStates = new WeakMap<WebContents, BackgroundEmulationState>()

/**
 * One controllable browser page: a WebContents plus its CDP session, with an
 * explicit lifecycle. `goto` is the ONLY navigation implementation in the
 * harness — both chat modes and the `tab.navigate` user-runtime facade route
 * through it, so navigation error semantics cannot fork per entry point.
 */
export class AgentPage {
  readonly wc: WebContents
  readonly kind: AgentPageKind
  readonly cdp: AgentPageCdp
  presentation: AgentPagePresentation
  rendererManaged: boolean
  /** Owner key used to release renderer claim state after the turn lease ends. */
  rendererOwnerId: string | null = null
  /** The user has selected this tab natively, so its real layout is usable in the background. */
  userPresented = false
  /** Session turn that last took control; turn-end cleanup skips pages a later turn resumed. */
  controlTurn = 0
  /**
   * Renderer tab-strip identity for renderer-managed pages. Release/focus
   * commands address the tab UI by these ids; the WebContents id alone is not
   * guaranteed to match the renderer's tab handle id.
   */
  private rendererTabValue: BrowserHarnessRendererTabIdentity | null = null

  private stateValue: AgentPageState
  private readonly presenter: AgentPagePresenter | null
  private readonly destroyedListeners = new Set<() => void>()
  private readonly background: BackgroundEmulationState
  private get emulationApplied(): boolean { return this.background.viewport }
  private set emulationApplied(value: boolean) { this.background.viewport = value }
  private get inputEmulationApplied(): boolean { return this.background.focus }
  private set inputEmulationApplied(value: boolean) { this.background.focus = value }
  private releaseRendering: (() => void) | null = null
  // This page's hold on the tab's network buffer; see holdNetworkCollection.
  private networkCollection: { release?: () => Promise<void> } | null = null
  private desktopViewport: DesktopViewportPlan | null = null
  /** True once the pane was measured and found wide enough (no emulation needed). */
  private desktopViewportChecked = false
  private desktopViewportInFlight: Promise<boolean> | null = null
  // Every mutation of the harness-owned override (first apply, sized re-plan,
  // re-measure, clear) runs through this chain one at a time, in the order
  // requested. Ordering is then by construction: release's clear runs after
  // the apply it follows, pane refreshes never interleave, and a refresh
  // applies the latest reported pane.
  private viewportQueue: Promise<unknown> = Promise.resolve()
  private readonly onPaneResize: ((listener: (pane?: PaneSize) => void) => () => void) | null
  private paneResizeUnsubscribe: (() => void) | null = null
  private paneResizeTimer: ReturnType<typeof setTimeout> | null = null
  // Latest pane size the shell reported since the page armed its listener; a
  // queued refresh reads it when it runs, so several reports coalesce into
  // the newest one. Null until the first sized report (window resize alone
  // carries no size) and after release.
  private paneLatest: PaneSize | null = null
  // A sized report arrived in the current debounce window.
  private paneSizedPending = false

  constructor(options: AgentPageOptions) {
    this.wc = options.wc
    this.background = backgroundEmulationStates.get(this.wc) ?? { viewport: false, focus: false, queue: Promise.resolve() }
    backgroundEmulationStates.set(this.wc, this.background)
    this.kind = options.kind
    this.cdp = options.cdp
    this.presentation = options.presentation
    this.presenter = options.presenter ?? null
    this.rendererManaged = options.rendererManaged ?? false
    this.onPaneResize = options.onPaneResize ?? null
    this.stateValue = 'creating'
    this.wc.once('destroyed', () => this.markDestroyed())
  }

  get state(): AgentPageState {
    if (this.stateValue !== 'destroyed' && this.wc.isDestroyed()) this.markDestroyed()
    return this.stateValue
  }

  get rendererTab(): BrowserHarnessRendererTabIdentity | null {
    return this.rendererTabValue
  }

  set rendererTab(identity: BrowserHarnessRendererTabIdentity | null) {
    this.rendererTabValue = identity
    setBrowserHarnessRendererTabIdentity(this.wc, identity)
  }

  get targetId(): string {
    return `wc:${this.wc.id}`
  }

  get url(): string {
    try {
      return this.wc.getURL()
    } catch {
      return ''
    }
  }

  get title(): string {
    try {
      return this.wc.getTitle()
    } catch {
      return ''
    }
  }

  isLive(): boolean {
    return this.state === 'ready'
  }

  markReady(): void {
    if (this.stateValue === 'creating') this.stateValue = 'ready'
  }

  /**
   * Navigates this page, tolerating ONLY the spurious ERR_ABORTED raised when
   * this navigation supersedes a prior in-flight load — in which case it waits
   * for the real load to settle and RETHROWS that wait's timeout. Genuine
   * failures (ERR_NAME_NOT_RESOLVED, ERR_CONNECTION_REFUSED, a -3 naming the
   * target URL itself, timeouts) always throw to the caller.
   */
  /**
   * Navigate and resolve once the new document reaches `waitUntil`
   * (default `domcontentloaded`), not the full load event: ad- and
   * tracker-heavy pages commit in a second or two and then load subresources
   * for far longer, and a timeout raced against `loadURL` used to report a
   * navigation that had already landed as a failure. On timeout the thrown
   * `AgentPageNavigationTimeoutError` says whether the navigation committed
   * and what the page URL is, so the caller does not re-navigate blindly.
   */
  async goto(
    url: string,
    opts: { timeoutMs?: number; label?: string; waitUntil?: AgentPageNavigationWaitUntil } = {},
  ): Promise<void> {
    recordBrowserMetric('navigation_attempts')
    recordBrowserMetric(`navigation_wait_${opts.waitUntil ?? DEFAULT_NAVIGATE_WAIT_UNTIL}`)
    if (this.state === 'destroyed') {
      recordBrowserMetric('navigation_failed')
      throw new Error(`${opts.label ?? 'navigate'} target page has been destroyed.`)
    }
    const timeoutMs = opts.timeoutMs ?? DEFAULT_NAVIGATE_TIMEOUT_MS
    const label = opts.label ?? 'navigate'
    const waitUntil = opts.waitUntil ?? DEFAULT_NAVIGATE_WAIT_UNTIL
    const startedAt = Date.now()
    const beforeUrl = this.wc.getURL()
    const progress = this.watchNavigation(url, beforeUrl)
    let succeeded = false
    try {
      try {
        await withTimeout(this.awaitNavigation(url, waitUntil, progress), timeoutMs, label)
      } catch (error) {
        if (isNavigationTimeout(error, label)) throw this.navigationTimeoutError({ url, label, timeoutMs, waitUntil, beforeUrl, progress })
        if (!isSupersededNavigationAbort(error, url)) throw error
        // Our navigation superseded a stale in-flight load; it is still
        // proceeding, so wait for the requested state within the budget left.
        const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt))
        try {
          await withTimeout(this.awaitReadiness(url, waitUntil, remainingMs, progress), remainingMs, label)
        } catch (settleError) {
          if (isNavigationTimeout(settleError, label) || /timed out/.test(String((settleError as Error)?.message ?? ''))) {
            throw this.navigationTimeoutError({ url, label, timeoutMs, waitUntil, beforeUrl, progress })
          }
          throw settleError
        }
      }
      succeeded = true
      recordBrowserMetric('navigation_succeeded')
    } catch (error) {
      recordBrowserMetric('navigation_failed')
      throw error
    } finally {
      if (succeeded || progress.committed) recordBrowserMetric('navigation_committed')
      progress.dispose()
    }
  }

  /**
   * Main-frame navigation progress observed through WebContents events.
   * `committed` flips on the first main-frame commit after the call started;
   * `domReady` only counts a `dom-ready` that arrives for that new document.
   */
  private watchNavigation(url: string, beforeUrl: string): NavigationProgress {
    const progress: NavigationProgress = {
      committed: false,
      domReady: false,
      waiters: new Set(),
      dispose: () => undefined,
    }
    const notify = (): void => {
      for (const waiter of Array.from(progress.waiters)) waiter()
    }
    const target = normalizedUrl(url)
    const previous = normalizedUrl(beforeUrl)
    // A cross-document commit counts unless it is the previous document
    // re-committing itself (its own reload) while our target is elsewhere.
    // Redirect targets differ from `previous`, so they count.
    const onNavigate = (_event: unknown, navigatedUrl?: unknown): void => {
      const now = normalizedUrl(typeof navigatedUrl === 'string' && navigatedUrl ? navigatedUrl : this.wc.getURL())
      if (now === previous && now !== target) return
      progress.committed = true
      notify()
    }
    // Same-document navigations (pushState, hash) on the page we are leaving
    // are not our commit; only a same-document move onto the target URL is.
    const onInPage = (_event: unknown, navigatedUrl?: unknown, isMainFrame?: boolean): void => {
      if (isMainFrame === false) return
      if (normalizedUrl(typeof navigatedUrl === 'string' ? navigatedUrl : this.wc.getURL()) !== target) return
      progress.committed = true
      notify()
    }
    // DOMContentLoaded always follows the commit of its document, so a
    // dom-ready before our commit belongs to the old page.
    const onDomReady = (): void => {
      if (!progress.committed) return
      progress.domReady = true
      notify()
    }
    this.wc.on('did-navigate', onNavigate)
    this.wc.on('did-navigate-in-page', onInPage)
    this.wc.on('dom-ready', onDomReady)
    progress.dispose = () => {
      this.wc.removeListener('did-navigate', onNavigate)
      this.wc.removeListener('did-navigate-in-page', onInPage)
      this.wc.removeListener('dom-ready', onDomReady)
      progress.waiters.clear()
    }
    return progress
  }

  /** Resolves when `loadURL` finishes, or earlier once the document reaches `waitUntil`. */
  private async awaitNavigation(url: string, waitUntil: AgentPageNavigationWaitUntil, progress: NavigationProgress): Promise<void> {
    validateBrowserCursorInput(this.wc.id)
    const loadPromise = this.wc.loadURL(url)
    if (waitUntil === 'load') {
      await loadPromise
      return
    }
    const readiness = this.awaitReadiness(url, waitUntil, Number.POSITIVE_INFINITY, progress)
    readiness.catch(() => undefined)
    await new Promise<void>((resolve, reject) => {
      let settled = false
      loadPromise.then(
        () => { if (!settled) { settled = true; resolve() } },
        (error) => { if (!settled) { settled = true; reject(error) } },
      )
      readiness.then(() => { if (!settled) { settled = true; resolve() } }, () => undefined)
    })
  }

  /**
   * Wait for the main document to reach `waitUntil`. The commit is observed
   * through WebContents events; readiness beyond commit also accepts the CDP
   * lifecycle state, which the transport tracks per main document, so a stale
   * `document.readyState` from the previous page cannot satisfy it.
   */
  private async awaitReadiness(
    url: string,
    waitUntil: AgentPageNavigationWaitUntil,
    timeoutMs: number,
    progress: NavigationProgress,
  ): Promise<void> {
    const isReady = (): boolean => {
      if (waitUntil === 'commit') return progress.committed || normalizedUrl(this.wc.getURL()) === normalizedUrl(url)
      if (waitUntil === 'domcontentloaded') return progress.domReady
      // `load` has no WebContents-event shortcut here: loadURL itself or the
      // CDP lifecycle (after commit) decides.
      return false
    }
    if (isReady()) return
    const eventWait = new Promise<void>((resolve) => {
      const waiter = (): void => {
        if (!isReady()) return
        progress.waiters.delete(waiter)
        resolve()
      }
      progress.waiters.add(waiter)
    })
    if (waitUntil === 'commit') {
      await eventWait
      return
    }
    const cdpWait = (async () => {
      // Only trust the CDP lifecycle once this navigation has committed.
      await new Promise<void>((resolve) => {
        if (progress.committed) return resolve()
        const waiter = (): void => {
          if (!progress.committed) return
          progress.waiters.delete(waiter)
          resolve()
        }
        progress.waiters.add(waiter)
      })
      await this.cdp.waitForLoadState(waitUntil, Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_NAVIGATE_TIMEOUT_MS)
    })()
    cdpWait.catch(() => undefined)
    await Promise.race([eventWait, cdpWait.then(() => undefined, () => eventWait)])
  }

  private navigationTimeoutError(input: {
    url: string
    label: string
    timeoutMs: number
    waitUntil: AgentPageNavigationWaitUntil
    beforeUrl: string
    progress: NavigationProgress
  }): AgentPageNavigationTimeoutError {
    const currentUrl = this.wc.isDestroyed() ? '' : this.wc.getURL()
    const committed = input.progress.committed
      || (normalizedUrl(currentUrl) === normalizedUrl(input.url))
      || (Boolean(currentUrl) && currentUrl !== input.beforeUrl && !isPlaceholderDocumentUrl(currentUrl))
    return new AgentPageNavigationTimeoutError({ ...input, committed, currentUrl })
  }

  /**
   * Background-page survival kit for non-visible pages: disable renderer
   * throttling, force a real layout viewport, and emulate focus. Best-effort —
   * a failure here must not break navigation — and idempotent.
   */
  async applyBackgroundEmulation(): Promise<void> {
    return this.runBackgroundOp(() => this.applyBackgroundEmulationNow())
  }

  private async applyBackgroundEmulationNow(): Promise<void> {
    if (this.state === 'destroyed') return
    try {
      this.releaseRendering ??= acquireBackgroundRendering(this.wc)
    } catch {
      // Throttling control is an enhancement, not a precondition.
    }
    try {
      await withTimeout(
        this.cdp.applyViewportEmulation({
          width: AGENT_PAGE_VIEWPORT.width,
          height: AGENT_PAGE_VIEWPORT.height,
          deviceScaleFactor: AGENT_PAGE_VIEWPORT.deviceScaleFactor,
          mobile: false,
        }),
        AGENT_PAGE_BACKGROUND_EMULATION_TIMEOUT_MS,
        'browser_claim_tab background viewport emulation',
      )
      await withTimeout(
        this.cdp.sendJson('Emulation.setFocusEmulationEnabled', { enabled: true }),
        AGENT_PAGE_BACKGROUND_EMULATION_TIMEOUT_MS,
        'browser_claim_tab background focus emulation',
      )
      this.emulationApplied = true
    } catch {
      // Offscreen emulation is an enhancement, not a precondition.
    }
  }

  /**
   * Makes a lazily restored tab usable by the agent without activating it.
   * Native materialization can expose the WebContents before its deferred
   * navigation replaces the placeholder document, so wait for the document
   * URL and DOM readiness before the session accepts the claim.
   */
  /**
   * True after prepareForControl gave up waiting for a restored document that
   * is still loading (slow origin, pending deferred navigation). The claim is
   * still bound — the tab exists and will finish on its own — but callers
   * surface the pending state instead of pretending the page is ready.
   */
  restoredDocumentPending = false

  async prepareForControl(options: {
    emulateBackground?: boolean
    expectedUrl?: string
    timeoutMs?: number
    pollIntervalMs?: number
  } = {}): Promise<void> {
    this.restoredDocumentPending = false
    if (this.state === 'destroyed') {
      throw new Error('browser_claim_tab target page was destroyed while materializing.')
    }
    this.releaseRendering ??= acquireBackgroundRendering(this.wc)
    // Before waiting for a restored document, so its first responses are kept.
    await this.holdNetworkCollection()
    // Native projected tabs already own a ContentView/RenderViewHost. Device
    // metrics emulation is reserved for truly headless pages; applying it to a
    // newly materialized restored ContentView can race renderer construction.
    if (options.emulateBackground === true) await this.applyBackgroundEmulation()
    // A native dialog pauses the renderer. The claimed target is usable through
    // tab.dialogs even when no DOM probe can complete (including before attach).
    if (javaScriptDialogs.list(this.wc.id).length) return

    const expectedUrl = options.expectedUrl?.trim() ?? ''
    const timeoutMs = options.timeoutMs ?? AGENT_PAGE_CLAIM_READY_TIMEOUT_MS
    const pollIntervalMs = options.pollIntervalMs ?? AGENT_PAGE_CLAIM_READY_POLL_MS
    const deadline = Date.now() + timeoutMs
    const untilDialog = <T>(read: () => Promise<T>) => readOrNativeDialog<T | undefined>(this.wc.id, read, () => undefined)

    while (Date.now() <= deadline) {
      if (this.wc.isDestroyed()) {
        throw new Error('browser_claim_tab target page was destroyed while materializing.')
      }
      const probeTimeoutMs = Math.max(
        1,
        Math.min(AGENT_PAGE_CLAIM_PROBE_TIMEOUT_MS, deadline - Date.now()),
      )
      const documentUrl = await untilDialog(() => withTimeout(
        this.cdp.evaluatePageFunction('location.href', [], { world: 'main', readonly: false }),
        probeTimeoutMs,
        'browser_claim_tab restored document probe',
      )
        .then((value) => typeof value === 'string' ? value : '')
        .catch(() => ''))
      if (documentUrl === undefined) return
      if (isUsableClaimDocumentUrl(documentUrl, expectedUrl)) {
        const remainingMs = Math.max(1, deadline - Date.now())
        const ready = await untilDialog(() => withTimeout(
          this.cdp.waitForLoadState('domcontentloaded', remainingMs),
          remainingMs,
          'browser_claim_tab restored document readiness',
        ).then(() => true))
        if (ready === undefined) return
        const settledProbeTimeoutMs = Math.max(
          1,
          Math.min(AGENT_PAGE_CLAIM_PROBE_TIMEOUT_MS, deadline - Date.now()),
        )
        const settledDocumentUrl = await untilDialog(() => withTimeout(
          this.cdp.evaluatePageFunction('location.href', [], { world: 'main', readonly: false }),
          settledProbeTimeoutMs,
          'browser_claim_tab settled document probe',
        )
          .then((value) => typeof value === 'string' ? value : '')
          .catch(() => ''))
        if (settledDocumentUrl === undefined) return
        if (isUsableClaimDocumentUrl(settledDocumentUrl, expectedUrl)) return
      }

      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) break
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remainingMs)))
    }

    // Production traces: a restored tab whose origin answers slowly (or whose
    // deferred navigation is still queued) hit this deadline and the whole claim
    // failed, leaving the agent with no target even though the tab exists and
    // will finish loading. Keep the claim, flag the pending document, and let
    // the caller tell the agent to wait/re-observe. A destroyed page still
    // throws above.
    this.restoredDocumentPending = true
    console.info(
      `[browser-harness:page] browser_claim_tab materialized the tab but its restored document was not ready after ${timeoutMs}ms; binding it as still loading.`,
    )
  }

  /**
   * Clears the offscreen emulation when the page becomes the active visible
   * tab, so the user sees real layout instead of a 1440x900 override.
   */
  async clearBackgroundEmulation(): Promise<void> {
    return this.runBackgroundOp(() => this.clearBackgroundEmulationNow())
  }

  private async clearBackgroundEmulationNow(): Promise<void> {
    if (this.state === 'destroyed') return
    if (!this.emulationApplied && !this.inputEmulationApplied) return
    try {
      if (this.emulationApplied) await withTimeout(this.cdp.clearViewportEmulation(),
        AGENT_PAGE_BACKGROUND_EMULATION_TIMEOUT_MS, 'clear background viewport').catch(() => undefined)
      await withTimeout(this.cdp.sendJson('Emulation.setFocusEmulationEnabled', { enabled: false }),
        AGENT_PAGE_BACKGROUND_EMULATION_TIMEOUT_MS, 'clear background focus').catch(() => undefined)
    } finally {
      this.emulationApplied = false
      this.inputEmulationApplied = false
    }
  }

  /**
   * Keep a claimed, non-visible (background) tab answering input. A hidden
   * ContentView stops producing frames and CDP input waits on the renderer's
   * acknowledgement, so clicks/fills on such tabs hit the input timeout while
   * the same calls succeed on the active tab (Outlook trace, Sep 14 2026:
   * every timed-out input targeted a tab opened with `--background`). Owned
   * pages already get this through applyBackgroundEmulation; borrowed claims
   * did not. No device-metrics override here — that can race a freshly
   * materialized native ContentView — just throttling + focus emulation.
   */
  async applyBackgroundInputEmulation(): Promise<void> {
    return this.runBackgroundOp(() => this.applyBackgroundInputEmulationNow())
  }

  private async applyBackgroundInputEmulationNow(): Promise<void> {
    if (this.state === 'destroyed') return
    this.ensureBackgroundRendering()
    if (this.emulationApplied || this.inputEmulationApplied) return
    try {
      await withTimeout(
        this.cdp.sendJson('Emulation.setFocusEmulationEnabled', { enabled: true }),
        AGENT_PAGE_BACKGROUND_EMULATION_TIMEOUT_MS,
        'browser_claim_tab background input emulation',
      )
      this.inputEmulationApplied = true
    } catch {
      // Enhancement only.
    }
  }

  hasBackgroundInputEmulation(): boolean {
    return this.inputEmulationApplied
  }

  private runBackgroundOp(run: () => Promise<void>): Promise<void> {
    const pending = this.background.queue.then(run, run)
    this.background.queue = pending.catch(() => undefined)
    return pending
  }

  ensureBackgroundRendering(): void {
    if (this.state !== 'destroyed') this.releaseRendering ??= acquireBackgroundRendering(this.wc)
  }

  /** Queued behind an in-flight release, so a resumed page keeps the handle it reacquires. */
  async acquireBackgroundControl(): Promise<void> {
    await this.runBackgroundOp(async () => {
      this.ensureBackgroundRendering()
      await this.holdNetworkCollection()
    })
  }

  /**
   * Network buffer only: the tab's data responses are collected while a page
   * holds control of it. Taken wherever control starts (claim, resume) and
   * given up in releaseBackgroundControl. A release that lands while the hold
   * is still being taken wins.
   */
  private async holdNetworkCollection(): Promise<void> {
    if (this.state === 'destroyed' || this.networkCollection || !this.cdp.acquireNetworkCollection) return
    const hold: { release?: () => Promise<void> } = {}
    this.networkCollection = hold
    const release = await this.cdp.acquireNetworkCollection().catch(() => undefined)
    if (this.networkCollection === hold) hold.release = release
    else await release?.().catch(() => undefined)
  }

  hasBackgroundControl(): boolean { return this.releaseRendering !== null }

  async releaseBackgroundControl(): Promise<void> {
    await this.runBackgroundOp(async () => {
      // The agent is letting go: what the user loads in this tab from here on
      // must not reach the network buffer.
      const networkCollection = this.networkCollection
      this.networkCollection = null
      await networkCollection?.release?.().catch(() => undefined)
      if (!this.releaseRendering) return
      try {
        if (!hasOtherBackgroundRenderingUsers(this.wc)) await this.clearBackgroundEmulationNow()
      } finally {
        this.releaseRendering?.()
        this.releaseRendering = null
      }
    })
  }

  hasBackgroundEmulation(): boolean {
    return this.emulationApplied
  }

  /**
   * Gives a visible page in a narrow pane a desktop layout: the page lays out
   * at `AGENT_DESKTOP_VIEWPORT` and is drawn scaled down to fit the pane, so
   * the agent stops fighting hamburger menus, drawers and collapsed search
   * boxes while the user still sees the page being driven. No-op when the
   * pane already has desktop width, when background emulation owns the
   * viewport, when the pane cannot be measured yet (retried on the next call),
   * or unless `INSPECTOR_AGENT_DESKTOP_VIEWPORT=1`. Idempotent and best-effort.
   */
  async ensureDesktopViewport(): Promise<boolean> {
    if (this.state === 'destroyed' || !isDesktopViewportEnabled()) return false
    if (this.desktopViewport) return true
    if (this.desktopViewportChecked || this.emulationApplied) return false
    if (this.desktopViewportInFlight) return this.desktopViewportInFlight
    let run: Promise<boolean>
    run = this.runViewportOp(() => this.applyDesktopViewport()).finally(() => {
      if (this.desktopViewportInFlight === run) this.desktopViewportInFlight = null
    })
    this.desktopViewportInFlight = run
    return run
  }

  /** Serializes viewport mutations; see `viewportQueue`. */
  private runViewportOp<T>(op: () => Promise<T>): Promise<T> {
    const run = this.viewportQueue.then(op, op)
    this.viewportQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /** Queue op: measure the pane in the page's real layout and plan from it. */
  private async applyDesktopViewport(): Promise<boolean> {
    if (javaScriptDialogs.list(this.wc.id).length) return false
    if (!this.isLive()) return false
    // A sized refresh queued ahead of us may already have applied a plan.
    if (this.desktopViewport) return true
    const pane = paneSizeFrom(
      await withTimeout(
        this.cdp.evaluatePageFunction(
          '({ width: window.innerWidth, height: window.innerHeight })',
          [],
          { world: 'main', readonly: false },
        ),
        AGENT_PAGE_DESKTOP_VIEWPORT_PROBE_TIMEOUT_MS,
        'agent page pane probe',
      ).catch(() => null),
    )
    // A page that cannot report its size (still loading, no laid-out widget)
    // is left alone and probed again on the next call.
    if (!pane) return false
    this.subscribePaneResize()
    return this.applyPlanForPane(pane, 'applied')
  }

  /**
   * Queue op body: bring the override in line with `pane`. Wide pane → no
   * plan: clear any override and remember the pane was checked. Narrow pane →
   * apply the plan unless the same scale is already in effect. Resolves true
   * when a letterbox is in effect afterwards.
   */
  private async applyPlanForPane(pane: PaneSize, verb: 'applied' | 're-planned'): Promise<boolean> {
    const plan = computeDesktopViewportPlan(pane)
    if (!plan) {
      this.desktopViewportChecked = true
      if (!this.desktopViewport) return false
      this.desktopViewport = null
      if (this.isLive()) await this.cdp.clearViewportEmulation().catch(() => undefined)
      return false
    }
    if (this.desktopViewport && Math.abs(this.desktopViewport.inputScale - plan.inputScale) < 0.0005) return true
    try {
      await withTimeout(
        this.cdp.applyViewportEmulation(plan.params, plan.inputScale),
        AGENT_PAGE_DESKTOP_VIEWPORT_APPLY_TIMEOUT_MS,
        'agent page desktop viewport emulation',
      )
    } catch {
      // Enhancement only: the agent keeps working in the real layout.
      return false
    }
    if (!this.isLive()) return false
    this.desktopViewport = plan
    this.desktopViewportChecked = false
    console.info(`[browser-harness:page] desktop viewport emulation ${verb}`, JSON.stringify({
      wcId: this.wc.id,
      pane,
      viewport: { width: plan.params.width, height: plan.params.height },
      scale: Number(plan.inputScale.toFixed(4)),
    }))
    return true
  }

  /**
   * Restores the user's real layout. Called on release / turn end / dispose.
   * Disarms the pane listener synchronously (a refresh already queued behind
   * an apply then no-ops when its turn comes) and queues the clear behind
   * whatever viewport work is in flight, so it always runs after it.
   */
  async clearDesktopViewport(): Promise<void> {
    this.unsubscribePaneResize()
    await this.runViewportOp(async () => {
      // A pane probe already in flight can subscribe after the synchronous
      // teardown above. Disarm that listener too, once the apply has finished.
      this.unsubscribePaneResize()
      this.desktopViewportChecked = false
      if (!this.desktopViewport) return
      this.desktopViewport = null
      if (!this.isLive()) return
      await this.cdp.clearViewportEmulation().catch(() => undefined)
    })
  }

  hasDesktopViewport(): boolean {
    return this.desktopViewport !== null
  }

  get desktopViewportPlan(): DesktopViewportPlan | null {
    return this.desktopViewport
  }

  private subscribePaneResize(): void {
    if (this.paneResizeUnsubscribe || !this.onPaneResize) return
    try {
      this.paneResizeUnsubscribe = this.onPaneResize((pane) => this.schedulePaneResizeRefresh(pane))
    } catch {
      this.paneResizeUnsubscribe = null
    }
  }

  private unsubscribePaneResize(): void {
    if (this.paneResizeTimer) {
      clearTimeout(this.paneResizeTimer)
      this.paneResizeTimer = null
    }
    const unsubscribe = this.paneResizeUnsubscribe
    this.paneResizeUnsubscribe = null
    this.paneLatest = null
    this.paneSizedPending = false
    try {
      unsubscribe?.()
    } catch {
      // Listener teardown is best-effort.
    }
  }

  private schedulePaneResizeRefresh(pane?: PaneSize): void {
    if (pane) {
      this.paneLatest = pane
      this.paneSizedPending = true
    }
    if (this.paneResizeTimer) clearTimeout(this.paneResizeTimer)
    this.paneResizeTimer = setTimeout(() => {
      this.paneResizeTimer = null
      const sized = this.paneSizedPending
      this.paneSizedPending = false
      void this.runViewportOp(() => this.refreshDesktopViewport(sized))
    }, AGENT_PAGE_PANE_RESIZE_DEBOUNCE_MS)
  }

  /**
   * Queue op: the pane changed size. Runs strictly after any apply or clear
   * queued before it, so it never interleaves with them. A no-op once the
   * page has been released (listener disarmed) even if it was queued earlier.
   * With a sized report (read at run time, so several reports coalesce into
   * the newest) it re-plans directly: one override update, or a clear once the
   * pane is wide enough — no round trip through the phone layout. Without one
   * (window resize) it re-measures the pane in the page's real layout.
   */
  private async refreshDesktopViewport(sized: boolean): Promise<void> {
    if (!this.isLive() || !this.paneResizeUnsubscribe) return
    const pane = sized ? this.paneLatest : null
    if (pane) {
      await this.applyPlanForPane(pane, 're-planned')
      return
    }
    if (this.desktopViewport) {
      this.desktopViewport = null
      await this.cdp.clearViewportEmulation().catch(() => undefined)
    }
    this.desktopViewportChecked = false
    await this.applyDesktopViewport()
  }

  /** headless → projected. No-ops when already projected or no presenter is wired. */
  async promote(): Promise<void> {
    if (this.presentation === 'projected' || this.state === 'destroyed') return
    if (!this.presenter) return
    const projected = await this.presenter.project(this)
    if (projected) this.presentation = 'projected'
  }

  /** projected → headless. The WebContents stays alive. */
  async demote(): Promise<void> {
    if (this.presentation === 'headless' || this.state === 'destroyed') return
    if (!this.presenter) return
    await this.presenter.conceal(this)
    this.presentation = 'headless'
  }

  onDestroyed(listener: () => void): () => void {
    if (this.state === 'destroyed') {
      listener()
      return () => undefined
    }
    this.destroyedListeners.add(listener)
    return () => this.destroyedListeners.delete(listener)
  }

  /** Detach CDP without touching the page — used at app quit. */
  async detachCdp(): Promise<void> {
    await this.releaseBackgroundControl()
    await this.cdp.detach().catch(() => undefined)
  }

  private markDestroyed(): void {
    if (this.stateValue === 'destroyed') return
    this.stateValue = 'destroyed'
    this.releaseRendering?.()
    this.releaseRendering = null
    this.unsubscribePaneResize()
    this.desktopViewport = null
    for (const listener of [...this.destroyedListeners]) {
      this.destroyedListeners.delete(listener)
      try {
        listener()
      } catch {
        // Listener failures must not break destruction handling.
      }
    }
  }
}
