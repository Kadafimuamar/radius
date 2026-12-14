import { app, BrowserWindow, ipcMain, session, type Rectangle, type Session } from 'electron'
import { existsSync, unlinkSync } from 'fs'
import { join } from 'path'
import {
  TAB_SESSION_LOAD_CHANNEL,
  tabSessionPresentation,
  TAB_SESSION_SAVE_CHANNEL,
  browserShellProfileTabSessionSnapshotForNativeRestore,
  browserShellTabSessionSnapshotForNativeRestore,
  normalizeBrowserShellProfileTabSessionSnapshot,
  normalizeBrowserShellTabSessionSnapshot,
  orderBrowserShellProfileWindowsForStartup,
  tabSessionSnapshotForProfileWindow,
  upsertProfileWindowSession,
  type BrowserShellProfileTabSessionSnapshot,
  type BrowserShellProfileWindowSession,
  type BrowserShellPersistedWindowBounds,
  type BrowserShellPersistedWindowState,
  type BrowserShellNativeProfileTabSessionSnapshot,
  type BrowserShellTabSessionSnapshot,
} from '@shared/tabs/tab-session'
import { getProfileRegistry, type ProfileRegistry } from '@main/features/profiles/registry/profile-registry'
import { compareTabSessionSnapshots } from '@main/features/tabs/tab-session-equivalence'
import { requirePersistedBrowserTabIds } from '@shared/tabs/live-browser-tab-ids'
import { reportTabSessionFailure, reportTabSessionSuccess } from './tab-session-monitor'
import { observeSyncOperation } from '@main/lib/observability/operation'
import { activeProfileSpaceWindow, profileSpaceHost } from '@main/features/profiles/window-manager/profile-space-presentation'

type ResolveProfileId = (windowId: number) => string | null
type RegisterTabSessionHandlersOptions = {
  shouldPersistProfile?: (profileId: string | null) => boolean
  shouldPersistWindow?: (window: BrowserWindow) => boolean
  shouldSkipWindowSnapshot?: (window: BrowserWindow, snapshot: BrowserShellTabSessionSnapshot) => boolean
  didPersistWindow?: (window: BrowserWindow) => void
  /** Managed windows ignore renderer payloads and drain the native owner. */
  saveNativeWindow?: (window: BrowserWindow) => Promise<boolean> | undefined
}
type BrowserProfileSession = Session & {
  getBrowserTabSession?: () => unknown
  setBrowserTabSession?: (snapshot: BrowserShellNativeProfileTabSessionSnapshot) => void
  setBrowserTabSessionWindow?: (
    window: BrowserShellProfileWindowSession,
    options?: { active?: boolean; maxWindows?: number; updatedAt?: number }
  ) => void
  clearBrowserTabSession?: () => void
}
type BrowserWindowWithNormalBounds = BrowserWindow & {
  getNormalBounds?: () => Rectangle
}

const MAX_WINDOWS = 50
const windowSessionIds = new Map<number, string>()

function normalizeSnapshot(value: unknown): BrowserShellTabSessionSnapshot | null {
  return normalizeBrowserShellTabSessionSnapshot(value)
}

function normalizeProfileSnapshot(value: unknown): BrowserShellProfileTabSessionSnapshot | null {
  return normalizeBrowserShellProfileTabSessionSnapshot(value)
}

function boundsSnapshot(bounds: Rectangle): BrowserShellPersistedWindowBounds {
  return {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.max(1, Math.round(bounds.width)),
    height: Math.max(1, Math.round(bounds.height)),
  }
}

function captureWindowState(window: BrowserWindow): BrowserShellPersistedWindowState {
  // Persist the physical surface geometry, not the stale hidden backing
  // window. Tab/session identity still belongs to the supplied runtime.
  const host = profileSpaceHost(window)
  const windowWithNormalBounds = host as BrowserWindowWithNormalBounds
  const normalBounds =
    host.isMinimized() || host.isMaximized() || host.isFullScreen()
      ? windowWithNormalBounds.getNormalBounds?.() ?? host.getBounds()
      : host.getBounds()
  return {
    bounds: boundsSnapshot(normalBounds),
    ...(host.isMaximized() ? { maximized: true } : {}),
    ...(host.isFullScreen() ? { fullscreen: true } : {}),
  }
}

