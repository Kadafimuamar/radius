import { app, type BrowserWindow } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { scheduleJsonWrite } from '@main/lib/persistence/deferred-json-file'
import { showWindowRespectingActivationMode, testWindowsMustRemainHidden } from '@main/windows/agent-window-mode'
import { NativeShellAttachTimeoutError, NativeShellNotRequestedError } from '@main/features/native-shell/native-shell-readiness'
import { ProfileSpaceReadinessDeferredError, ProfileSpacesController, type ProfileSpacesHost } from './profile-spaces-controller'
import type { BrowserSurfaceRegistry } from './browser-surface-registry'

const statePath = () => join(app.getPath('userData'), 'browser-shell-spaces.json')
let lastSelection: { path: string; id: string } | undefined

export function readLastActiveSpace(): string | undefined {
  if (lastSelection?.path === statePath()) return lastSelection.id
  try {
    const value = JSON.parse(readFileSync(statePath(), 'utf8'))
    if (value?.version === 2 && typeof value.activeSpaceId === 'string') return value.activeSpaceId
    return value?.version === 1 && typeof value.activeProfileId === 'string' ? value.activeProfileId : undefined
  } catch { return undefined }
}

/** Document readiness, with complete listener cleanup on failure/teardown.
 * A retained hidden renderer cannot paint until it is presented. Native chrome
 * attachment is awaited separately; waiting for first paint here deadlocks a
 * cold same-window switch behind the presentation it is supposed to prepare.
 * This timeout is a startup failure bound, not a UI animation/input delay. */
export function waitForSpaceWindow(window: BrowserWindow): Promise<void> {
  if (window.isDestroyed() || window.webContents.isDestroyed()) return Promise.reject(new Error('Space was closed.'))
  if (window.webContents.getURL() && !window.webContents.isLoadingMainFrame()) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timeout)
      window.webContents.removeListener('did-finish-load', ready)
      window.removeListener('closed', closed)
      window.webContents.removeListener('did-fail-load', failed)
      if (error) reject(error); else resolve()
    }
    const ready = () => finish()
    const closed = () => finish(new Error('Space was closed before it was ready.'))
    const failed = (_event: unknown, code: number, description: string, _url: string, main: boolean) => {
      if (main && code !== -3) finish(new Error(`Unable to open Space: ${description}`))
    }
    const timeout = setTimeout(() => finish(new Error('The Space did not finish opening. Try again.')), 30_000)
    window.webContents.once('did-finish-load', ready)
    window.once('closed', closed)
    window.webContents.on('did-fail-load', failed)
  })
}

function transitionFullscreen(window: BrowserWindow, fullscreen: boolean): Promise<void> {
  if (window.isFullScreen() === fullscreen) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer)
      window.removeListener('enter-full-screen', completed)
      window.removeListener('leave-full-screen', completed)
      window.removeListener('closed', closed)
      if (error) reject(error); else resolve()
    }
    const completed = () => finish()
    const closed = () => finish(new Error('Space closed during fullscreen transition.'))
    const timer = setTimeout(() => finish(new Error('Fullscreen transition did not complete.')), 5_000)
    if (fullscreen) window.once('enter-full-screen', completed)
    else window.once('leave-full-screen', completed)
    window.once('closed', closed)
    try { window.setFullScreen(fullscreen) } catch (error) { finish(error as Error) }
  })
}

