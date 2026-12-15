import {
  BrowserWindow,
  session,
  type BrowserWindowConstructorOptions,
  type Rectangle,
} from 'electron'
import { join } from 'path'
import { pathToFileURL } from 'node:url'
import { isWindowSessionDocument } from '@shared/browser-runtime/trusted-document'
import { is } from '@electron-toolkit/utils'
import {
  assertBrowserTabSessionRestoreSupport,
  buildBrowserWindowOptions,
  type BrowserWindowChromeStyle,
  keepTrafficLightsVisibleInFullscreen,
} from '@main/windows/browser-window-options'
import {
  initialWindowBoundsOverride,
  showWindowRespectingActivationMode,
} from '@main/windows/agent-window-mode'
import { resolveInitialBrowserWindowState } from '@main/windows/window-session-state'
import { getNativeSettingsPreferences } from '@main/features/settings/settings-preferences-store'
import { isNativeLowGraphicsMode } from '@main/features/native-shell/native-browser-shell-bridge'
import {
  assignTabSessionWindowId,
  releaseTabSessionWindowId,
  readTabSessionSnapshot,
  readTabSessionWindowState,
} from '@main/features/tabs/tab-session-store'
import {
  addHostWindowClosedBreadcrumb,
  captureHostWindowEvent,
  captureHostWindowLoadFailure,
  captureHostWindowRenderProcessGone,
} from '@main/lib/observability/sentry-platform'
import { inspectNativeStartupRestore } from './native-startup-restore-evidence'
import { recordStartupReadiness } from '@main/lib/observability/startup-readiness'
import {
  planRenderProcessRecovery,
  pruneRecoveryAttempts,
  RENDER_PROCESS_RECOVERY_CIRCUIT_WINDOW_MS,
} from '@main/windows/render-process-recovery'
import {
  TAB_SESSION_INITIAL_ARGUMENT,
  tabSessionPresentation,
  TAB_SESSION_INITIAL_ARGUMENT_MAX_BYTES,
  type BrowserShellTabSessionSnapshot,
  type BrowserShellTabSessionRestorePolicy,
} from '@shared/tabs/tab-session'
import { WINDOW_CONTROLS_FULLSCREEN_STATE_CHANGED_CHANNEL } from '@shared/window-controls/contracts'
import { configureInternalHostNotifications } from './internal-host-notification-policy'

interface CreateBrowserWindowOptions {
  bounds?: Rectangle
  show?: boolean
  partition?: string
  hostPartition?: string
  profileId?: string
  chromeStyle?: BrowserWindowChromeStyle
  browserTabSessionWindow?: BrowserShellTabSessionSnapshot
  restoreContentPolicy?: BrowserShellTabSessionRestorePolicy
  tabSessionWindowId?: string
  onClosed?: (windowId: number, details: { tabSessionWindowId: string | null }) => void
  beforeLoad?: (window: BrowserWindow, nativeReady: () => void) => void
  beforeShow?: (window: BrowserWindow) => Promise<void>
  /** The native surface is independent of the profile-owned runtime. */
  presentationWindow?: (window: BrowserWindow) => BrowserWindow
}

type NativeBrowserTabSnapshot = {
  id: number
  webContentsHandleId?: number
  index?: number
  highlighted?: boolean
  groupId?: number
  pinned?: boolean
}

type NativeBrowserTabRestoreDiagnostics = {
  requestedTabCount?: number
  restoredTabCount?: number
  skippedTabCount?: number
  skippedGroupCount?: number
  skippedOpenerCount?: number
}

type BrowserWindowWithBrowserTabs = BrowserWindow & {
  getBrowserTabs?: () => NativeBrowserTabSnapshot[]
  getBrowserTabSessionRestoreDiagnostics?: () => NativeBrowserTabRestoreDiagnostics
  setBrowserTabPinned?: (tabId: number, pinned: boolean) => NativeBrowserTabSnapshot | null
}

type RendererLoadTarget =
  | { type: 'url'; value: string }
  | { type: 'file'; value: string }

