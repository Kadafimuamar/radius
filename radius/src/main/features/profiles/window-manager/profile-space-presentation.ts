import type { BrowserWindow } from 'electron'
import { StableProfileSpacePresentation, type StableSpaceWindow } from './stable-profile-space-presentation'
import { requestProfileWindowClose } from './request-profile-window-close'
import { retainWindowSessionsDuringClose } from '../../../windows/window-close-session-retention'
import { registerWindowCloseDeferral } from '../../../windows/window-close-deferral'
import { refreshSplitPaneShortcutScope } from '../../../lib/keybindings/split-pane-shortcut-scope'
import type { BrowserSurfaceRegistry } from './browser-surface-registry'

// The pinned Electron release provides the validated native presentation API.
// Keep an explicit opt-out for diagnosis; never emulate a missing engine API.
export const stableProfileWindowEnabled = process.platform === 'darwin'
  && process.env.RADIUS_SPACES_STABLE_HOST !== '0'

export type SpacePresentationWindow = BrowserWindow & StableSpaceWindow
let presentation: StableProfileSpacePresentation<SpacePresentationWindow> | null = null

/** A Space window accepted its close and then neither closed nor refused. */
export type SpaceWindowCloseStall = {
  windowId: number
  hostWindowId: number
  activeSource: boolean
  elapsedMs: number
  tabPrompts: number
}

/** A Space window whose contents are shown by its host became visible itself. */
export type BackingWindowExposure = {
  windowId: number
  hostWindowId: number
  webContentsId: number
  rendererPid: number
  mainPid: number
  visible: boolean
  activeSource: boolean
  focused: boolean
  hostVisible: boolean
  hostFocused: boolean
  closing: boolean
  msSincePresented: number | null
}

export function configureProfileSpacePresentation(
  chrome: ConstructorParameters<typeof StableProfileSpacePresentation<SpacePresentationWindow>>[0],
  lifecycle: Omit<NonNullable<ConstructorParameters<typeof StableProfileSpacePresentation<SpacePresentationWindow>>[1]>, 'requestClose'>,
  observers: { closeStalled?(stall: SpaceWindowCloseStall): void } = {},
  registry?: BrowserSurfaceRegistry<SpacePresentationWindow>,
): void {
  if (!stableProfileWindowEnabled) return
  const surfaces = new StableProfileSpacePresentation<SpacePresentationWindow>({
    ...chrome,
    focus: target => {
      // The focus callback runs after surface.active commits. chrome.present
      // still sees the source, and native viewport focus preserves activation,
      // so no browser-window-focus event will repair stale registrations.
      refreshSplitPaneShortcutScope()
      chrome.focus(target)
    },
  }, { ...lifecycle,
    requestClose: window => requestProfileWindowClose(window, { onStalled: stall => {
      observers.closeStalled?.({ windowId: window.id, hostWindowId: surfaces.host(window).id,
        activeSource: surfaces.active(window) === window, ...stall })
    } }) }, registry)
  presentation = surfaces
}

export function profileSpaceIsClosing(window: BrowserWindow): boolean {
  return presentation?.isClosing(window as SpacePresentationWindow) ?? false
}

export function cancelProfileSurfaceClosePasses(): void {
  presentation?.cancelClosePasses()
}

export function presentProfileSpaceClosePrompt(window: BrowserWindow): ((accepted: boolean) => void) | null {
  return presentation?.presentClosePrompt(window as SpacePresentationWindow) ?? null
}

export function installProfileSurfaceCloseHandler(
  window: BrowserWindow,
  shouldCoordinate: () => boolean,
  isQuitting: () => boolean,
  reportError: (error: unknown) => void,
): void {
  if (!presentation) return
  window.on('close', event => {
    // Native quit handles ordinary windows; neutral hosts still need their
    // coordinator. Coordination policy (including NUX) is not quit intent.
    const quitting = isQuitting()
    if (event.defaultPrevented) return
    if (!quitting && presentation?.isUncoordinatedBackingClose(window as SpacePresentationWindow)
      && window.isVisible()) {
      // An exposed backing window's X is not Delete Space. Hidden internal
      // closes (e.g. an emptied tear-out source) keep their existing semantics.
      event.preventDefault()
      try { presentation.dismissBackingWindow(window as SpacePresentationWindow) }
      catch (error) { reportError(error) }
      return
    }
    if ((!shouldCoordinate() && !presentation?.isNeutralHost(window as SpacePresentationWindow))
      || !presentation?.interceptClose(window as SpacePresentationWindow)) return
    const members = [window, ...presentation.members(window as SpacePresentationWindow)]
    const completion = presentation.close(window as SpacePresentationWindow)
    if (quitting) retainWindowSessionsDuringClose(members, completion)
    registerWindowCloseDeferral(event, completion)
    event.preventDefault()
    void completion.catch(reportError)
  })
}

