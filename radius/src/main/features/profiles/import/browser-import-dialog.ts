import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import { app, dialog } from 'electron'

import type {
  BrowserImportRunResult,
  BrowserImportSource,
  BrowserImportSurface,
  BrowserShellProfileRecord,
  DiscoveredBrowserImportProfile,
  DiscoverBrowserImportsResult,
} from '@shared/profiles/contracts'
import { isChromiumImportSource } from '@shared/profiles/import-sources'
import {
  type BrowserImportDialogCard,
  type BrowserImportDialogItem,
  type BrowserImportDialogPresentationMode,
  type MacNativeSettingsBridge,
  createMacNativeSettingsBridge,
} from '@main/features/settings/native-settings-bridge'

import { refreshDiaPinnedTabsForSelectedProfiles } from './browser-import-discovery'
import {
  discoverBrowserImportsInBackground,
  discoverBrowserImportsWithGrantedAccess,
} from './browser-import-discovery-background.ts'
import { runBrowserImport } from './browser-import-orchestrator'
import { createPreparedBrowserImport } from './prepared-browser-import'
import { readImportInBackground } from './background-import-task'
import { attachDiaTabFavicons } from './lib/dia-tab-favicons'
import { ImportContext } from '@main/features/settings/import-data/context'
import { BrowserImportSkipped, createBrowserImportSkip, type BrowserImportSkip } from './browser-import-skip'
import { readDiaEncryptedTabTree } from './dia-sqlcipher-tabs'
import { expandDiaImportSpaces } from './dia-import-spaces'
import { addImportAppearance, diaSpaceLook } from '@main/features/settings/import-data/appearance'
import { getSpaceRegistry } from '@main/features/profiles/registry/space-store'
import { defaultSpaceLook } from '@shared/profiles/space-look'
import { chooseBrowserImportRecovery } from './browser-import-recovery'
import { unlockChromiumImportTabs } from './chromium-session-unlock'
import { prepareBrowserImportSource, browserImportFidelityWarnings } from './browser-import-source-read'
import {
  arcSidebarCacheKeyForItemId,
  faviconForUrl,
  loadArcSidebarFaviconCache,
  loadFaviconMaps,
  type SourceFaviconMaps,
} from './lib/source-favicon-maps.ts'
import { captureBrowserImportFlowEvent } from '@main/lib/observability/browser-import-sentry-adapter'
import { duringNativeModal } from '@main/lib/observability/native-modal-interval'
import { browserImportOutcomeFromRun, browserImportTelemetryOutcome, countBrowserImportWarnings, type BrowserImportOutcome } from '@main/features/nux/nux-import-outcome'
import type { BrowserImportWizardOutcome } from '@main/features/nux/nux-import-coordinator'

const BROWSER_CARD_COLORS: Record<BrowserImportSource, number> = {
  aside: 0x777777, comet: 0x218A8A, edge: 0x0078D7, vivaldi: 0xEF3939, chromium: 0x4285F4, helium: 0xC68A21, zen: 0xC68A21,
  arc: 0x5646E8,
  dia: 0x1F8A70,
  chrome: 0x4285F4,
  brave: 0xFB542B,
  safari: 0x0A84FF,
  firefox: 0xFF7139,
}

const BROWSER_LOGO_ASSETS: Partial<
  Record<BrowserImportSource, { path: string; iconSize: number }>
> = {
  safari: { path: 'settings/browser-import/safari-logo.png', iconSize: 44 },
  arc: { path: 'settings/browser-import/arc-logo.png', iconSize: 44 },
  dia: { path: 'settings/browser-import/dia-logo.png', iconSize: 44 },
  chrome: { path: 'settings/browser-import/chrome-logo.png', iconSize: 44 },
  brave: { path: 'settings/browser-import/brave-logo.png', iconSize: 44 },
  firefox: { path: 'settings/browser-import/firefox-logo.png', iconSize: 44 },
}

const IMPORT_PROGRESS_PAINT_DELAY_MS = 50

export type BrowserImportWizardOptions = {
  presentationMode?: BrowserImportDialogPresentationMode
  discovered?: DiscoverBrowserImportsResult
  /** Dev menu override: show the access step once per wizard, even with a saved grant. */
  forceChromeAccess?: boolean
  /** NUX ownership only; never cancels an already-running executor mid-commit. */
  isCurrent?: () => boolean
  /** Cancel optional interaction, then drain staging/executors at safe boundaries. */
  skipSignal?: AbortSignal
  /** Prepared during transfer; published only after the user keeps these Spaces. */
  onPreparedWorkspace?: (workspace: ReturnType<typeof import('@main/features/nux/nux-appearance-preview').nuxAppearancePreview>) => void
}

type ImportItemDef = {
  surface?: BrowserImportSurface
  id: string
  label: string
  symbolName: string
  requiresPasswordImport?: boolean
}

const IMPORT_ITEM_DEFS: ImportItemDef[] = [
  { surface: 'bookmarks', id: 'bookmarks', label: 'Bookmarks', symbolName: 'bookmark' },
  { surface: 'extensions', id: 'extensions', label: 'Extensions', symbolName: 'puzzlepiece.extension' },
  { surface: 'tabs', id: 'tabs', label: 'Tabs', symbolName: 'rectangle.stack' },
  { surface: 'tabGroups', id: 'tabGroups', label: 'Groups', symbolName: 'square.grid.2x2' },
  { surface: 'downloadHistory', id: 'downloads', label: 'Downloads', symbolName: 'arrow.down.to.line' },
  {
    surface: 'cookies',
    id: 'cookies',
    label: 'Cookies',
    symbolName: 'circle.grid.2x2',
    requiresPasswordImport: true,
  },
  {
    surface: 'passwords',
    id: 'passwords',
    label: 'Passwords',
    symbolName: 'key',
    requiresPasswordImport: true,
  },
  {
    surface: 'creditCards',
    id: 'creditCards',
    label: 'Credit Cards',
    symbolName: 'creditcard',
    requiresPasswordImport: true,
  },
]

