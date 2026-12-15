import type { BrowserShellExtensionNewtabOverrideState } from '@shared/browser-extensions/newtab-overrides'
import type { SearchProvider } from '@shared/navigation/intent'

export type BrowserImportSource = import('./import-sources').ChromiumImportSource | 'safari' | 'firefox' | 'zen'

export type BrowserImportSurface =
  | 'tabs'
  | 'tabGroups'
  | 'bookmarks'
  | 'history'
  | 'cookies'
  | 'passwords'
  | 'creditCards'
  | 'autofill'
  | 'preferences'
  | 'siteStorage'
  | 'favicons'
  | 'downloadHistory'
  | 'extensions'

export type BrowserShellProfileImportStores = {
  tabs?: boolean
  tabGroups?: boolean
  history?: boolean
  cookies?: boolean
  passwords?: boolean
  creditCards?: boolean
  autofill?: boolean
  bookmarks?: boolean
  preferences?: boolean
  siteStorage?: boolean
  favicons?: boolean
  downloadHistory?: boolean
  extensions?: boolean
}

export type BrowserImportWarningDetail = {
  sourceBrowser?: BrowserImportSource
  sourceProfileName?: string
  sourceWorkspaceName?: string
  surface?: BrowserImportSurface
  count?: number
  reason: string
}

export type BrowserShellImportedTabEntry = {
  url: string
  title?: string
  sourceId?: string
  sourceSessionId?: number
  sourceSection?: 'favorites' | 'pinned' | 'tabs'
  groupId?: string
  pinned?: boolean
  frozen?: boolean
  discarded?: boolean
  autoDiscardable?: boolean
  favicons?: string[]
  windowId?: string
  active?: boolean
  customTitle?: string
  sourceRole?: 'favorite' | 'pinned' | 'tab'
  navigationHistory?: { activeIndex: number; entries: Array<{ url: string; title?: string }> }
  metadata?: Record<string, unknown>
}

export type BrowserShellImportedTabGroup = {
  id: string
  name: string
  collapsed: boolean
  createdAt: number
  pinned?: boolean
  sourceId?: string
  parentId?: string
  color?: string
  icon?: string
  orderIndex?: number
  tabIndexes: number[]
  metadata?: Record<string, unknown>
}

export type BrowserShellImportedTabSplit = {
  id: string
  axis: 'horizontal' | 'vertical'
  tabIndexes: number[]
  sizes?: number[]
  activeTabIndex?: number | null
}

export type BrowserShellImportedTabsSnapshot = {
  /** Complete source graph; stale session-only nodes must not be appended. */
  sourceIsAuthoritative?: boolean
  warnings?: string[]
  version: 1
  tabs: BrowserShellImportedTabEntry[]
  groups: BrowserShellImportedTabGroup[]
  splits?: BrowserShellImportedTabSplit[]
  activeTabIndex: number | null
}

export type BrowserShellProfileImportSummary = {
  success: boolean
  status?: 'complete' | 'partial' | 'failed'
  sourceBrowser?: BrowserImportSource
  sourceProfileName?: string
  sourceWorkspaceName?: string
  sourcePath?: string
  targetPath?: string
  importedAtMs?: number
  imported: string[]
  warnings: string[]
  /**
   * The kind of each warning. Warnings are plain strings, so a producer that
   * knows one is an expected, by-design note (nothing the user selected was
   * lost) repeats that exact entry here when it creates it. A warning not
   * listed here may mean lost data.
   */
  expectedWarnings?: string[]
  warningDetails?: BrowserImportWarningDetail[]
  counts?: Partial<Record<BrowserImportSurface, number>>
  stores?: BrowserShellProfileImportStores
}

export type BrowserShellProfileRecord = {
  /** Window-local Space appearance projection; never stored in the Profile registry. */
  spaceColorHex?: string
  id: string
  name: string
  avatar: string
  partition: string
  createdAtMs: number
  lastOpenedAtMs?: number
  importedFrom?: string
  importedFromBrowser?: BrowserImportSource
  importedFromProfileName?: string
  importedFromWorkspaceName?: string
  /** Main-process provenance; never inferred from a display name. */
  importOperationId?: string
  storagePath?: string
  allowChromeHistory?: boolean
  allowChromeSettings?: boolean
  allowChromeWebUI?: boolean
  passwordSavePromptsEnabled?: boolean
  /**
   * Runtime-only effective New Tab Page override. Radius computes this from
   * enabled extensions for the active profile and does not persist it.
   */
  newtabOverride?: BrowserShellExtensionNewtabOverrideState
  extensionAccess?: BrowserShellProfileExtensionAccessPolicy
  offTheRecord?: boolean
  importSummary?: BrowserShellProfileImportSummary
  pendingImportedTabsSnapshot?: BrowserShellImportedTabsSnapshot
  /**
   * Identifier from `PROFILE_COLOR_PALETTE` that tints the browser chrome and
   * the dot shown for the profile in the macOS settings panel. Optional for
   * backwards compatibility with profiles persisted before the field existed.
   */
  color?: string
  /**
   * Profile-level default search provider used when Chromium has not reported
   * a native default engine yet.
   */
  searchProvider?: SearchProvider
}