const RENDERER_LOAD_RETRY_DELAYS_MS = [250, 1000] as const
const STARTUP_TRACE_ARGUMENT_PREFIX = '--browser-shell-startup-trace-id='
const HOST_PARTITION_PREFIX = 'browser-shell-host-'
const PERSISTENT_HOST_PARTITION_PREFIX = `persist:${HOST_PARTITION_PREFIX}`
// Small delay before reloading after a render-process death so the crashed
// renderer is fully torn down before the new load starts.
const RENDER_PROCESS_RECOVERY_DELAY_MS = 250
let startupTraceSequence = 0

function createStartupTraceId(): string {
  startupTraceSequence += 1
  return `${Date.now().toString(36)}-${startupTraceSequence.toString(36)}`
}

function describeStartupError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    }
  }
  return { message: String(error) }
}

function partitionToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'default'
}

function resolveHostPartition(
  profileId: string | undefined,
  contentPartition: string | undefined,
  explicitHostPartition: string | undefined,
): string | undefined {
  if (explicitHostPartition) return explicitHostPartition
  const tokenSource = profileId ?? contentPartition
  if (!tokenSource) return undefined
  const prefix = contentPartition?.startsWith('persist:')
    ? PERSISTENT_HOST_PARTITION_PREFIX
    : HOST_PARTITION_PREFIX
  return `${prefix}${partitionToken(tokenSource)}`
}

function startupDebug(event: string, detail: Record<string, unknown> = {}): void {
  recordStartupReadiness(event, detail)
  const payload = {
    event,
    at: new Date().toISOString(),
    uptimeMs: Math.round(process.uptime() * 1000),
    pid: process.pid,
    ...detail,
  }
  try {
    console.info('[browser-shell:startup]', JSON.stringify(payload))
  } catch {
    console.info('[browser-shell:startup]', event, detail)
  }
}

export function buildWindowOptions(
  bounds?: Rectangle,
  show = true,
  additionalArguments: string[] = [],
  browserTabSessionWindow: BrowserShellTabSessionSnapshot | null = null,
  contentPartition?: string,
  chromeStyle: BrowserWindowChromeStyle = 'browser',
  hostPartition?: string,
  restoreContentPolicy: BrowserShellTabSessionRestorePolicy = 'foreground',
): BrowserWindowConstructorOptions {
  // Read the persisted tab layout so the macOS traffic-light origin
  // is correct from the very first paint. The settings IPC also
  // re-applies the position at runtime when the user toggles the
  // preference (see `registerSettingsHandlers` in `main/index.ts`).
  const layout = getNativeSettingsPreferences().tabLayout
  return buildBrowserWindowOptions(
    bounds,
    join(__dirname, '../preload/preload.js'),
    join(__dirname, '../preload/contentview-keybindings.js'),
    show,
    layout,
    additionalArguments,
    browserTabSessionWindow,
    contentPartition,
    chromeStyle,
    hostPartition,
    restoreContentPolicy,
    isNativeLowGraphicsMode(),
  )
}

function initialTabSessionArguments(snapshot: BrowserShellTabSessionSnapshot | null): string[] {
  if (!snapshot) return []
  const payload = JSON.stringify(tabSessionPresentation(snapshot))
  if (Buffer.byteLength(payload, 'utf8') > TAB_SESSION_INITIAL_ARGUMENT_MAX_BYTES) return []
  const encoded = Buffer
    .from(payload, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/u, '')
  return [`${TAB_SESSION_INITIAL_ARGUMENT}${encoded}`]
}

function resolveRendererLoadTarget(): RendererLoadTarget {
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    return { type: 'url', value: process.env['ELECTRON_RENDERER_URL'] }
  }

  return { type: 'file', value: join(__dirname, '../renderer/index.html') }
}

export function isBrowserWindowHostDocument(url: string): boolean {
  const target = resolveRendererLoadTarget()
  return isWindowSessionDocument(target.type === 'url' ? target.value : pathToFileURL(target.value).href, url)
}