function profileSessionFor(profileId: string | null, registry = getProfileRegistry()): BrowserProfileSession | null {
  const resolvedProfileId =
    profileId && profileId.trim() ? profileId : registry.getDefaultProfileId()
  const profile = resolvedProfileId ? registry.getProfile(resolvedProfileId) : null
  return profile ? session.fromPartition(profile.partition) as BrowserProfileSession : null
}

function retireObsoleteTabSessionFiles(profileId: string | null): void {
  const registry = getProfileRegistry()
  const resolvedProfileId =
    profileId && profileId.trim() ? profileId : registry.getDefaultProfileId()
  const profile = resolvedProfileId ? registry.getProfile(resolvedProfileId) : null
  const safeProfileId = (profileId && profileId.trim() ? profileId.trim() : 'default')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
  const paths = new Set([
    join(app.getPath('userData'), 'tab-sessions', `${safeProfileId}.json`),
    ...(profile?.storagePath
      ? [join(profile.storagePath, 'browser-shell', 'tab-session.json')]
      : []),
  ])
  for (const filePath of paths) {
    if (!existsSync(filePath)) continue
    try {
      unlinkSync(filePath)
    } catch (error) {
      console.warn('[browser-shell] failed to retire obsolete tab session snapshot', {
        filePath,
        error,
      })
    }
  }
}

function canWriteProfileSnapshotToNative(
  snapshot: BrowserShellProfileTabSessionSnapshot,
): boolean {
  return snapshot.windows.every((window) => window.tabs.length > 0 || window.groups.length > 0)
}

function canWriteWindowSnapshotToNative(snapshot: BrowserShellTabSessionSnapshot): boolean {
  return snapshot.tabs.length > 0 || snapshot.groups.length > 0
}

/** The native store answered, but with something that is not a tab session. */
class InvalidNativeTabSessionError extends Error {}

function readProfileSnapshot(profileId: string | null, strict = false, registry = getProfileRegistry()): BrowserShellProfileTabSessionSnapshot | null {
  return observeSyncOperation('persistence.read', () => readProfileSnapshotImpl(profileId, strict, registry))
}

function readProfileSnapshotImpl(profileId: string | null, strict: boolean, registry: ProfileRegistry): BrowserShellProfileTabSessionSnapshot | null {
  const startedAt = performance.now()
  const browserSession = profileSessionFor(profileId, registry)
  if (typeof browserSession?.getBrowserTabSession !== 'function') {
    reportTabSessionFailure('read', 'api-unavailable')
    if (strict) throw new Error('Native browser tab session read API is unavailable')
    console.error('[browser-shell] native browser tab session read API is unavailable')
    return null
  }
  let invalidSnapshot = false
  try {
    const raw = browserSession.getBrowserTabSession()
    const snapshot = normalizeProfileSnapshot(raw)
    if (raw != null && !snapshot) {
      invalidSnapshot = true
      reportTabSessionFailure('read', 'invalid-snapshot')
      if (strict) throw new InvalidNativeTabSessionError('Invalid native browser tab session')
      return null
    }
    reportTabSessionSuccess('read', performance.now() - startedAt)
    return snapshot
  } catch (error) {
    if (invalidSnapshot) throw error // Strict validation already reported its own reason.
    reportTabSessionFailure('read', 'native-error', { error, phase: 'get-profile', elapsedMs: performance.now() - startedAt })
    if (strict) throw error
    console.warn('[browser-shell] failed to load native browser tab session snapshot', error)
    return null
  }
}