const ARC_IMPORT_ITEM_DEFS: ImportItemDef[] = [
  { surface: 'bookmarks', id: 'arc-favorites', label: 'Favorites', symbolName: 'star' },
  { surface: 'extensions', id: 'arc-extensions', label: 'Extensions', symbolName: 'puzzlepiece.extension' },
  { surface: 'tabs', id: 'arc-pinned-tabs', label: 'Pinned Tabs', symbolName: 'pin' },
  { surface: 'downloadHistory', id: 'downloads', label: 'Downloads', symbolName: 'arrow.down.to.line' },
  {
    surface: 'creditCards',
    id: 'arc-creditCards',
    label: 'Credit Cards',
    symbolName: 'creditcard',
    requiresPasswordImport: true,
  },
  { id: 'arc-spaces', label: 'Spaces', symbolName: 'rectangle.stack' },
]

const SAFARI_IMPORT_ITEM_DEFS: ImportItemDef[] = [
  { id: 'safari-passwords', label: 'Passwords', symbolName: 'key' },
  { id: 'safari-bookmarks', label: 'Bookmarks', symbolName: 'bookmark' },
]

function titleForPreviewUrl(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '')
    const firstSegment = host.split('.')[0] || host
    if (!firstSegment) return 'Site'
    const labels: Record<string, string> = {
      calendar: 'Calendar',
      mail: 'Gmail',
      twitter: 'X',
      youtube: 'YouTube',
    }
    return labels[firstSegment] ?? `${firstSegment.charAt(0).toUpperCase()}${firstSegment.slice(1)}`
  } catch {
    return 'Site'
  }
}

function domainForPreviewUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

function arcPreviewItemsForProfile(
  profile: DiscoveredBrowserImportProfile,
  faviconCache: Map<string, SourceFaviconMaps>,
  arcSidebarFaviconCache: Map<string, Map<string, string>>,
) {
  const tabs = profile.pendingImportedTabsSnapshot?.tabs ?? []
  const maps = faviconCache.get(profile.profilePath) ?? loadFaviconMaps(profile.profilePath)
  faviconCache.set(profile.profilePath, maps)
  const arcIconCacheKey = profile.userDataPath ?? profile.profilePath
  const arcIconCache = arcSidebarFaviconCache.get(arcIconCacheKey)
    ?? loadArcSidebarFaviconCache(profile.userDataPath)
  arcSidebarFaviconCache.set(arcIconCacheKey, arcIconCache)

  const seen = new Set<string>()
  return tabs
    .filter((tab) => {
      if (!tab.url || seen.has(tab.url)) return false
      seen.add(tab.url)
      return true
    })
    .slice(0, 16)
    .map((tab) => {
      const faviconDataUrl = tab.sourceId
        ? arcIconCache.get(arcSidebarCacheKeyForItemId(tab.sourceId)) ?? faviconForUrl(maps, tab.url)
        : faviconForUrl(maps, tab.url)
      return {
        url: tab.url,
        title: tab.title ?? titleForPreviewUrl(tab.url),
        domain: domainForPreviewUrl(tab.url),
        pinned: tab.pinned === true,
        ...(faviconDataUrl ? { faviconDataUrl } : {}),
      }
    })
}

// Project the prepared snapshot. After source consent, callers may supply the
// source's local favicon cache; preview construction never makes network requests.
function workspacePreviewItemsForProfile(profile: DiscoveredBrowserImportProfile, maps?: SourceFaviconMaps) {
  return (profile.pendingImportedTabsSnapshot?.tabs ?? []).filter(tab => Boolean(tab.url)).slice(0, 64).map(tab => {
    const candidate = tab.favicons?.find(icon => icon.startsWith('data:image/') && icon.length <= 128 * 1024)
      ?? (maps ? faviconForUrl(maps, tab.url) : undefined)
    const faviconDataUrl = candidate && candidate.length <= 128 * 1024 ? candidate : undefined
    return {
      url: tab.url,
      title: tab.title ?? titleForPreviewUrl(tab.url),
      domain: domainForPreviewUrl(tab.url),
      pinned: tab.pinned === true,
      ...(faviconDataUrl ? { faviconDataUrl } : {}),
    }
  })
}

function browserDisplayName(browser: BrowserImportSource, fallback: string): string {
  return browser === 'chrome' ? 'Chrome' : fallback
}

function targetImportProfileName(profile: DiscoveredBrowserImportProfile): string {
  const name = profile.workspaceName ?? profile.profileName
  const trimmed = name.trim()
  return trimmed || 'Imported Profile'
}

function readChromiumLastUsedProfileDirectoryName(userDataPath?: string): string | null {
  if (!userDataPath) return null
  try {
    const parsed = JSON.parse(readFileSync(join(userDataPath, 'Local State'), 'utf8')) as {
      profile?: { last_used?: string }
    } | null
    const lastUsed = parsed?.profile?.last_used?.trim()
    return lastUsed || null
  } catch {
    return null
  }
}

function preferredChromeImportProfile(
  profiles: readonly DiscoveredBrowserImportProfile[],
): DiscoveredBrowserImportProfile | null {
  return profiles.find((profile) => {
    if (profile.browser !== 'chrome') return false
    const lastUsed = readChromiumLastUsedProfileDirectoryName(profile.userDataPath)
    return Boolean(lastUsed && basename(profile.profilePath) === lastUsed)
  }) ?? null
}

function sourcePathForImportInput(
  profile: DiscoveredBrowserImportProfile,
  safariArchivePath?: string,
): string {
  return profile.browser === 'safari'
    ? safariArchivePath || profile.profilePath
    : profile.profilePath
}

function importedProfileForSource(
  result: BrowserImportRunResult,
  sourceProfile: DiscoveredBrowserImportProfile | null,
  safariArchivePath?: string,
): BrowserShellProfileRecord | null {
  if (!sourceProfile) return null
  const sourceProfilePath = sourcePathForImportInput(sourceProfile, safariArchivePath)
  return result.profiles.find((entry) =>
    entry.sourceBrowser === sourceProfile.browser &&
    entry.sourceProfilePath === sourceProfilePath
  )?.profile ?? null
}