function requestRendererLoad(
  window: BrowserWindow,
  target: RendererLoadTarget,
  traceId: string,
  attempt: 'initial' | 'retry',
): Promise<void> {
  const startedAt = Date.now()
  const webContents = window.webContents
  startupDebug('renderer-load:start', {
    traceId,
    windowId: window.id,
    attempt,
    targetType: target.type,
    target: target.value,
    currentUrl: window.webContents.getURL(),
    isVisible: window.isVisible(),
  })

  const loadPromise = target.type === 'url'
    ? window.loadURL(target.value)
    : window.loadFile(target.value)
  void loadPromise
    .then(() => {
      startupDebug('renderer-load:resolved', {
        traceId,
        windowId: window.id,
        attempt,
        elapsedMs: Date.now() - startedAt,
        currentUrl: readWebContentsDiagnostic(() => webContents.getURL()),
      })
    })
    .catch((error) => {
      startupDebug('renderer-load:rejected', {
        traceId,
        windowId: window.id,
        attempt,
        elapsedMs: Date.now() - startedAt,
        currentUrl: readWebContentsDiagnostic(() => webContents.getURL()),
        error: describeStartupError(error),
      })
    })
  return loadPromise
}

function loadRenderer(window: BrowserWindow, traceId: string): void {
  const target = resolveRendererLoadTarget()
  startupDebug('renderer-load:target-resolved', {
    traceId,
    windowId: window.id,
    targetType: target.type,
    target: target.value,
    isVisible: window.isVisible(),
  })
  let initialLoadError: unknown = null
  void requestRendererLoad(window, target, traceId, 'initial').catch((error) => {
    initialLoadError = error
  })

  for (const delay of RENDERER_LOAD_RETRY_DELAYS_MS) {
    setTimeout(() => {
      if (window.isDestroyed()) {
        startupDebug('renderer-load:retry-skip-destroyed', {
          traceId,
          delayMs: delay,
        })
        return
      }
      const currentURL = window.webContents.getURL()
      if (window.webContents.isLoading()) {
        startupDebug('renderer-load:retry-skip-still-loading', {
          traceId,
          windowId: window.id,
          delayMs: delay,
          currentUrl: currentURL,
        })
        return
      }
      if (currentURL && currentURL !== 'about:blank') {
        startupDebug('renderer-load:retry-skip-url-present', {
          traceId,
          windowId: window.id,
          delayMs: delay,
          currentUrl: currentURL,
        })
        return
      }

      const details: Record<string, unknown> = {
        traceId,
        windowId: window.id,
        delayMs: delay,
        target: target.value,
      }
      if (initialLoadError) {
        details.initialError = describeStartupError(initialLoadError)
      }
      console.warn('[browser-shell] host renderer remained blank after startup load; retrying', details)
      startupDebug('renderer-load:retrying-blank-window', details)
      void requestRendererLoad(window, target, traceId, 'retry').catch((error) => {
        console.error('[browser-shell] failed to retry host renderer load', error)
      })
    }, delay)
  }
}

function readNativeBrowserTabs(
  window: BrowserWindow,
): ReturnType<NonNullable<BrowserWindowWithBrowserTabs['getBrowserTabs']>> {
  const candidate = window as BrowserWindowWithBrowserTabs
  if (typeof candidate.getBrowserTabs !== 'function') return []
  try {
    return candidate.getBrowserTabs()
  } catch (error) {
    console.warn('[browser-shell] failed to inspect native browser tabs', error)
    return []
  }
}

function readNativeBrowserTabRestoreDiagnostics(
  window: BrowserWindow,
): NativeBrowserTabRestoreDiagnostics | null {
  const candidate = window as BrowserWindowWithBrowserTabs
  if (typeof candidate.getBrowserTabSessionRestoreDiagnostics !== 'function') return null
  try {
    const diagnostics = candidate.getBrowserTabSessionRestoreDiagnostics()
    return diagnostics && typeof diagnostics === 'object' ? diagnostics : null
  } catch (error) {
    console.warn('[browser-shell] failed to inspect native browser tab restore diagnostics', error)
    return null
  }
}

function readWebContentsDiagnostic<T>(read: () => T): T | null {
  try {
    return read()
  } catch {
    return null
  }
}

function syncNativeBrowserTabRestore(
  window: BrowserWindow,
  snapshot: BrowserShellTabSessionSnapshot | null,
): void {
  if (!snapshot?.tabs.length) return
  const diagnostics = readNativeBrowserTabRestoreDiagnostics(window)
  if (
    diagnostics &&
    (
      (diagnostics.skippedTabCount ?? 0) > 0 ||
      (diagnostics.skippedGroupCount ?? 0) > 0 ||
      (diagnostics.skippedOpenerCount ?? 0) > 0
    )
  ) {
    console.warn('[browser-shell] native browser tab restore diagnostics', diagnostics)
  }
  const nativeTabs = readNativeBrowserTabs(window)
  if (nativeTabs.length !== snapshot.tabs.length) {
    console.warn('[browser-shell] native browser tab restore count mismatch', {
      expected: snapshot.tabs.length,
      actual: nativeTabs.length,
    })
    return
  }
  // The constructor has already restored pins and groups in Chromium's
  // canonical pin-band order. Saved array positions need not match that order:
  // replaying their pin flags can pin (and ungroup) an unrelated restored tab.
  // Keep this boundary observational; native restore owns the committed model.
}