function writeProfileSnapshot(
  profileId: string | null,
  snapshot: BrowserShellProfileTabSessionSnapshot,
  registry = getProfileRegistry(),
): boolean {
  return observeSyncOperation('persistence.write', () => writeProfileSnapshotImpl(profileId, snapshot, registry))
}

function writeProfileSnapshotImpl(profileId: string | null, snapshot: BrowserShellProfileTabSessionSnapshot, registry: ProfileRegistry): boolean {
  const startedAt = performance.now()
  const normalized = normalizeProfileSnapshot(snapshot)
  if (!normalized) return false
  const browserSession = profileSessionFor(profileId, registry)
  if (!canWriteProfileSnapshotToNative(normalized)) return false
  if (typeof browserSession?.setBrowserTabSession !== 'function') {
    reportTabSessionFailure('write', 'api-unavailable')
    console.error('[browser-shell] native browser tab session write API is unavailable')
    return false
  }
  let previous: BrowserShellProfileTabSessionSnapshot | null | undefined
  try {
    previous = readProfileSnapshot(profileId, true, registry)
    // Restore preparation adds tab loading policy. Verify what we submit,
    // including that policy, rather than the pre-import representation.
    const nativeSnapshot = browserShellProfileTabSessionSnapshotForNativeRestore(normalized)
    browserSession.setBrowserTabSession(nativeSnapshot)
    const readback = typeof browserSession.getBrowserTabSession === 'function'
      ? normalizeProfileSnapshot(browserSession.getBrowserTabSession())
      : null
    if (!readback || !compareTabSessionSnapshots(readback, nativeSnapshot).equivalent) {
      restorePreviousNativeSnapshot(browserSession, previous)
      reportTabSessionFailure('write', 'round-trip-mismatch')
      console.error('[browser-shell] native browser tab session write did not round-trip')
      return false
    }
    retireObsoleteTabSessionFiles(profileId)
    reportTabSessionSuccess('write', performance.now() - startedAt)
    return true
  } catch (error) {
    if (previous !== undefined) restorePreviousNativeSnapshot(browserSession, previous)
    reportTabSessionFailure('write', 'native-error', { error, phase: 'set-profile', elapsedMs: performance.now() - startedAt })
    console.warn('[browser-shell] failed to save native browser tab session snapshot', error)
    return false
  }
}

/** A lossy native write must not replace the user's last complete session. */
function restorePreviousNativeSnapshot(
  browserSession: BrowserProfileSession,
  previous: BrowserShellProfileTabSessionSnapshot | null,
): void {
  try {
    if (previous) browserSession.setBrowserTabSession?.(previous)
    else browserSession.clearBrowserTabSession?.()
    const restored = normalizeProfileSnapshot(browserSession.getBrowserTabSession?.())
    if (previous ? !restored || !compareTabSessionSnapshots(restored, previous).equivalent : restored !== null) {
      throw new Error('Session rollback did not round-trip')
    }
  } catch (error) {
    reportTabSessionFailure('write', 'native-error', { error, phase: 'rollback' })
    console.error('[browser-shell] could not restore the previous complete tab session')
  }
}

function clearProfileSnapshot(profileId: string | null): boolean {
  return observeSyncOperation('persistence.clear', () => clearProfileSnapshotImpl(profileId))
}

function clearProfileSnapshotImpl(profileId: string | null): boolean {
  const startedAt = performance.now()
  const browserSession = profileSessionFor(profileId)
  if (typeof browserSession?.clearBrowserTabSession !== 'function') {
    reportTabSessionFailure('clear', 'api-unavailable')
    console.error('[browser-shell] native browser tab session clear API is unavailable')
    return false
  }
  try {
    browserSession.clearBrowserTabSession()
    retireObsoleteTabSessionFiles(profileId)
    reportTabSessionSuccess('clear', performance.now() - startedAt)
    return true
  } catch (error) {
    reportTabSessionFailure('clear', 'native-error', { error, phase: 'clear-profile', elapsedMs: performance.now() - startedAt })
    console.warn('[browser-shell] failed to clear native browser tab session snapshot', error)
    return false
  }
}