/** Nothing should show a Space window while its host shows its contents: the
 * window is empty, and it looks like a second, blank browser window. Several
 * native and app paths still name a tab's own window when they mean the window
 * the user sees. Put such a window straight back, leave the selected Space
 * alone, and say which window it was so the path that showed it can be found. */
export function installBackingWindowExposureGuard(
  window: BrowserWindow,
  exposed: (exposure: BackingWindowExposure) => void,
  reportError: (error: unknown) => void,
): void {
  if (!presentation) return
  window.on('show', () => {
    const backing = presentation?.backing(window as SpacePresentationWindow)
    if (!backing || backing.host.isDestroyed()) return
    const exposure: BackingWindowExposure = { windowId: window.id, hostWindowId: backing.host.id,
      webContentsId: window.webContents.id, rendererPid: 0, mainPid: process.pid, visible: window.isVisible(),
      activeSource: backing.active, focused: window.isFocused(), hostVisible: backing.host.isVisible(),
      hostFocused: backing.host.isFocused(), closing: backing.closing, msSincePresented: backing.msSincePresented }
    try {
      window.hide()
      // The empty window took the keyboard from the surface the user is using.
      if (exposure.focused && exposure.hostVisible) backing.host.focus()
    } catch (error) { reportError(error) }
    // Native show events may arrive asynchronously. Record physical visibility
    // before recovery and renderer ownership, without delaying the hide or
    // allowing a renderer that exits during recovery to prevent the report.
    try {
      if (!window.webContents.isDestroyed()) exposure.rendererPid = window.webContents.getOSProcessId()
    } catch (error) { reportError(error) }
    try { exposed(exposure) }
    catch (error) { reportError(error) }
  })
}

export function createProfileSpaceSurface(host: BrowserWindow, initial: BrowserWindow): void {
  if (!presentation) throw new Error('Same-window Spaces are not enabled.')
  presentation.createSurface(host as SpacePresentationWindow, initial as SpacePresentationWindow)
}

export function isProfileSpacePresentationHost(window: BrowserWindow): boolean {
  return presentation?.isNeutralHost(window as SpacePresentationWindow) ?? false
}

export function attachProfileSpacePresentation(source: BrowserWindow, target: BrowserWindow): void {
  if (!presentation) return
  const window = target as SpacePresentationWindow
  if (typeof window.setBrowserWindowPresentationHost !== 'function') {
    throw new Error('Same-window Spaces require the Electron full-window presentation API.')
  }
  presentation.attach(source as SpacePresentationWindow, window)
}

export function profileSpaceHost(window: BrowserWindow): BrowserWindow {
  return presentation?.host(window as SpacePresentationWindow) ?? window
}

export function activeProfileSpaceWindow(window: BrowserWindow): BrowserWindow {
  return presentation?.active(window as SpacePresentationWindow) ?? window
}

export function focusActiveProfileSpace(window: BrowserWindow): void {
  presentation?.focusActive(window as SpacePresentationWindow)
}

export function onProfileSpaceDeactivated(window: BrowserWindow, listener: () => void): () => void {
  return presentation?.onDeactivated(window as SpacePresentationWindow, listener) ?? (() => {})
}

export function presentProfileSpace(source: BrowserWindow, target: BrowserWindow): void {
  if (!presentation) throw new Error('Same-window Spaces are not enabled.')
  presentation.present(source as SpacePresentationWindow, target as SpacePresentationWindow)
}

export function prepareProfileSpacePresentation(source: BrowserWindow, target: BrowserWindow) {
  if (!presentation) throw new Error('Same-window Spaces are not enabled.')
  return presentation.prepare(source as SpacePresentationWindow, target as SpacePresentationWindow)
}

export async function closeProfileSpaceMember(window: BrowserWindow): Promise<boolean> {
  if (!presentation) return requestProfileWindowClose(window)
  const host = presentation.host(window as SpacePresentationWindow)
  const bounds = host.getBounds()
  return presentation.closeMember(window as SpacePresentationWindow, replacement => {
    if (host === window && replacement !== window) replacement.setBounds(bounds)
  })
}

export function forgetProfileSpacePresentation(windowId: number) {
  return presentation?.closed(windowId) ?? null
}
