import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import type { RadiusAutomationCommand } from '@sandbox-technologies/radius-cli/protocol'
import { APP_LIMITS, AppContractError, type AppCapturedContext, type AppPrincipal, type JsonValue } from '../../../shared/apps/contract'
import type { AppHostPorts, RadiusAppRuntime } from './runtime'
import { RadiusAppViewHost, type AppViewContents, type AppViewElectronPorts, type AppViewSession, type NativeAppViewDescriptor } from './app-view-host'

export { RADIUS_APP_VIEW_SCHEME } from './app-view-host'
export const ELECTRON_APP_HOST_UNAVAILABLE_REASONS = Object.freeze({
  'chat.draft': 'chat.draft requires a destination-bound, create-if-empty mounted chat-page composer API. The current chat-command-bridge set-draft writes conversation state, not the surface-local draft; sidechat/global-chat fallback is forbidden.',
})
type ElectronPorts = AppViewElectronPorts
export interface ElectronAppWindow {
  windowId: string
  session: AppViewSession
  /** Absent on capture-only test ports; opening a view requires all three fields. */
  webContents?: Pick<AppViewContents, 'id' | 'isDestroyed'>
  isCurrent?: () => boolean
  createAppTab?: (descriptor: NativeAppViewDescriptor) => unknown
}
export interface ElectronAppHostOptions {
  sendToRenderer(command: RadiusAutomationCommand, windowId?: string): Promise<unknown>
  rendererReady?(windowId: string): boolean
  runtime(): Pick<RadiusAppRuntime, 'dispatch'> | undefined
  preloadPath: string
  adminPreloadPath: string
  dispatchAdmin?: (operation: string, input: unknown) => Promise<JsonValue>
  /** Unit-test seam; production imports the static, first-party management renderer. */
  renderManagementPage?: () => string
  /** The installation-owning profile, never whichever profile has focus. */
  profileId: string
  /** Narrow test ports; production resolves the registered Radius profile windows. */
  electron?: ElectronPorts
  browserWindows?: () => Promise<ElectronAppWindow[]>
}
export type ElectronAppHost = AppHostPorts & {
  capabilityUnavailableReasons: typeof ELECTRON_APP_HOST_UNAVAILABLE_REASONS
  openManagement(): Promise<JsonValue>
  closeView(viewId: string, principal: AppPrincipal): Promise<JsonValue>
  dispose(): Promise<void>
}
const require = createRequire(import.meta.url)
function electron(): typeof import('electron') { return require('electron') as typeof import('electron') }
function fail(code: string, message: string): never { throw new AppContractError(code, message) }

type Captured = {
  context: AppCapturedContext
  contents: AppViewContents
  session: AppViewSession
  frame: AppViewContents['mainFrame']
  rendererDocumentId: string
  expires: number
  valid: boolean
  cleanup(): void
}
function nativeTabId(value: string): number {
  const match = /^tab_([1-9]\d*)$/.exec(value)
  const id = match ? Number(match[1]) : NaN
  if (!Number.isSafeInteger(id)) fail('INVALID_ARGUMENT', 'An explicit native tab ID is required')
  return id
}
function jsonResult(value: unknown): JsonValue {
  const serialized = JSON.stringify(value)
  if (!serialized || Buffer.byteLength(serialized) > APP_LIMITS.outputBytes) fail('LIMIT_EXCEEDED', 'Renderer reply exceeds app output limit')
  return JSON.parse(serialized) as JsonValue
}