export type BrowserShellProfileExtensionAccessPolicy = {
  regular: 'enabled' | 'disabled'
  privateBrowsing: 'enabled' | 'disabled'
  privateAllowedExtensionIds?: string[]
}

export type CurrentProfileContext = {
  profile: BrowserShellProfileRecord | null
  /** Main-owned service-host identity. Not a registration or discard grant. */
  hostCheckpointScope?: import('../browser-runtime/host-product-lifecycle').HostCheckpointScope | null
}

export type CreateProfileInput = {
  name?: string
  avatar?: string
  color?: string
}

export type SetProfileColorInput = {
  profileId: string
  color: string
}

export type ImportChromeProfileInput = {
  name?: string
  avatar?: string
  chromeProfilePath: string
  importOptions?: BrowserShellProfileImportStores
}

export type ImportBrowserProfileInput = {
  name?: string
  avatar?: string
  sourceBrowser: BrowserImportSource
  sourceProfilePath: string
  /** Distinguishes an extracted Safari export directory from a live profile. */
  sourceFormat?: 'profile' | 'safari-export'
  sourceUserDataPath?: string
  sourceProfileName?: string
  sourceWorkspaceId?: string
  sourceWorkspaceName?: string
  importOptions?: BrowserShellProfileImportStores
  pendingImportedTabsSnapshot?: BrowserShellImportedTabsSnapshot
  sourceWarnings?: string[]
  /** Entries of `sourceWarnings` that are expected notes; see BrowserShellProfileImportSummary.expectedWarnings. */
  sourceExpectedWarnings?: string[]
  sourcePresentation?: Record<string, unknown>
}

export type BrowserImportAvailability = {
  surface: BrowserImportSurface
  available: boolean
  requiresUserConsent?: boolean
  warning?: string
}

export type DiscoveredBrowserImportProfile = {
  id: string
  browser: BrowserImportSource
  browserName: string
  profileName: string
  sourceProfileName?: string
  profileDetail?: string
  profilePath: string
  userDataPath?: string
  workspaceId?: string
  workspaceName?: string
  isWorkspaceProfile?: boolean
  pendingImportedTabsSnapshot?: BrowserShellImportedTabsSnapshot
  supportedSurfaces: BrowserImportSurface[]
  availability: BrowserImportAvailability[]
  warnings: string[]
  /** Entries of `warnings` that are expected notes; see BrowserShellProfileImportSummary.expectedWarnings. */
  expectedWarnings?: string[]
  sourcePresentation?: Record<string, unknown>
}

export type DiscoverBrowserImportsResult = {
  profiles: DiscoveredBrowserImportProfile[]
  warnings: string[]
}

export type BrowserImportRunInput = {
  profiles: ImportBrowserProfileInput[]
  /** Explicit retry of this exact operation, never a title/path-based merge. */
  operationId?: string
}

export type BrowserImportProfileResult = {
  spaceId?: string
  /** Native startup-tab publication completed after the sign-in attempt. Not cookie fidelity. */
  tabsReady?: boolean
  reused?: boolean
  sourceId?: string
  sourceBrowser: BrowserImportSource
  sourceProfilePath: string
  profile: BrowserShellProfileRecord | null
  summary: BrowserShellProfileImportSummary
}

export type BrowserImportRunResult = {
  operationId?: string
  recoveryRequired?: boolean
  profiles: BrowserImportProfileResult[]
  warnings: string[]
  /** The entries of `warnings` their profile's summary lists as expected notes, one per occurrence. */
  expectedWarnings?: string[]
  warningDetails?: BrowserImportWarningDetail[]
}

export type BrowserImportProgressEvent = {
  importId: string
  sourceBrowser: BrowserImportSource
  sourceProfilePath: string
  stage: 'profile' | 'cookies' | 'passwords' | 'tabs' | 'complete' | 'warning' | 'error'
  message: string
}

export type OpenProfileWindowResult = {
  windowId: number
  created: boolean
  profile: BrowserShellProfileRecord
}