export function writeTabSessionProfileSnapshot(
  profileId: string | null,
  snapshot: BrowserShellProfileTabSessionSnapshot | null,
  registry?: ProfileRegistry,
): boolean {
  return snapshot ? writeProfileSnapshot(profileId, snapshot, registry) : clearProfileSnapshot(profileId)
}

function writeProfileWindowSnapshot(
  profileId: string | null,
  windowSessionId: string,
  snapshot: BrowserShellTabSessionSnapshot,
  options: { active?: boolean } = {},
): boolean {
  return observeSyncOperation('persistence.write_window', () => writeProfileWindowSnapshotImpl(profileId, windowSessionId, snapshot, options))
}

function writeProfileWindowSnapshotImpl(profileId: string | null, windowSessionId: string, snapshot: BrowserShellTabSessionSnapshot, options: { active?: boolean } = {}): boolean {
  const startedAt = performance.now()
  const updatedAt = Date.now()
  const windowSnapshot: BrowserShellProfileWindowSession = {
    id: windowSessionId,
    updatedAt,
    tabs: snapshot.tabs,
    groups: snapshot.groups,
    activeTabId: snapshot.activeTabId,
    ...(snapshot.layout ? { layout: snapshot.layout } : {}),
    ...(snapshot.window ? { window: snapshot.window } : {}),
  }
  const browserSession = profileSessionFor(profileId)
  if (!canWriteWindowSnapshotToNative(snapshot)) return false
  const nativeWindowSnapshot = {
    ...windowSnapshot,
    ...browserShellTabSessionSnapshotForNativeRestore(snapshot),
  }
  if (typeof browserSession?.setBrowserTabSessionWindow !== 'function') {
    reportTabSessionFailure('write', 'api-unavailable')
    console.error('[browser-shell] native browser tab session window write API is unavailable')
    return false
  }
  let previousProfileSnapshot: BrowserShellProfileTabSessionSnapshot | null
  try {
    previousProfileSnapshot = readProfileSnapshot(profileId, true)
  } catch (error) {
    // A session that cannot be read is not an empty one. Without it there is
    // nothing to check the write against, and rolling back a failed write
    // would clear every saved window of the profile. Leave it untouched. A
    // stored value that is not a session at all cannot be restored either, so
    // that one is still replaced.
    if (!(error instanceof InvalidNativeTabSessionError)) {
      console.warn('[browser-shell] skipped saving a tab session window; the saved session could not be read', error)
      return false
    }
    previousProfileSnapshot = null
  }
  // Retain every imported space when one window is subsequently saved.
  const maxWindows = Math.max(MAX_WINDOWS, (previousProfileSnapshot?.windows.length ?? 0) + 1)
  const expectedProfileSnapshot = upsertProfileWindowSession(
    previousProfileSnapshot,
    windowSessionId,
    nativeWindowSnapshot,
    {
      active: options.active,
      maxWindows,
      updatedAt,
    },
  )
  try {
    browserSession.setBrowserTabSessionWindow(
      nativeWindowSnapshot,
      {
        active: options.active,
        maxWindows,
        updatedAt,
      },
    )
    const readback = typeof browserSession.getBrowserTabSession === 'function'
      ? normalizeProfileSnapshot(browserSession.getBrowserTabSession())
      : null
    if (!readback || !compareTabSessionSnapshots(readback, expectedProfileSnapshot).equivalent) {
      restorePreviousNativeSnapshot(browserSession, previousProfileSnapshot)
      reportTabSessionFailure('write', 'round-trip-mismatch')
      console.error('[browser-shell] native browser tab session window write did not round-trip')
      return false
    }
    retireObsoleteTabSessionFiles(profileId)
    reportTabSessionSuccess('write', performance.now() - startedAt)
    return true
  } catch (error) {
    if (browserSession) restorePreviousNativeSnapshot(browserSession, previousProfileSnapshot)
    reportTabSessionFailure('write', 'native-error', { error, phase: 'set-window', elapsedMs: performance.now() - startedAt })
    console.warn('[browser-shell] failed to save native browser tab session window', error)
    return false
  }
}