async function showBrowserImportFailureIfNeeded(result: BrowserImportRunResult): Promise<void> {
  const failedCount = result.profiles.filter((entry) => entry.profile === null).length
  if (failedCount === 0 && result.warnings.length === 0) return

  const succeededCount = result.profiles.length - failedCount
  const allFailed = succeededCount === 0
  await duringNativeModal(() => dialog.showMessageBox({
    type: allFailed ? 'error' : 'warning',
    message: allFailed ? 'Browser import failed' : failedCount > 0
      ? 'Some browser profiles could not be imported'
      : 'Import finished with items needing attention',
    detail: [allFailed
      ? 'Radius could not import the selected browser data. Verify the selected browser profile or Safari export and try again.'
      : failedCount > 0
        ? `${failedCount} of ${result.profiles.length} selected profiles or spaces could not be imported.`
        : 'Some source data could not be preserved. Your source browser data was not changed.',
      ...[...new Set(result.warnings)].slice(0, 6),
      ...(result.operationId ? [`Import reference: ${result.operationId}`] : []),
    ].join('\n\n'),
  }))
}

function prioritizeImportedProfiles(
  profiles: readonly BrowserShellProfileRecord[],
  preferredProfile: BrowserShellProfileRecord | null,
): BrowserShellProfileRecord[] {
  const unique = [...new Map(profiles.map(profile => [profile.id, profile])).values()]
  if (!preferredProfile) return unique
  return [
    preferredProfile,
    ...unique.filter((profile) => profile.id !== preferredProfile.id),
  ]
}

function profileDialogLabel(profile: DiscoveredBrowserImportProfile): { name: string; detail?: string } {
  if (profile.workspaceName) {
    return {
      name: profile.workspaceName,
      detail: profile.profileDetail ?? profile.profileName,
    }
  }
  return {
    name: profile.profileName,
    ...(profile.profileDetail ? { detail: profile.profileDetail } : {}),
  }
}

function resolveBrowserShellAssetPath(relativePath: string): string {
  const packagedResourcesPath = (process as typeof process & { resourcesPath?: string }).resourcesPath
  const assetsRoot = app.isPackaged
    ? join(packagedResourcesPath ?? app.getAppPath(), 'assets')
    : join(app.getAppPath(), 'assets')

  return join(assetsRoot, relativePath)
}

function importItemsForProfiles(
  browser: BrowserImportSource,
  profiles: readonly DiscoveredBrowserImportProfile[],
): BrowserImportDialogItem[] {
  const surfaces = new Set<BrowserImportSurface>()
  for (const profile of profiles) {
    for (const surface of profile.supportedSurfaces) {
      surfaces.add(surface)
    }
  }
  const hasArcSpaces = browser === 'arc' && profiles.some((profile) => profile.isWorkspaceProfile)
  if (browser === 'safari') {
    return [...SAFARI_IMPORT_ITEM_DEFS.map(({ id, label, symbolName, requiresPasswordImport }) => ({
      id,
      label,
      symbolName,
      ...(requiresPasswordImport ? { requiresPasswordImport } : {}),
    })), ...IMPORT_ITEM_DEFS.filter(item => item.surface === 'tabs' && surfaces.has('tabs'))
      .map(({ id, label, symbolName }) => ({ id, label, symbolName }))]
  }
  const defs = browser === 'arc' ? ARC_IMPORT_ITEM_DEFS : IMPORT_ITEM_DEFS

  return defs
    .filter((item) => {
      if (browser === 'firefox' && item.surface === 'passwords') return false
      return item.surface ? surfaces.has(item.surface) : hasArcSpaces
    })
    .map(({ id, label, symbolName, requiresPasswordImport }) => ({
      id,
      label,
      symbolName,
      ...(requiresPasswordImport ? { requiresPasswordImport } : {}),
    }))
}

function progressItemsForProfiles(options: {
  browser: BrowserImportSource
  profiles: readonly DiscoveredBrowserImportProfile[]
  importCookies: boolean
  importPasswords: boolean
  importCreditCards: boolean
}): BrowserImportDialogItem[] {
  return importItemsForProfiles(options.browser, options.profiles).filter((item) => {
    if (item.id === 'cookies') return options.importCookies
    if (item.id === 'passwords') return options.importPasswords
    if (item.id === 'creditCards' || item.id === 'arc-creditCards') return options.importCreditCards
    if (item.id === 'safari-passwords') return options.importPasswords
    return true
  })
}

function waitForImportProgressPaint(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, IMPORT_PROGRESS_PAINT_DELAY_MS)
  })
}

function buildBrowserCards(
  profiles: readonly DiscoveredBrowserImportProfile[],
  chromeAccessRequired: boolean,
  metadataOnlyPreview = false,
  preparedIcons?: Map<string, { maps: SourceFaviconMaps; arc: Map<string, string> }>,
): BrowserImportDialogCard[] {
  const byBrowser = new Map<BrowserImportSource, DiscoveredBrowserImportProfile[]>()
  const faviconCache = new Map<string, SourceFaviconMaps>()
  const arcSidebarFaviconCache = new Map<string, Map<string, string>>()
  for (const profile of profiles) {
    const prepared = preparedIcons?.get(profile.profilePath)
    if (!prepared) continue
    faviconCache.set(profile.profilePath, prepared.maps)
    arcSidebarFaviconCache.set(profile.userDataPath ?? profile.profilePath, prepared.arc)
  }
  for (const profile of profiles) {
    byBrowser.set(profile.browser, [...(byBrowser.get(profile.browser) ?? []), profile])
  }

  const cards: BrowserImportDialogCard[] = []
  for (const [browser, browserProfiles] of byBrowser) {
    const firstProfile = browserProfiles[0]
    if (!firstProfile) continue
    const logoAsset = BROWSER_LOGO_ASSETS[browser]
    const profileNames: string[] = []
    const dialogProfiles = browserProfiles.map((profile) => {
      const label = profile.workspaceName
        ? `${profile.profileName} / ${profile.workspaceName}`
        : profile.profileName
      if (!profileNames.includes(label)) {
        profileNames.push(label)
      }
      const profileLabel = profileDialogLabel(profile)
      let maps: SourceFaviconMaps | undefined
      if (!metadataOnlyPreview && browser !== 'arc') {
        maps = faviconCache.get(profile.profilePath) ?? loadFaviconMaps(profile.profilePath)
        faviconCache.set(profile.profilePath, maps)
      }
      return {
        id: profile.id,
        name: profileLabel.name,
        ...(profileLabel.detail ? { detail: profileLabel.detail } : {}),
        previewItems: !metadataOnlyPreview && browser === 'arc'
          ? arcPreviewItemsForProfile(profile, faviconCache, arcSidebarFaviconCache)
          : workspacePreviewItemsForProfile(profile, maps),
        folderNames: profile.pendingImportedTabsSnapshot?.groups.map((group) => group.name).slice(0, 64) ?? [],
      }
    })
    cards.push({
      browser,
      browserName: browserDisplayName(browser, firstProfile.browserName),
      profileCount: browserProfiles.length,
      profileNames,
      profiles: dialogProfiles,
      importItems: importItemsForProfiles(browser, browserProfiles),
      colorHex: BROWSER_CARD_COLORS[browser],
      ...(logoAsset
        ? {
            iconImagePath: resolveBrowserShellAssetPath(logoAsset.path),
            iconSize: logoAsset.iconSize,
          }
        : {}),
    })
  }
  // Discovery cannot enumerate protected profiles, but Chrome must remain selectable
  // so the user can reach the conditional access step.
  if (chromeAccessRequired && !byBrowser.has('chrome')) {
    const logoAsset = BROWSER_LOGO_ASSETS.chrome
    cards.unshift({
      browser: 'chrome',
      browserName: 'Google Chrome',
      profileCount: 0,
      profileNames: [],
      profiles: [],
      importItems: [],
      colorHex: BROWSER_CARD_COLORS.chrome,
      ...(logoAsset ? { iconImagePath: resolveBrowserShellAssetPath(logoAsset.path), iconSize: logoAsset.iconSize } : {}),
    })
  }
  return cards
}