export async function presentSpaceWindow(source: BrowserWindow, target: BrowserWindow,
  prepareTransition?: (source: BrowserWindow, target: BrowserWindow) => void): Promise<void> {
  if (source.isDestroyed() || target.isDestroyed()) throw new Error('Space was closed.')
  const fullscreen = source.isFullScreen()
  const simpleFullscreen = source.isSimpleFullScreen()
  const maximized = source.isMaximized()
  const bounds = source.getNormalBounds()
  // Native fullscreen is an asynchronous OS transition. Do not hide a window
  // while it still owns a fullscreen desktop or leave a stranded blank Space.
  try {
    await transitionFullscreen(source, false)
    if (source.isDestroyed() || target.isDestroyed()) throw new Error('Space was closed.')
    if (simpleFullscreen) source.setSimpleFullScreen(false)
    await transitionFullscreen(target, false)
    if (target.isSimpleFullScreen()) target.setSimpleFullScreen(false)
    if (target.isMinimized()) target.restore()
    if (target.isMaximized()) target.unmaximize()
    const targetBounds = target.getNormalBounds()
    if (bounds.x !== targetBounds.x || bounds.y !== targetBounds.y ||
      bounds.width !== targetBounds.width || bounds.height !== targetBounds.height) {
      target.setBounds(bounds, false)
    }
    if (maximized) target.maximize()
    if (simpleFullscreen) target.setSimpleFullScreen(true)
    // Prepare native sidebar paging before the OS focus/visibility handoff.
    // The animation never delays focus or input.
    // Presentation remains usable if the native animation is unavailable.
    try { prepareTransition?.(source, target) }
    catch (error) { console.warn('[spaces] Could not animate Space transition', error) }
    // The diagnostic non-stable-host path has no native viewport-source
    // handoff to release deferred content. Activate only on this real selection,
    // never during collection readiness or background transfer preparation.
    const activate = (target as BrowserWindow & { activateBrowserTabSession?: () => boolean }).activateBrowserTabSession
    if (activate && !activate.call(target)) throw new Error('The target Space could not activate its saved tabs.')
    showWindowRespectingActivationMode(target)
    if (!testWindowsMustRemainHidden() && !target.isVisible()) throw new Error('The target Space could not be shown.')
    source.hide()
    if (fullscreen) await transitionFullscreen(target, true)
  } catch (error) {
    if (!source.isDestroyed()) {
      // Roll back the presentation only; never close either runtime or lose
      // the source's unsaved content when macOS refuses a transition.
      if (!target.isDestroyed()) {
        await transitionFullscreen(target, false).catch(() => {})
        target.hide()
      }
      showWindowRespectingActivationMode(source)
      if (fullscreen) await transitionFullscreen(source, true).catch(() => {})
      if (simpleFullscreen) source.setSimpleFullScreen(true)
    }
    throw error
  }
}

export function createProfileSpaces(deps: {
  spaceId: (window: BrowserWindow) => string | null
  hasSpace: (id: string) => boolean
  create: (spaceId: string, source: BrowserWindow) => BrowserWindow
  selected: (id: string) => void
  ready?: (window: BrowserWindow) => Promise<void>
  /** Native window sessions can present before their optional host document loads. */
  documentIndependent?: (window: BrowserWindow) => boolean
  diagnostic?: (phase: string, window: BrowserWindow, source?: BrowserWindow) => void
  beginOperation?: ProfileSpacesHost<BrowserWindow>['beginOperation']
  collection?: ProfileSpacesHost<BrowserWindow>['collection']
  prewarm?: ProfileSpacesHost<BrowserWindow>['prewarm']
  prepareTransition?: (source: BrowserWindow, target: BrowserWindow) => void
  present?: (source: BrowserWindow, target: BrowserWindow) => Promise<void>
  preparePresentation?: ProfileSpacesHost<BrowserWindow>['preparePresentation']
}, surfaces?: BrowserSurfaceRegistry<BrowserWindow>): ProfileSpacesController<BrowserWindow> {
  return new ProfileSpacesController({ ...deps,
    ready: async window => {
      const operation = deps.beginOperation?.('runtime-ready', { windowId: window.id })
      let stage: 'document' | 'native-shell' = 'document'
      let phase = 'space-document'
      deps.diagnostic?.(`${phase}:wait`, window)
      try {
        if (!deps.documentIndependent?.(window)) await waitForSpaceWindow(window)
        deps.diagnostic?.(`${phase}:ready`, window)
        stage = 'native-shell'
        phase = 'space-native-shell'
        deps.diagnostic?.(`${phase}:wait`, window)
        await deps.ready?.(window)
        deps.diagnostic?.(`${phase}:ready`, window)
        operation?.finish('succeeded', { stage })
      } catch (error) {
        // A page still on the sign-in or first-run screen has not mounted its
        // browser shell, so it never asks for the sidebar. That is not a
        // failed Space: the collection is prepared again when it attaches.
        const deferred = error instanceof NativeShellNotRequestedError && !window.isDestroyed()
        deps.diagnostic?.(`${phase}:${deferred ? 'deferred' : 'failed'}`, window)
        // An attach that was asked for and never completed says how often it
        // was asked and why the last request was turned away.
        const attach = error instanceof NativeShellAttachTimeoutError
          ? { attachRequests: error.attachRequests, attachRefusal: error.lastRefusal ?? 'none' } : {}
        operation?.finish(window.isDestroyed() ? 'cancelled' : deferred ? 'deferred' : 'failed', { stage, ...attach })
        if (deferred) throw new ProfileSpaceReadinessDeferredError({ cause: error })
        throw error
      }
    },
    present: deps.present ?? ((source, target) => presentSpaceWindow(source, target, deps.prepareTransition)),
    selected: id => {
      // Tabs/layout remain in the existing engine session store; this is only
      // a launch preference, not another tab/profile database.
      const path = statePath()
      lastSelection = { path, id }
      try { scheduleJsonWrite(path, { version: 2, activeSpaceId: id }) }
      catch (error) { console.warn('[spaces] Could not save active Space', error) }
      deps.selected(id)
    },
  }, surfaces)
}