export function createBrowserWindow(options: CreateBrowserWindowOptions = {}): BrowserWindow {
  const traceId = createStartupTraceId()
  const {
    beforeLoad,
    beforeShow,
    bounds,
    browserTabSessionWindow,
    chromeStyle = 'browser',
    hostPartition: explicitHostPartition,
    onClosed,
    partition,
    profileId,
    restoreContentPolicy = 'foreground',
    show = true,
    tabSessionWindowId,
  } = options
  assertBrowserTabSessionRestoreSupport(restoreContentPolicy, BrowserWindow.prototype)
  const requestedShow = show
  const hostPartition = resolveHostPartition(profileId, partition, explicitHostPartition)
  startupDebug('browser-window:create-request', {
    traceId,
    profileId,
    hasBounds: Boolean(bounds),
    show,
    contentPartition: partition ?? null,
    hostPartition: hostPartition ?? null,
    chromeStyle,
    hasBrowserTabSessionWindow: Boolean(browserTabSessionWindow),
    tabSessionWindowId: tabSessionWindowId ?? null,
  })
  const persistedWindowState = browserTabSessionWindow?.window
    ?? readTabSessionWindowState(profileId ?? null, tabSessionWindowId)
  const agentBoundsOverride = initialWindowBoundsOverride()
  const initialWindowState = agentBoundsOverride
    ? { bounds: agentBoundsOverride, maximize: false, fullscreen: false }
    : resolveInitialBrowserWindowState(
        bounds,
        bounds ? null : persistedWindowState,
      )
  const initialTabSession = browserTabSessionWindow ?? (tabSessionWindowId
    ? readTabSessionSnapshot(profileId ?? null, tabSessionWindowId)
    : null)
  const additionalArguments = [
    ...initialTabSessionArguments(initialTabSession),
    `${STARTUP_TRACE_ARGUMENT_PREFIX}${traceId}`,
  ]
  const windowOptions = buildWindowOptions(
    initialWindowState.bounds,
    false,
    additionalArguments,
    initialTabSession,
    partition,
    chromeStyle,
    hostPartition,
    restoreContentPolicy,
  )
  startupDebug('browser-window:options-resolved', {
    traceId,
    profileId,
    requestedShow,
    createShow: windowOptions.show,
    paintWhenInitiallyHidden: windowOptions.paintWhenInitiallyHidden,
    transparent: windowOptions.transparent,
    backgroundColor: windowOptions.backgroundColor,
    vibrancy: windowOptions.vibrancy,
    visualEffectState: windowOptions.visualEffectState,
    titleBarStyle: windowOptions.titleBarStyle,
    frame: windowOptions.frame,
    chromeStyle,
    hasPreload: Boolean(windowOptions.webPreferences?.preload),
    hostPartition: windowOptions.webPreferences?.partition ?? null,
    contentPartition: partition ?? null,
    nativeTabSessionPartition: windowOptions.browserTabSessionOptions?.partition ?? null,
    argumentCount: additionalArguments.length,
    initialTabCount: initialTabSession?.tabs.length ?? 0,
    initialActiveTabId: initialTabSession?.activeTabId ?? null,
    initialWindowState,
  })
  const window = new BrowserWindow(windowOptions)
  const presentationWindow = () => options.presentationWindow?.(window) ?? window
  const windowId = window.id
  const { webContents } = window
  // Configure before the first host document loads or installs page observers.
  // Never change the content session used by website tabs or native app alerts.
  configureInternalHostNotifications({ hostPartition, hostSession: webContents.session,
    contentSession: partition ? session.fromPartition(partition) : session.defaultSession })
  let shownAfterReady = false
  let preparingToShow = false
  // Timestamps of recent auto-reloads after a render-process death, used to
  // stop a crash -> reload -> crash storm (see render-process-recovery).
  let renderProcessRecoveryAttempts: number[] = []
  const showWindowAfterReady = (reason: string) => {
    if (!requestedShow) return
    if (window.isDestroyed()) return
    if (shownAfterReady || preparingToShow || presentationWindow().isVisible()) {
      startupDebug('browser-window:show-after-ready-skip', {
        traceId,
        windowId,
        profileId,
        reason,
        requestedShow,
        shownAfterReady,
        isVisible: window.isVisible(),
        currentUrl: webContents.getURL(),
      })
      return
    }
    const present = () => {
      preparingToShow = false
      if (window.isDestroyed()) return
      const host = presentationWindow()
      if (host.isDestroyed() || host.isVisible()) return
      shownAfterReady = true
      startupDebug('browser-window:show-after-ready', {
        traceId,
        windowId,
        profileId,
        reason,
        requestedShow,
        currentUrl: webContents.getURL(),
      })
      showWindowRespectingActivationMode(host)
    }
    if (beforeShow) {
      preparingToShow = true
      recordStartupReadiness('browser-window:before-show:begin', { windowId, reason })
      void beforeShow(window).then(() => {
        recordStartupReadiness('browser-window:before-show:ready', { windowId, reason })
        present()
      }, error => {
        recordStartupReadiness('browser-window:before-show:failed', { windowId, reason, errorName: error?.name })
        preparingToShow = false
        console.error('[browser-window] Required window state could not be prepared', error)
      })
    } else { present() }
  }
  startupDebug('browser-window:constructed', {
    tabSessionWindowId,
    initialTabCount: initialTabSession?.tabs.length ?? 0,
    traceId,
    windowId,
    profileId,
    requestedShow,
    isVisible: window.isVisible(),
    isFocused: window.isFocused(),
    currentUrl: webContents.getURL(),
    bounds: window.getBounds(),
  })
  if (initialTabSession?.tabs.length) {
    const restoreEvidence = inspectNativeStartupRestore(window as BrowserWindowWithBrowserTabs, initialTabSession, {
      profilePersistentTabs: windowOptions.profilePersistentTabs,
      maxTabs: windowOptions.browserTabSessionOptions?.maxTabs,
    })
    captureHostWindowEvent({
      webContents,
      kind: restoreEvidence.outcome === 'matched' ? 'breadcrumb' : 'message',
      category: 'native-startup-restore',
      message: 'native-startup-restore-constructor',
      level: restoreEvidence.outcome === 'matched' ? 'info' : 'error',
      tags: { restoreOutcome: restoreEvidence.outcome },
      extra: { traceId, windowId, restore: restoreEvidence },
    })
    const nativeTabsAfterConstructorRestore = readNativeBrowserTabs(window)
    const restoreDiagnostics = readNativeBrowserTabRestoreDiagnostics(window)
    startupDebug('browser-window:native-tab-restore-snapshot', {
      traceId,
      windowId,
      profileId,
      requestedTabCount: initialTabSession.tabs.length,
      nativeTabCount: nativeTabsAfterConstructorRestore.length,
      // The native diagnostics carry one record per tab, group and opener, so
      // the line grows with the session. Counts are enough to spot a mismatch
      // (and a skip already logs the full diagnostics as a warning); set
      // RADIUS_RESTORE_TRACE=1 for the per-tab detail.
      ...(process.env.RADIUS_RESTORE_TRACE === '1'
        ? {
            nativeTabIds: nativeTabsAfterConstructorRestore.map((tab) => tab.webContentsHandleId ?? tab.id),
            nativeGroupIds: nativeTabsAfterConstructorRestore.map((tab) => tab.groupId ?? -1),
            diagnostics: restoreDiagnostics,
          }
        : {
            diagnostics: restoreDiagnostics && {
              requestedTabCount: restoreDiagnostics.requestedTabCount,
              restoredTabCount: restoreDiagnostics.restoredTabCount,
              skippedTabCount: restoreDiagnostics.skippedTabCount,
              skippedGroupCount: restoreDiagnostics.skippedGroupCount,
              skippedOpenerCount: restoreDiagnostics.skippedOpenerCount,
            },
          }),
    })
  }
  keepTrafficLightsVisibleInFullscreen(window, (fullscreen) => {
    if (webContents.isDestroyed()) return
    webContents.send(WINDOW_CONTROLS_FULLSCREEN_STATE_CHANGED_CHANNEL, fullscreen)
  })
  syncNativeBrowserTabRestore(window, initialTabSession)
  if (tabSessionWindowId) {
    assignTabSessionWindowId(window.id, tabSessionWindowId)
  }
  window.on('show', () => {
    startupDebug('browser-window:show', {
      traceId,
      windowId,
      profileId,
      requestedShow,
      currentUrl: webContents.getURL(),
      bounds: window.getBounds(),
    })
  })
  window.on('hide', () => {
    recordStartupReadiness('browser-window:hide', { windowId, requestedShow })
  })
  window.on('ready-to-show', () => {
    startupDebug('browser-window:ready-to-show', {
      traceId,
      windowId,
      profileId,
      requestedShow,
      currentUrl: webContents.getURL(),
      isVisible: window.isVisible(),
    })
    showWindowAfterReady('ready-to-show')
  })
  window.on('focus', () => {
    startupDebug('browser-window:focus', {
      traceId,
      windowId,
      profileId,
      currentUrl: webContents.getURL(),
    })
  })
  window.on('unresponsive', () => {
    startupDebug('browser-window:unresponsive', {
      traceId,
      windowId,
      profileId,
      currentUrl: webContents.getURL(),
    })
  })
  window.on('responsive', () => {
    startupDebug('browser-window:responsive', {
      traceId,
      windowId,
      profileId,
      currentUrl: webContents.getURL(),
    })
  })
  webContents.on('did-start-navigation', (_event, url, isInPlace, isMainFrame, frameProcessId, frameRoutingId) => {
    startupDebug('webcontents:did-start-navigation', {
      traceId,
      windowId,
      profileId,
      url,
      isInPlace,
      isMainFrame,
      frameProcessId,
      frameRoutingId,
    })
  })
  webContents.on('did-start-loading', () => {
    startupDebug('webcontents:did-start-loading', {
      traceId,
      windowId,
      profileId,
      currentUrl: webContents.getURL(),
      isLoading: webContents.isLoading(),
    })
  })
  webContents.on('dom-ready', () => {
    startupDebug('webcontents:dom-ready', {
      traceId,
      windowId,
      profileId,
      currentUrl: webContents.getURL(),
      isVisible: window.isVisible(),
    })
  })
  webContents.on('did-frame-finish-load', (_event, isMainFrame, frameProcessId, frameRoutingId) => {
    startupDebug('webcontents:did-frame-finish-load', {
      traceId,
      windowId,
      profileId,
      currentUrl: webContents.getURL(),
      isMainFrame,
      frameProcessId,
      frameRoutingId,
    })
  })
  webContents.on('did-finish-load', () => {
    startupDebug('webcontents:did-finish-load', {
      traceId,
      windowId,
      profileId,
      currentUrl: webContents.getURL(),
      title: webContents.getTitle(),
      isVisible: window.isVisible(),
    })
  })
  webContents.on('did-stop-loading', () => {
    startupDebug('webcontents:did-stop-loading', {
      traceId,
      windowId,
      profileId,
      currentUrl: webContents.getURL(),
      isLoading: webContents.isLoading(),
    })
  })
  webContents.on('preload-error', (_event, preloadPath, error) => {
    startupDebug('webcontents:preload-error', {
      traceId,
      windowId,
      profileId,
      preloadPath,
      error: describeStartupError(error),
    })
  })
  webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (message.includes('[browser-shell:startup]')) {
      try {
        const start = message.indexOf('{')
        if (start >= 0) {
          const stage = JSON.parse(message.slice(start))?.event
          if (typeof stage === 'string') recordStartupReadiness('webcontents:renderer-stage', { windowId, phase: stage })
        }
      } catch { /* Only structured stage names enter remote diagnostics. */ }
      startupDebug('webcontents:startup-console-message', {
        traceId,
        windowId,
        profileId,
        level,
        line,
        sourceId,
        message,
        currentUrl: webContents.getURL(),
      })
    }
    console.log(message)
  })
  webContents.on('render-process-gone', (_event, details) => {
    startupDebug('webcontents:render-process-gone', {
      traceId,
      windowId,
      profileId,
      details,
    })
    console.error('[browser-shell] render-process-gone', JSON.stringify({
      ...details,
      profileId,
      windowId,
      webContentsId: webContents.id,
      url: readWebContentsDiagnostic(() => webContents.getURL()),
      title: readWebContentsDiagnostic(() => webContents.getTitle()),
      isCrashed: readWebContentsDiagnostic(() => webContents.isCrashed()),
    }))
    captureHostWindowRenderProcessGone(webContents, details, { profileId, windowId })

    // Recover the host window instead of leaving it blank. A routine renderer
    // death (e.g. V8 cage exhaustion: reason 'crashed'/'oom') otherwise looks
    // like a total app failure because nothing reloads the host page.
    const recoveryNow = Date.now()
    // Retain attempts over the circuit window so the slow-loop breaker can count
    // them; planRenderProcessRecovery derives the short-window count internally.
    renderProcessRecoveryAttempts = pruneRecoveryAttempts(
      renderProcessRecoveryAttempts,
      recoveryNow,
      RENDER_PROCESS_RECOVERY_CIRCUIT_WINDOW_MS,
    )
    const recovery = planRenderProcessRecovery({
      reason: details.reason,
      recentAttempts: renderProcessRecoveryAttempts,
      now: recoveryNow,
    })
    startupDebug('webcontents:render-process-gone-recovery', {
      traceId,
      windowId,
      profileId,
      reason: details.reason,
      recover: recovery.recover,
      outcome: recovery.outcome,
      attemptsInWindow: recovery.attemptsInWindow,
      attemptsInCircuitWindow: recovery.attemptsInCircuitWindow,
    })
    if (recovery.outcome === 'circuit-open') {
      // The renderer has died repeatedly over a long window (a slow OOM loop);
      // stop auto-reloading so we don't thrash the machine forever. The window
      // is left as-is rather than re-detonating; a manual reload still works.
      console.error('[browser-shell] render-process recovery circuit open — auto-reload stopped', JSON.stringify({
        profileId,
        windowId,
        webContentsId: webContents.id,
        reason: details.reason,
        attemptsInCircuitWindow: recovery.attemptsInCircuitWindow,
      }))
    }
    if (recovery.recover && !window.isDestroyed()) {
      renderProcessRecoveryAttempts.push(recoveryNow)
      setTimeout(() => {
        if (window.isDestroyed()) return
        try {
          webContents.reload()
        } catch (error) {
          startupDebug('webcontents:render-process-gone-recovery-error', {
            traceId,
            windowId,
            profileId,
            error: describeStartupError(error),
          })
        }
      }, RENDER_PROCESS_RECOVERY_DELAY_MS)
    }
  })
  webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    showWindowAfterReady('did-fail-load')
    startupDebug('webcontents:did-fail-load', {
      traceId,
      windowId,
      profileId,
      errorCode,
      errorDescription,
      validatedURL,
    })
    console.error(
      '[browser-shell] did-fail-load',
      JSON.stringify({
        profileId,
        errorCode,
        errorDescription,
        validatedURL,
      }),
    )
    captureHostWindowLoadFailure(webContents, {
      errorCode,
      errorDescription,
      profileId,
      validatedURL,
      windowId,
    })
  })
  window.on('closed', () => {
    startupDebug('browser-window:closed', {
      traceId,
      windowId,
      profileId,
    })
    console.error('[browser-shell] window closed')
    addHostWindowClosedBreadcrumb(webContents, { profileId, windowId })
    const closedTabSessionWindowId = releaseTabSessionWindowId(windowId)
    onClosed?.(windowId, { tabSessionWindowId: closedTabSessionWindowId })
  })

  startupDebug('browser-window:before-load-callback:start', {
    traceId,
    windowId,
    profileId,
    hasBeforeLoad: Boolean(beforeLoad),
  })
  beforeLoad?.(window, () => showWindowAfterReady('native-window-session-ready'))
  // beforeLoad establishes the native presentation lease. Restored geometry
  // belongs to that surface, never a hidden Space runtime's own NSWindow.
  const host = presentationWindow()
  if (initialWindowState.fullscreen) {
    host.setFullScreen(true)
  } else if (initialWindowState.maximize) {
    host.maximize()
  }
  startupDebug('browser-window:before-load-callback:end', {
    traceId,
    windowId,
    profileId,
  })
  loadRenderer(window, traceId)
  return window
}