export async function runChromeBrowserImportWizard(
  options: BrowserImportWizardOptions = {},
): Promise<BrowserShellProfileRecord[]> {
  return runBrowserImportWizard(options)
}

export async function runBrowserImportWizard(
  options: BrowserImportWizardOptions = {},
): Promise<BrowserShellProfileRecord[]> {
  // Settings/in-app callers retain the existing profile-array contract.
  return (await runBrowserImportWizardWithOutcome(options)).profiles
}

export async function runBrowserImportWizardWithOutcome(
  options: BrowserImportWizardOptions = {},
): Promise<BrowserImportWizardOutcome> {
  const startedAt = Date.now()
  const presentationMode = options.presentationMode ?? 'standalone'
  captureBrowserImportFlowEvent('wizard', 'started', { presentationMode })
  const skip = createBrowserImportSkip(options.skipSignal, ownerId => createMacNativeSettingsBridge().cancelBrowserImportDialog(ownerId))
  const context = new ImportContext(undefined, () => skip.checkpoint())
  let outcome: BrowserImportOutcome = { status: 'failed', reason: 'unexpected-error' }
  let profiles: BrowserShellProfileRecord[] = []
  try {
    skip.checkpoint()
    profiles = await runBrowserImportWizardFlow(options, context, (reported) => { outcome = reported }, skip)
  } catch (error) {
    if (error instanceof BrowserImportSkipped) {
      outcome = { status: 'cancelled' }
    } else {
      if (options.isCurrent?.() !== false) {
        captureBrowserImportFlowEvent('wizard', 'failed', { presentationMode, elapsedMs: Date.now() - startedAt }, error)
      }
      throw error
    }
  } finally {
    try { await context.dispose() } finally { await skip.finish() }
  }
  // A request during final cleanup is still cancellation, never stale success.
  const published = skip.published()
  return skip.requested()
    ? { profiles: published, outcome: { status: 'cancelled',
      ...(published.length ? { importedProfileIds: published.map(profile => profile.id) } : {}) } }
    : { profiles, outcome }
}