export function readTabSessionSnapshot(
  profileId: string | null,
  windowSessionId?: string | null,
): BrowserShellTabSessionSnapshot | null {
  const profileSnapshot = readProfileSnapshot(profileId)
  return tabSessionSnapshotForProfileWindow(profileSnapshot, windowSessionId)
}

export function readTabSessionWindowState(
  profileId: string | null,
  windowSessionId?: string | null,
): BrowserShellPersistedWindowState | null {
  return readTabSessionSnapshot(profileId, windowSessionId)?.window ?? null
}

export function readTabSessionWindows(profileId: string | null): BrowserShellProfileWindowSession[] {
  const profileSnapshot = readProfileSnapshot(profileId)
  if (!profileSnapshot) return []
  return orderBrowserShellProfileWindowsForStartup(
    profileSnapshot.windows,
    profileSnapshot.lastActiveWindowId,
  )
}

/** Preserve last-active metadata for consumers selecting a single session. */
export function readTabSessionProfile(profileId: string, strict = false, registry?: ProfileRegistry): BrowserShellProfileTabSessionSnapshot | null {
  return readProfileSnapshot(profileId, strict, registry)
}

/** Reconciliation must preserve saved tabs even when their Space is inactive. */
export function readPersistedBrowserTabIds(profileId: string): number[] {
  return requirePersistedBrowserTabIds(readProfileSnapshot(profileId, true))
}

export function assignTabSessionWindowId(windowId: number, sessionWindowId: string): void {
  if (!sessionWindowId.trim()) return
  windowSessionIds.set(windowId, sessionWindowId)
}

export function clearTabSessionWindowId(windowId: number): void {
  windowSessionIds.delete(windowId)
}

export function getTabSessionWindowId(windowId: number): string | null {
  return windowSessionIds.get(windowId) ?? null
}

export function releaseTabSessionWindowId(windowId: number): string | null {
  const sessionWindowId = windowSessionIds.get(windowId) ?? null
  windowSessionIds.delete(windowId)
  return sessionWindowId
}

export function removeTabSessionWindow(
  profileId: string | null,
  windowSessionId: string,
): BrowserShellProfileWindowSession | null {
  if (!windowSessionId.trim()) return null
  const profileSnapshot = readProfileSnapshot(profileId)
  const removedWindow = profileSnapshot?.windows.find((candidate) => candidate.id === windowSessionId) ?? null
  if (!profileSnapshot || !removedWindow) return null

  const remainingWindows = profileSnapshot.windows.filter((candidate) => candidate.id !== windowSessionId)
  if (remainingWindows.length === 0) {
    clearProfileSnapshot(profileId)
    return removedWindow
  }

  const lastActiveWindowId =
    profileSnapshot.lastActiveWindowId &&
      remainingWindows.some((candidate) => candidate.id === profileSnapshot.lastActiveWindowId)
      ? profileSnapshot.lastActiveWindowId
      : [...remainingWindows].sort((left, right) => right.updatedAt - left.updatedAt)[0]?.id ?? null
  writeProfileSnapshot(profileId, {
    version: 3,
    windows: remainingWindows,
    lastActiveWindowId,
  })
  return removedWindow
}

function createWindowSessionId(windowId: number): string {
  return `window-${Date.now().toString(36)}-${windowId}`
}