/** Profile-bound adapters. Only runtime admission may call these privileged ports. */
export function createElectronAppHost(options: ElectronAppHostOptions): ElectronAppHost {
  if (!options.profileId || typeof options.profileId !== 'string') fail('INVALID_ARGUMENT', 'App host requires an owning profile ID')
  if (!isAbsolute(options.preloadPath)) fail('INVALID_ARGUMENT', 'App preload must be an absolute host path')
  if (!isAbsolute(options.adminPreloadPath) || options.adminPreloadPath === options.preloadPath) fail('INVALID_ARGUMENT', 'Management requires a separate absolute preload path')
  const native = options.electron ?? electron()
  const contexts = new Map<string, Captured>()
  let disposed = false
  const browserWindows = options.browserWindows ?? (async () => {
    const [{ getProfileWindowManager }, { isBrowserShellWindow }, { buildProfilePartition }] = await Promise.all([
      import('../profiles/window-manager/profile-window-manager'),
      import('../../lib/browser-shell-windows'),
      import('../profiles/registry/partition'),
    ])
    const registry = getProfileWindowManager()
    const windows = registry.getWindowsForProfile(options.profileId)
      .filter(window => !window.isDestroyed() && isBrowserShellWindow(window.id))
    if (!windows.length) return []
    const session = native.session.fromPartition(buildProfilePartition(options.profileId))
    return windows.map(window => {
      // Local structural typing until the paired fork's public declarations ship.
      const appWindow = window as typeof window & { createAppTab?: (descriptor: NativeAppViewDescriptor) => unknown }
      const createAppTab = appWindow.createAppTab
      return { windowId: `window_${window.id}`, session, webContents: window.webContents,
        isCurrent: () => !window.isDestroyed() && registry.getWindowProfileId(window.id) === options.profileId && isBrowserShellWindow(window.id),
        ...(typeof createAppTab === 'function' ? { createAppTab: (descriptor: NativeAppViewDescriptor) => createAppTab.call(appWindow, descriptor) } : {}),
      }
    })
  })
  const views = new RadiusAppViewHost({
    electron: native, preloadPath: options.preloadPath, adminPreloadPath: options.adminPreloadPath,
    dispatchAdmin: options.dispatchAdmin,
    dispatch: (principal, operation, input) => {
      const runtime = options.runtime()
      if (!runtime) return fail('CAPABILITY_UNAVAILABLE', 'App runtime is not ready')
      return runtime.dispatch(principal, operation, input)
    },
    selectOwner: async () => {
      const windows = (await browserWindows()).filter(window => options.rendererReady?.(window.windowId) !== false)
      if (disposed || !windows.length) fail('CAPABILITY_UNAVAILABLE', 'No Radius window belongs to the app profile')
      // Profile registry order, never foreground focus. Views always open inactive.
      const window = windows[0]
      const shell = window.webContents
      const current = window.isCurrent
      const createAppTab = window.createAppTab
      if (!shell || !Number.isSafeInteger(shell.id) || shell.id <= 0 || shell.isDestroyed() ||
        typeof current !== 'function' || !current.call(window) || typeof createAppTab !== 'function') {
        fail('CAPABILITY_UNAVAILABLE', 'Profile-owned native createAppTab is unavailable; no view was created')
      }
      const isCurrent = (): boolean => !disposed && !shell.isDestroyed() && current.call(window) &&
        options.rendererReady?.(window.windowId) !== false
      return {
        session: window.session, webContents: shell, isCurrent,
        createAppTab: descriptor => {
          if (!isCurrent()) fail('TARGET_EXPIRED', 'App view owner changed before native creation')
          // Native admission, immutable asset/preload snapshots, and tab insertion
          // are synchronous and main-only. Never send creation authority to a renderer.
          return createAppTab.call(window, descriptor)
        },
        adoptTab: async input => {
          if (!isCurrent()) fail('TARGET_EXPIRED', 'App view owner changed before adoption')
          const result = await options.sendToRenderer({ resource: 'apps', verb: 'host.adoptView', options: input }, window.windowId)
          const live = await browserWindows()
          if (!isCurrent() || !live.some(candidate => candidate.windowId === window.windowId &&
            candidate.session === window.session && candidate.webContents === shell)) {
            fail('TARGET_EXPIRED', 'App view owner changed during adoption')
          }
          return result
        },
      }
    },
  })
  function prune(): void {
    for (const [id, captured] of contexts) if (!captured.valid || captured.expires <= Date.now()) {
      captured.cleanup()
      contexts.delete(id)
    }
  }
  function current(captured: Captured, context: AppCapturedContext): boolean {
    const wc = captured.contents
    return !disposed && captured.valid && captured.expires > Date.now() &&
      captured.context.tabId === context.tabId && captured.context.windowId === context.windowId &&
      captured.context.documentId === context.documentId && !wc.isDestroyed() &&
      native.webContents.fromId(wc.id) === wc && wc.session === captured.session &&
      wc.mainFrame === captured.frame && !captured.frame.detached &&
      wc.getURL() === captured.context.url && captured.frame.url === captured.context.url
  }
  async function validateContext(context: AppCapturedContext): Promise<boolean> {
    prune()
    const captured = contexts.get(context.documentId)
    if (!captured || !current(captured, context)) return false
    const windows = await browserWindows()
    if (!windows.some(w => w.windowId === context.windowId && w.session === captured.session) || !current(captured, context)) return false
    try {
      const result = await options.sendToRenderer({ resource: 'apps', verb: 'host.validateTarget',
        options: { tabId: context.tabId, documentId: captured.rendererDocumentId } }, context.windowId)
      if ((result as { valid?: unknown } | null)?.valid !== true || !current(captured, context)) return false
      const liveWindows = await browserWindows()
      return liveWindows.some(w => w.windowId === context.windowId && w.session === captured.session) && current(captured, context)
    } catch { return false }
  }
  async function effect(context: AppCapturedContext, signal: AbortSignal, verb: string, extra: Record<string, unknown>): Promise<JsonValue> {
    if (signal.aborted) fail('CANCELLED', 'App run was cancelled')
    if (!await validateContext(context)) fail('TARGET_EXPIRED', 'The captured native browser document is no longer current')
    const captured = contexts.get(context.documentId) ?? fail('TARGET_EXPIRED', 'Captured document was released')
    // Last main-process effect gate: real WebContents, session, document and cancellation.
    if (signal.aborted) fail('CANCELLED', 'App run was cancelled')
    if (!current(captured, context)) fail('TARGET_EXPIRED', 'The captured browser document changed')
    const result = await options.sendToRenderer({ resource: 'apps', verb,
      options: { tabId: context.tabId, documentId: captured.rendererDocumentId, ...extra } }, context.windowId)
    // A dispatched native operation may already have committed; never retry on a lost reply.
    if (!current(captured, context) || signal.aborted) fail('TARGET_EXPIRED', 'Browser effect reply is stale; completion may already have occurred')
    return jsonResult(result)
  }
  return {
    artifactDeliveryReady: async () => !disposed && (await browserWindows()).some(window =>
      options.rendererReady?.(window.windowId) !== false && typeof window.createAppTab === 'function' &&
      window.webContents && !window.webContents.isDestroyed() && window.isCurrent?.() === true),
    capabilityUnavailableReasons: ELECTRON_APP_HOST_UNAVAILABLE_REASONS,
    async captureContext(target) {
      if (disposed) fail('APP_DISABLED', 'App host is disposed')
      prune()
      if (contexts.size >= 256) fail('LIMIT_EXCEEDED', 'Too many live browser contexts')
      const id = nativeTabId(target.tabId)
      if (target.windowId && !/^window_[1-9]\d*$/.test(target.windowId)) fail('INVALID_ARGUMENT', 'Invalid explicit window ID')
      const wc = native.webContents.fromId(id)
      if (!wc || wc.isDestroyed()) fail('TARGET_EXPIRED', 'Native tab is not live')
      const windows = (await browserWindows()).filter(w => (!target.windowId || w.windowId === target.windowId) && w.session === wc.session)
      if (disposed || wc.isDestroyed()) fail('TARGET_EXPIRED', 'App host or browser document closed during capture')
      if (!windows.length || windows.length > 32) fail('PERMISSION_DENIED', 'Target is not in the app profile browser namespace')
      if (wc.mainFrame.detached || !wc.getURL() || wc.mainFrame.url !== wc.getURL()) fail('TARGET_EXPIRED', 'Browser document is changing')
      const context: AppCapturedContext = { tabId: target.tabId, windowId: '', documentId: `document_${randomUUID()}`,
        title: wc.getTitle().slice(0, 4096), url: wc.getURL().slice(0, 16384) }
      const captured: Captured = { context, contents: wc, session: wc.session, frame: wc.mainFrame,
        rendererDocumentId: '', expires: Date.now() + APP_LIMITS.contextTtlMs, valid: true, cleanup: () => {} }
      const invalidate = (): void => { captured.valid = false }
      const navigation = (_event: Electron.Event, _url: string, _inPlace: boolean, main: boolean): void => { if (main !== false) invalidate() }
      wc.on('did-start-navigation', navigation)
      wc.on('did-navigate', invalidate)
      wc.on('did-navigate-in-page', invalidate)
      wc.on('render-process-gone', invalidate)
      wc.on('destroyed', invalidate)
      captured.cleanup = () => {
        wc.removeListener('did-start-navigation', navigation)
        wc.removeListener('did-navigate', invalidate)
        wc.removeListener('did-navigate-in-page', invalidate)
        wc.removeListener('render-process-gone', invalidate)
        wc.removeListener('destroyed', invalidate)
      }
      // Reserve before renderer awaits, keeping concurrent capture quotas bounded.
      if (contexts.size >= 256) { captured.cleanup(); fail('LIMIT_EXCEEDED', 'Too many live browser contexts') }
      contexts.set(context.documentId, captured)
      try {
        for (const window of windows) {
          const reply = await options.sendToRenderer({ resource: 'apps', verb: 'host.captureTarget', options: { tabId: target.tabId } }, window.windowId)
          const doc = (reply as { documentId?: unknown } | null)?.documentId
          if (typeof doc !== 'string' || !doc || doc.length > 200) continue
          context.windowId = window.windowId
          captured.rendererDocumentId = doc
          if (!current(captured, context)) fail('TARGET_EXPIRED', 'Browser document changed during capture')
          return { ...context }
        }
        return fail('PERMISSION_DENIED', 'Target is not a native tab in an app-profile Radius window')
      } catch (error) {
        captured.cleanup()
        contexts.delete(context.documentId)
        throw error
      }
    },
    validateContext,
    splitTab: (context, direction, signal) => effect(context, signal, 'host.split', { direction }),
    // Deliberately no createDraft port: runtime admission must fail BEFORE splitAndDraft
    // performs a split. A verified, surface-bound create-if-empty primitive is required.
    async openView({ bundle, installation, instance, view }) {
      const definition = bundle.manifest.provides.views[view]
      if (!definition || bundle.digest !== installation.releaseDigest || !installation.enabled ||
        (instance && instance.installationId !== installation.id)) fail('PERMISSION_DENIED', 'Invalid pinned app view')
      const files = new Map(Object.entries(bundle.files).map(([path, base64]) => [path, Buffer.from(base64, 'base64')]))
      return views.open({ kind: 'app', installationId: installation.id, instanceId: instance?.id,
        releaseDigest: bundle.digest, epoch: installation.epoch, title: definition.title, entry: definition.entry, files })
    },
    async openArtifact(artifact) {
      if (Buffer.byteLength(artifact.html) > APP_LIMITS.outputBytes) fail('LIMIT_EXCEEDED', 'Artifact exceeds source limit')
      return views.open({ kind: 'artifact', installationId: artifact.installationId, instanceId: artifact.instanceId,
        releaseDigest: artifact.releaseDigest, title: artifact.title, entry: 'index.html',
        files: new Map([['index.html', Buffer.from(artifact.html)]]) })
    },
    revokeViews: (installationId, instanceId) => views.revoke(installationId, instanceId),
    closeView: (viewId, principal) => views.close(viewId, principal),
    async openManagement() {
      const render = options.renderManagementPage ?? (await import('./management-page')).renderAppsManagementPage
      const html = render()
      if (typeof html !== 'string' || Buffer.byteLength(html) > APP_LIMITS.outputBytes) fail('LIMIT_EXCEEDED', 'Invalid first-party management document')
      return views.open({ kind: 'management', installationId: 'radius-management', releaseDigest: 'host',
        title: 'Radius Apps', entry: 'index.html', files: new Map([['index.html', Buffer.from(html)]]) })
    },
    async dispose() {
      disposed = true
      for (const captured of contexts.values()) { captured.valid = false; captured.cleanup() }
      contexts.clear()
      await views.dispose()
    },
  }
}