async function runBrowserImportWizardFlow(
  options: BrowserImportWizardOptions,
  context: ImportContext,
  reportOutcome: (outcome: BrowserImportOutcome) => void,
  skip: BrowserImportSkip,
): Promise<BrowserShellProfileRecord[]> {
  const isCurrent = options.isCurrent ?? (() => true)
  const ensureCurrent = () => {
    if (!isCurrent()) throw new Error('This browser import is no longer active.')
    skip.checkpoint()
  }
  ensureCurrent()
  let discovered = options.discovered ?? await discoverBrowserImportsInBackground()
  ensureCurrent()
  const bridge = createMacNativeSettingsBridge()
  if (!bridge.isAvailable()) {
    throw new Error('The macOS native browser import dialog is unavailable.')
  }
  const askImportQuestion = async (question: { message: string; detail: string; buttons: string[]; defaultId: number; cancelId: number }) => {
    ensureCurrent()
    // Parentless macOS message boxes cannot be aborted. Signal-enabled NUX
    // keeps these import questions in the same owner-scoped native modal stack.
    // Either branch waits on the user inside a nested AppKit modal loop.
    const ownerId = skip.ownerId
    return duringNativeModal(() => ownerId
      ? bridge.showBrowserImportPrompt({ ...question, importOwnerId: ownerId })
      : dialog.showMessageBox({ type: 'question', ...question }))
  }

  const presentationMode = options.presentationMode ?? 'standalone'
  let forceChromeAccess = !app.isPackaged && options.forceChromeAccess === true
  const chromeAccessWarning = () => forceChromeAccess || discovered.warnings.some((entry) =>
    entry.startsWith('macos_chrome_data_access_required:'),
  )
  let chromeAccessActive = false
  if (!forceChromeAccess && chromeAccessWarning()) {
    chromeAccessActive = bridge.restoreChromeImportAccess()
    captureBrowserImportFlowEvent('chrome-access', chromeAccessActive ? 'restored' : 'restore-unavailable', { presentationMode })
    if (chromeAccessActive) discovered = await discoverBrowserImportsWithGrantedAccess()
    ensureCurrent()
  }
  let accessAttempt = 0
  let resumeChromeImport = false
  let result: ReturnType<MacNativeSettingsBridge['showBrowserImportDialog']>
  for (;;) {
    ensureCurrent()
    if (presentationMode !== 'nux' && discovered.profiles.length === 0 && discovered.warnings.length === 0 && !chromeAccessWarning()) {
      captureBrowserImportFlowEvent('wizard', 'empty', { presentationMode })
      await duringNativeModal(() => dialog.showMessageBox({
        type: 'info',
        message: 'No browser profiles found',
        detail: 'Radius did not find any local Chrome, Safari, Arc, Dia, Firefox, or Brave profiles available to import on this Mac.',
      }))
      ensureCurrent()
      reportOutcome({ status: 'skipped', reason: 'no-profiles' })
      return []
    }

    const browserCards = buildBrowserCards(discovered.profiles, chromeAccessWarning(), presentationMode === 'nux')
    const forcedAccess = forceChromeAccess
    // Synchronous: returns when the user leaves the native picker. The dwell
    // time is not a main-thread block.
    result = duringNativeModal(() => bridge.showBrowserImportDialog({
      importOwnerId: skip.ownerId,
      profileCount: discovered.profiles.length,
      browserCount: browserCards.length,
      browserCards,
      warnings: discovered.warnings.filter((entry) =>
        !entry.startsWith('macos_chrome_data_access_required:'),
      ),
      chromeAccessRequired: chromeAccessWarning(),
      resumeChromeImport,
      passwordPromptCount: discovered.profiles.length,
      passwordPromptImagePath: resolveBrowserShellAssetPath(
        'settings/browser-import/password-import-allow.png',
      ),
      safariExportImagePath: resolveBrowserShellAssetPath(
        'settings/browser-import/safari-export-menu.png',
      ),
      targetAppName: 'Radius',
      presentationMode,
    }, (outcome, elapsedMs) => {
      if (outcome === 'requested') accessAttempt++
      captureBrowserImportFlowEvent('chrome-access', outcome, {
        presentationMode, elapsedMs, attempt: accessAttempt, forcedAccess,
      })
    }))
    ensureCurrent()
    if (result.chromeAccessGranted) {
      // The override applies to the next wizard again, not to this grant's retry loop.
      forceChromeAccess = false
      if (!result.confirmed) {
        captureBrowserImportFlowEvent('wizard', 'cancelled', { presentationMode })
        reportOutcome({ status: 'cancelled' })
        return []
      }
      // A thread shares the native sheet's process-wide security scope while
      // keeping the filesystem sweep off the AppKit/main event loop. Consent
      // has already finished; show the normal loading screen before the scan.
      chromeAccessActive = true
      if (presentationMode !== 'nux' && !bridge.showBrowserImportProgress({ includeSecrets: result.importPasswords })) {
        bridge.closeBrowserImportDialog()
        throw new Error('The browser import progress view is unavailable.')
      }
      await waitForImportProgressPaint()
      ensureCurrent()
      try {
        discovered = await discoverBrowserImportsWithGrantedAccess()
        ensureCurrent()
      } catch (error) {
        if (isCurrent()) bridge.closeBrowserImportDialog()
        throw error
      }
      resumeChromeImport = true
      if (chromeAccessWarning()) {
        captureBrowserImportFlowEvent('chrome-access', 'still-unreadable', { presentationMode, attempt: accessAttempt })
        continue
      }
      const chromeProfiles = discovered.profiles.filter((profile) => profile.browser === 'chrome')
      if (chromeProfiles.length === 0) {
        captureBrowserImportFlowEvent('chrome-access', 'empty', { presentationMode, attempt: accessAttempt })
        discovered = {
          ...discovered,
          warnings: [...discovered.warnings, 'Chrome is accessible, but no profiles were found. Open Chrome to create a profile, then try again.'],
        }
        continue
      }
      // Folder access authorizes metadata discovery only. NUX must reopen the
      // universal spaces selector and obtain explicit Import before any secrets.
      if (presentationMode === 'nux') continue
      // Profiles could not be selected before permission. Match the previous
      // post-grant default of selecting all discovered Chrome profiles.
      result = { ...result, selectedProfileIds: chromeProfiles.map((profile) => profile.id) }
      break
    }
    resumeChromeImport = false
    if (!result.rediscover) break
    captureBrowserImportFlowEvent('wizard', 'retry', { presentationMode })
    discovered = await (chromeAccessActive
      ? discoverBrowserImportsWithGrantedAccess()
      : discoverBrowserImportsInBackground())
    ensureCurrent()
  }

  if (!result.confirmed) {
    captureBrowserImportFlowEvent('wizard', 'cancelled', { presentationMode })
    reportOutcome({ status: 'cancelled' })
    return []
  }

  const selectedBrowsers = new Set(result.selectedBrowsers ?? [])
  const selectedProfileIds = new Set(result.selectedProfileIds ?? [])
  const hasProfileSelection = Array.isArray(result.selectedProfileIds)
  let selectedProfiles = discovered.profiles.filter((profile) =>
    selectedBrowsers.has(profile.browser) &&
    (!hasProfileSelection || selectedProfileIds.has(profile.id)),
  )
  if (selectedProfiles.length === 0) {
    captureBrowserImportFlowEvent('wizard', 'skipped', { presentationMode })
    bridge.closeBrowserImportDialog()
    reportOutcome({ status: 'skipped', reason: 'no-selection' })
    return []
  }
  // Chrome folder permission and Keychain authorization are different operations.
  // Resolve the latter while its explanation is visible, before showing transfer.
  const deniedSecretSources = new Set<BrowserImportSource>()
  const chromeNeedsKey = presentationMode === 'nux' && selectedProfiles.some(profile =>
    profile.browser === 'chrome' && (profile.supportedSurfaces.some(surface =>
      surface === 'cookies' || surface === 'passwords' || surface === 'creditCards') ||
      profile.warnings.some(warning => warning.includes('chromium-session-locked'))))
  if (chromeNeedsKey) {
    if (!bridge.showBrowserImportProgress({ stage: 'keychain', includeSecrets: true })) {
      bridge.closeBrowserImportDialog()
      throw new Error('The browser access explanation is unavailable.')
    }
    await waitForImportProgressPaint()
    ensureCurrent()
    try {
      // The same run-scoped key is reused by all profiles, cookies, passwords
      // and encrypted tabs. No synchronous security subprocess on the UI thread.
      await context.key('chrome')
    } catch {
      ensureCurrent()
      const choice = await askImportQuestion({
        message: 'Continue without Chrome’s encrypted data?',
        detail: 'Chrome’s Keychain access was not granted. Saved passwords, sign-ins, payment cards and encrypted tabs will be skipped. Other available browser data can still be imported.',
        buttons: ['Continue without encrypted data', 'Cancel import'], defaultId: 1, cancelId: 1 })
      ensureCurrent()
      if (choice.response !== 0) {
        bridge.closeBrowserImportDialog()
        reportOutcome({ status: 'cancelled' })
        return []
      }
      deniedSecretSources.add('chrome')
      selectedProfiles = selectedProfiles.map(profile => profile.browser === 'chrome' ? {
        ...profile, warnings: [...profile.warnings, 'Encrypted Chrome data was skipped because Keychain access was not granted.'],
      } : profile)
    }
    ensureCurrent()
    if (!deniedSecretSources.has('chrome')) {
      for (const profile of selectedProfiles.filter(profile => profile.browser === 'chrome' &&
        profile.warnings.some(warning => warning.includes('chromium-session-locked')))) {
        try {
          const unlocked = await readImportInBackground({ kind: 'chromium-session', profile }, context)
          ensureCurrent()
          selectedProfiles = selectedProfiles.map(candidate => candidate.id === profile.id ? unlocked : candidate)
        } catch {
          ensureCurrent()
          profile.warnings.push('Encrypted saved tabs could not be read. Other selected data can still be imported.')
        }
      }
    }
  }
  // The transfer starts after Chrome authorization, never behind its password prompt.
  if (presentationMode === 'nux') {
    const importItems = progressItemsForProfiles({ browser: selectedProfiles[0].browser,
      profiles: selectedProfiles, importCookies: !deniedSecretSources.has(selectedProfiles[0].browser),
      importPasswords: !deniedSecretSources.has(selectedProfiles[0].browser),
      importCreditCards: !deniedSecretSources.has(selectedProfiles[0].browser) })
    if (!bridge.showBrowserImportProgress({ includeSecrets: importItems.some(item => item.requiresPasswordImport === true),
      importItemIds: importItems.map(item => item.id), importItems })) {
      bridge.closeBrowserImportDialog()
      throw new Error('The browser import progress view is unavailable.')
    }
    await waitForImportProgressPaint()
    ensureCurrent()
  }
  const diaTrees = new Map<string, NonNullable<Awaited<ReturnType<typeof readDiaEncryptedTabTree>>>>()
  const diaTabsRefresh = await refreshDiaPinnedTabsForSelectedProfiles(selectedProfiles, {
    prepareSafeStoragePassword: async () => '',
    readEncryptedPinnedTabsSnapshot: async (root, profile) => {
      ensureCurrent()
      const key = await context.key('dia')
      ensureCurrent()
      const tree = await readDiaEncryptedTabTree(root, profile, key)
      if (tree) diaTrees.set(join(root, profile), tree)
      return tree?.snapshot ?? null
    },
  })
  ensureCurrent()
  // Preserve Dia's individual spaces and their themes after the consented read;
  // do not collapse its entire tab tree into one default-colored workspace.
  selectedProfiles = expandDiaImportSpaces(diaTabsRefresh.profiles, diaTrees)
  selectedProfiles = await attachDiaTabFavicons(selectedProfiles, task => readImportInBackground(task))
  ensureCurrent()
  const sourceAppearances = await Promise.all(selectedProfiles.map(async profile => {
    const candidate = await addImportAppearance({ id: profile.id, source: profile.browser,
      profilePath: profile.profilePath, name: profile.workspaceName ?? profile.profileName, data: profile })
    const diaSpace = diaTrees.get(profile.profilePath)?.spaces.find(space => space.id === profile.workspaceId)
    return { ...candidate, look: diaSpace ? diaSpaceLook(diaSpace.theme) : candidate.look }
  }))
  ensureCurrent()
  const locked = selectedProfiles.filter(profile => (profile.browser === 'chrome' || profile.browser === 'brave')
    && !(presentationMode === 'nux' && profile.browser === 'chrome')
    && profile.warnings.some(warning => warning.includes('chromium-session-locked')))
  if (locked.length) {
    ensureCurrent()
    const unlock = await askImportQuestion({ message: 'Unlock encrypted saved tabs?',
      detail: 'Reading these saved tabs requires the source browser’s Safe Storage key. macOS may ask for permission. Skipping leaves the encrypted tabs unimported.',
      buttons: ['Skip encrypted tabs', 'Unlock saved tabs'], defaultId: 0, cancelId: 0 })
    if (unlock.response === 1) {
      for (const profile of locked) {
        ensureCurrent()
        try {
          const unlocked = await unlockChromiumImportTabs(profile)
          ensureCurrent()
          selectedProfiles = selectedProfiles.map(candidate => candidate.id === profile.id ? unlocked : candidate)
        } catch {
          ensureCurrent()
          profile.warnings.push('Encrypted saved tabs could not be unlocked. Other selected data can still be imported.')
        }
      }
    }
  }
  if (diaTabsRefresh.warnings.length > 0) {
    // Unsupported panes and partial tab reads offer no user action. Keep the
    // diagnostic/outcome, but do not interrupt import with parser terminology.
    console.warn('[browser-import] Dia tab import reported non-blocking warnings', {
      warningCount: diaTabsRefresh.warnings.length,
    })
  }
  const preferredSelectedProfile = preferredChromeImportProfile(selectedProfiles) ?? selectedProfiles[0] ?? null

  // NUX source Import authorizes the read; review limits destination writes.
  // Standalone keeps its existing opt-in flag.
  const requestedSecretImport = presentationMode === 'nux' || result.importPasswords === true

  const profileSupportsSurface = (
    profile: DiscoveredBrowserImportProfile,
    surface: BrowserImportSurface,
  ) => profile.supportedSurfaces.includes(surface)

  const canImportCookies = (profile: DiscoveredBrowserImportProfile) => {
    if (!requestedSecretImport || profile.browser === 'safari' || deniedSecretSources.has(profile.browser)) return false
    if (isChromiumImportSource(profile.browser)) return profileSupportsSurface(profile, 'cookies')
    return profile.browser === 'firefox' && profileSupportsSurface(profile, 'cookies')
  }
  const canImportPasswords = (profile: DiscoveredBrowserImportProfile) =>
    profile.browser === 'safari'
      ? Boolean(result.safariArchivePath)
      : requestedSecretImport &&
        !deniedSecretSources.has(profile.browser) &&
        isChromiumImportSource(profile.browser) &&
        profileSupportsSurface(profile, 'passwords')
  const canImportCreditCards = (profile: DiscoveredBrowserImportProfile) =>
    requestedSecretImport &&
    !deniedSecretSources.has(profile.browser) &&
    isChromiumImportSource(profile.browser) &&
    profileSupportsSurface(profile, 'creditCards')

  const selectedBrowser = selectedProfiles[0]?.browser
  if (selectedBrowser && presentationMode !== 'nux') {
    const progressItems = progressItemsForProfiles({
      browser: selectedBrowser,
      profiles: selectedProfiles,
      importCookies: selectedProfiles.some((profile) => canImportCookies(profile)),
      importPasswords: selectedProfiles.some((profile) => canImportPasswords(profile)),
      importCreditCards: selectedProfiles.some((profile) => canImportCreditCards(profile)),
    })
    const progressShown = bridge.showBrowserImportProgress({
      includeSecrets: progressItems.some((item) => item.requiresPasswordImport === true),
      importItemIds: progressItems.map((item) => item.id),
      importItems: progressItems,
    })
    if (!progressShown) {
      bridge.closeBrowserImportDialog()
      throw new Error('The browser import progress view is unavailable.')
    }
    await waitForImportProgressPaint()
    ensureCurrent()
  }

  const importOptionsForProfile = (profile: DiscoveredBrowserImportProfile) => {
    if (profile.browser === 'safari') {
      return {
        tabs: profileSupportsSurface(profile, 'tabs'),
        tabGroups: profileSupportsSurface(profile, 'tabGroups'),
        bookmarks: true,
        history: true,
        passwords: Boolean(result.safariArchivePath),
        cookies: false,
        creditCards: false,
        autofill: false,
        preferences: false,
        siteStorage: false,
        favicons: false,
        downloadHistory: false,
      }
    }

    return {
      cookies: canImportCookies(profile),
      passwords: canImportPasswords(profile),
      creditCards: canImportCreditCards(profile),
      siteStorage: false,
      downloadHistory: isChromiumImportSource(profile.browser) &&
        profileSupportsSurface(profile, 'downloadHistory'),
      extensions: isChromiumImportSource(profile.browser) &&
        profileSupportsSurface(profile, 'extensions'),
    }
  }

  const importInputProfiles = selectedProfiles.map((profile) => ({
    sourceBrowser: profile.browser,
    sourceProfilePath: sourcePathForImportInput(profile, result.safariArchivePath),
    ...(profile.browser === 'safari' && result.safariArchivePath ? { sourceFormat: 'safari-export' as const } : {}),
    sourceUserDataPath: profile.userDataPath,
    sourceProfileName: profile.sourceProfileName ?? profile.profileName,
    sourceWarnings: profile.warnings,
    ...(profile.expectedWarnings?.length ? { sourceExpectedWarnings: profile.expectedWarnings } : {}),
    sourcePresentation: profile.sourcePresentation,
    sourceWorkspaceId: profile.workspaceId,
    sourceWorkspaceName: profile.workspaceName,
    // An export archive is a separate source: never combine its contents with
    // a previously discovered live Safari profile's saved tabs.
    pendingImportedTabsSnapshot: profile.browser === 'safari' && result.safariArchivePath
      ? undefined : profile.pendingImportedTabsSnapshot,
    name: targetImportProfileName(profile),
    importOptions: importOptionsForProfile(profile),
  }))

  let importResult: Awaited<ReturnType<typeof runBrowserImport>>
  const prepared = presentationMode === 'nux' ? createPreparedBrowserImport() : undefined
  try {
    const preparedInputs = importInputProfiles.map(prepareBrowserImportSource)
    const fidelityWarnings = [...new Set(preparedInputs.flatMap(browserImportFidelityWarnings))]
    if (fidelityWarnings.length && presentationMode !== 'nux') {
      const choice = await duringNativeModal(() => dialog.showMessageBox({ type: 'warning', message: 'Some source data cannot be preserved exactly',
        detail: `${fidelityWarnings.slice(0, 8).join('\n\n')}${fidelityWarnings.length > 8 ? `\n\n${fidelityWarnings.length - 8} additional diagnostics will be included in the import result.` : ''}`,
        buttons: ['Cancel import', 'Continue with reported limitations'], defaultId: 0, cancelId: 0 }))
      if (choice.response !== 1) { reportOutcome({ status: 'cancelled' }); return [] }
    }
    const recovery = prepared ? {} : await chooseBrowserImportRecovery({ profiles: preparedInputs })
    if (!recovery) { reportOutcome({ status: 'cancelled' }); return [] }
    ensureCurrent()
    importResult = await runBrowserImport({ profiles: preparedInputs, ...recovery }, context, prepared)
    if (!prepared) skip.markPublished(importResult.profiles.flatMap(entry => entry.summary.success && entry.profile ? [entry.profile] : []))
    ensureCurrent()
    if (prepared) {
      // A private account without a destination Space cannot be offered as a
      // successful NUX import. In particular, never publish([]), return those
      // staged objects, then dispose their data behind the appearance screen.
      importResult = { ...importResult, profiles: importResult.profiles.map(entry =>
        entry.profile && (!entry.spaceId || !prepared.spaces.get(entry.spaceId))
          ? { ...entry, profile: null, summary: { ...entry.summary, success: false, status: 'failed' as const,
            warnings: [...entry.summary.warnings, 'The imported profile has no saved Space. Please retry the import.'] } }
          : entry) }
    }
    const registry = prepared?.spaces ?? getSpaceRegistry()
    // Resolve the complete theme before review, against the private catalog.
    // Selection and customization must render the exact same destination Look.
    importResult.profiles.forEach((entry, index) => {
      if (!entry.profile) return
      const appearance = sourceAppearances[index]
      const space = entry.spaceId ? registry.get(entry.spaceId) : null
      if (!space || !appearance) return
      const look = appearance.look ?? (appearance.color ? {
        ...defaultSpaceLook(), colors: [{ hex: appearance.color, x: 0.38, y: 0.25 }],
      } : undefined)
      if (look || appearance.icon) registry.update(space.id, {
        ...(look ? { look } : {}), ...(appearance.icon ? { icon: appearance.icon } : {}),
      })
    })
    if (prepared && importResult.profiles.some(entry => entry.profile)) {
      const ready = selectedProfiles.filter((_, index) => importResult.profiles[index]?.profile)
      const icons = new Map<string, { maps: SourceFaviconMaps; arc: Map<string, string> }>()
      for (const profile of ready) {
        if (icons.has(profile.profilePath)) continue
        icons.set(profile.profilePath, await readImportInBackground({ kind: 'favicons', profilePath: profile.profilePath,
          ...(profile.browser === 'arc' ? { arcUserDataPath: profile.userDataPath } : {}) }))
        ensureCurrent()
      }
      const sourcesBySpace = new Map(importResult.profiles.flatMap((entry, index) =>
        entry.spaceId ? [[entry.spaceId, selectedProfiles[index]] as const] : []))
      const browserCards = buildBrowserCards(ready, false, false, icons)
      // Arc also keeps artwork in its sidebar cache, outside Chromium Favicons.
      const sourcePreviews = new Map(browserCards.flatMap(card => card.profiles ?? [])
        .map(profile => [profile.id, profile.previewItems]))
      const workspace = await prepared.preparePreview((space, url) => {
        const source = sourcesBySpace.get(space.id)
        const cached = source ? icons.get(source.profilePath) : undefined
        return (cached ? faviconForUrl(cached.maps, url) : undefined)
          ?? (source ? sourcePreviews.get(source.id)?.find(item => item.url === url)?.faviconDataUrl : undefined)
      })
      ensureCurrent()
      const previewsBySource = new Map(workspace.spaces.flatMap(space => {
        const source = sourcesBySpace.get(space.id)
        return source ? [[source.id, space] as const] : []
      }))
      for (const card of browserCards) for (const profile of card.profiles ?? []) {
        const preview = previewsBySource.get(profile.id)
        if (preview) Object.assign(profile, { look: preview.look, colorHex: preview.colorHex,
          icon: preview.icon, previewItems: preview.previewItems, folderNames: preview.folderNames })
      }
      const review = duringNativeModal(() => bridge.showBrowserImportDialog({
        importOwnerId: skip.ownerId,
        presentationMode: 'nux', reviewPreparedImport: true,
        profileCount: ready.length, browserCount: browserCards.length, browserCards,
        passwordPromptCount: 0, passwordPromptImagePath: '', targetAppName: 'Radius',
        safariArchivePath: result.safariArchivePath,
      }))
      ensureCurrent()
      if (!review.confirmed) {
        reportOutcome({ status: 'cancelled' })
        return []
      }
      const kept = new Set(review.selectedProfileIds ?? [])
      const failedIndexes = new Set(importResult.profiles.flatMap((entry, index) => !entry.profile ? [index] : []))
      const keepIndexes = new Set(selectedProfiles.flatMap((profile, index) => kept.has(profile.id) &&
        importResult.profiles[index]?.profile ? [index] : []))
      if (!keepIndexes.size) {
        reportOutcome({ status: 'skipped', reason: 'no-selection' })
        return []
      }
      // Keep failed selections in the outcome so reviewing the successful
      // Spaces cannot silently turn a partially failed batch into success.
      selectedProfiles = selectedProfiles.filter((_, index) => keepIndexes.has(index) || failedIndexes.has(index))
      importResult = { ...importResult, profiles: importResult.profiles.filter((_, index) => keepIndexes.has(index) || failedIndexes.has(index)) }
      prepared.publish(importResult.profiles.flatMap(entry => entry.profile && entry.spaceId ? [entry.spaceId] : []))
      skip.markPublished(importResult.profiles.flatMap(entry => entry.profile && entry.spaceId ? [entry.profile] : []))
      const keptSpaces = new Set(importResult.profiles.map(entry => entry.spaceId))
      const spaces = workspace.spaces.filter(space => keptSpaces.has(space.id))
      options.onPreparedWorkspace?.({ selectedSpaceID: spaces[0]?.id ?? '', spaces })
    }
  } finally {
    if (isCurrent() && !skip.requested()) bridge.closeBrowserImportDialog()
    // Signal-enabled NUX waits for private cleanup before handing off. Legacy
    // callers keep their existing asynchronous cleanup behavior.
    const cleanup = prepared?.dispose().catch(() => {
      console.warn('[browser-import] Private import cleanup could not finish.')
    })
    if (options.skipSignal) await cleanup
  }
  ensureCurrent()

  const importedProfiles = importResult.profiles
    .map((entry) => entry.profile)
    .filter((profile): profile is BrowserShellProfileRecord => profile !== null)
  const outcome = browserImportOutcomeFromRun(importResult, selectedProfiles.length, diaTabsRefresh.warnings.length)
  reportOutcome(outcome)
  // Sentry is told what kind of warnings there were; the user-facing outcome above is not changed by it.
  const warningCounts = countBrowserImportWarnings(importResult, diaTabsRefresh)
  captureBrowserImportFlowEvent('wizard', browserImportTelemetryOutcome(outcome, warningCounts), {
    presentationMode, profileCount: importedProfiles.length,
    failedProfileCount: outcome.failedProfileCount,
    warningReasons: outcome.warningReasons,
    warningSurfaces: outcome.categories?.filter(category => category.warningCount > 0).map(category => category.surface),
    warningCount: warningCounts.total,
    expectedWarningCount: warningCounts.expected,
    lossWarningCount: warningCounts.loss,
    uniqueWarningCount: warningCounts.unique,
    uniqueLossWarningCount: warningCounts.uniqueLoss,
  })
  // NUX acknowledges the typed result before advancing. Settings keeps its
  // existing failure dialog and array-returning API.
  if (presentationMode !== 'nux') await showBrowserImportFailureIfNeeded(importResult)
  ensureCurrent()
  const preferredImportedProfile = importedProfileForSource(
    importResult,
    preferredSelectedProfile,
    result.safariArchivePath,
  )
  const prioritizedImportedProfiles = prioritizeImportedProfiles(importedProfiles, preferredImportedProfile)
  // Import is additive. Safe replace/merge needs durable source identities and
  // a verified recovery snapshot; matching display names provide neither.
  return prioritizedImportedProfiles
}