function getOrCreateWindowSessionId(window: BrowserWindow, profileId: string | null): string {
  const existing = windowSessionIds.get(window.id)
  if (existing) return existing

  const assigned = new Set(windowSessionIds.values())
  const profileSnapshot = readProfileSnapshot(profileId)
  const unassignedWindows = profileSnapshot?.windows.filter((candidate) => !assigned.has(candidate.id)) ?? []
  const selected =
    (profileSnapshot?.lastActiveWindowId
      ? unassignedWindows.find((candidate) => candidate.id === profileSnapshot.lastActiveWindowId)
      : null) ??
    unassignedWindows.sort((left, right) => right.updatedAt - left.updatedAt)[0] ??
    null
  const sessionWindowId = selected?.id ?? createWindowSessionId(window.id)
  windowSessionIds.set(window.id, sessionWindowId)
  return sessionWindowId
}

function writeSnapshot(
  profileId: string | null,
  snapshot: BrowserShellTabSessionSnapshot,
  window?: BrowserWindow | null,
): boolean {
  const normalized = normalizeSnapshot(snapshot)
  if (!normalized) return false
  const withWindowState =
    window && !window.isDestroyed()
      ? normalizeSnapshot({
        ...normalized,
        window: captureWindowState(profileSpaceHost(window)),
      }) ?? normalized
      : normalized
  const windowSessionId = window && !window.isDestroyed()
    ? getOrCreateWindowSessionId(window, profileId)
    : readProfileSnapshot(profileId)?.lastActiveWindowId ?? 'window-1'
  return writeProfileWindowSnapshot(profileId, windowSessionId, withWindowState, {
    active: window ? activeProfileSpaceWindow(window) === window && profileSpaceHost(window).isFocused() : true,
  })
}

/** Trusted main-process entry; callers own profile/privacy and exclusion policy. */
export function tabSessionWindowWriteContext(profileId: string, window: BrowserWindow) {
  if (window.isDestroyed()) throw Error('Session window is closed')
  const native = profileSessionFor(profileId)
  if (!native?.isPersistent() || !native.storagePath) throw Error('Session requires a persistent content profile')
  return {
    storagePath: native.storagePath,
    sessionId: getOrCreateWindowSessionId(window, profileId),
    windowState: captureWindowState(window),
    active: activeProfileSpaceWindow(window) === window && profileSpaceHost(window).isFocused(),
  }
}

/** Trusted main-process entry; callers own profile/privacy and exclusion policy. */
export function writeTabSessionWindowSnapshot(
  profileId: string,
  window: BrowserWindow,
  snapshot: BrowserShellTabSessionSnapshot,
): boolean {
  if (window.isDestroyed()) return false
  return writeSnapshot(profileId, snapshot, window)
}

export function registerTabSessionHandlers(
  resolveProfileId: ResolveProfileId,
  options: RegisterTabSessionHandlersOptions = {},
): void {
  const shouldPersistProfile = options.shouldPersistProfile ?? (() => true)
  const shouldPersistWindow = options.shouldPersistWindow ?? (() => true)
  ipcMain.handle(TAB_SESSION_LOAD_CHANNEL, (event) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    const profileId = window ? resolveProfileId(window.id) : null
    if (!shouldPersistProfile(profileId)) return null
    if (window && !shouldPersistWindow(window)) return null
    const windowSessionId = window ? getOrCreateWindowSessionId(window, profileId) : null
    return tabSessionPresentation(readTabSessionSnapshot(profileId, windowSessionId))
  })
  ipcMain.handle(TAB_SESSION_SAVE_CHANNEL, (event, snapshot: unknown) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    if (window) {
      const native = options.saveNativeWindow?.(window)
      if (native !== undefined) return native
    }
    const normalized = normalizeSnapshot(snapshot)
    if (!normalized) return false
    const profileId = window ? resolveProfileId(window.id) : null
    if (!shouldPersistProfile(profileId)) return false
    if (window && !shouldPersistWindow(window)) return false
    // Intentionally empty prepared Spaces acknowledge a flush without writing.
    // They must still receive it: background work may be awaiting its debounce.
    if (window && options.shouldSkipWindowSnapshot?.(window, normalized)) return true
    const written = writeSnapshot(profileId, normalized, window)
    if (written && window) options.didPersistWindow?.(window)
    return written
  })
}
