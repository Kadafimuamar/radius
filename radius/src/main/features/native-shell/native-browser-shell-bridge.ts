import type { NativeBrowserShellPinnedFaviconDiagnostics } from '@shared/native-shell/contracts'
import { loadNativeModule } from '@main/lib/native/load-native-module'
import { writeNativeShellState } from './native-shell-state-update'
import type { NativeSidebarUpdatePresentation } from '@shared/updates/native-update-presentation'
import { parseContextMenuResponse } from './native-context-menu-response'
import type { AddProjectDialogRequest } from '@shared/workspaces/add-project'
import {
  parseNativeOmnibarInputEvent,
  parseNativeOmnibarResponse,
} from '@main/features/navigation/omnibar-native-payload'
import type {
  BookmarkPopoverShowRequest,
  BookmarkPopoverShowResponse,
} from '@shared/bookmarks/contracts'
import type {
  BrowserShellChooserDialogRequest,
  BrowserShellChooserDialogResponse,
} from '@shared/choosers/contracts'
import type {
  FindInPageNativeEvent,
  FindInPageShowRequest,
  FindInPageUpdateRequest,
} from '@shared/find-in-page/contracts'
import type {
  NativeDownloadsAction,
  NativeDownloadsSnapshot,
} from '@shared/downloads/types'
import type {
  NativeBrowserShellCommandResult,
  NativeBrowserShellGeometry,
  NativeBrowserShellIntent,
  NativeBrowserShellState,
} from '@shared/native-shell/contracts'
import type {
  OmnibarOverlayInputEvent,
  NativeOmnibarDiagnostics,
  OmnibarOverlayShowRequest,
  OmnibarOverlayShowResponse,
  OmnibarOverlayUpdateRequest,
} from '@shared/omnibar-overlay/contracts'
import type {
  PermissionPopoverDecision,
  PermissionPopoverRequest,
} from '@shared/permissions/contracts'
import type {
  PasswordSavePromptDecision,
  PasswordSavePromptShowRequest,
} from '@shared/password-save-prompt/contracts'
import type {
  SiteMenuShowRequest,
  SiteMenuShowResponse,
} from '@shared/site-menu/contracts'
import type {
  TabHoverCardButtonAction,
  TabHoverCardButtonEvent,
  TabHoverCardShowRequest,
  TabHoverCardUpdateRequest,
} from '@shared/tab-hover-card/contracts'
import type {
  NativeTearOutTargetPresentationEvent,
} from '@shared/tabs/tab-tearout'
import type {
  TabSearchPopoverShowRequest,
  TabSearchPopoverShowResponse,
} from '@shared/tab-search/contracts'
import type {
  TabContextMenuItem,
  TabContextMenuShowRequest,
  TabContextMenuShowResponse,
} from '@shared/tabs/tab-context-menu'
import { parseNativeBrowserShellIntent } from '@shared/native-shell/intents'
import { sanitizeNativeBrowserShellGeometry } from '@shared/native-shell/sanitize'

export type NativeBrowserShellProfileMenuRequest = {
  profiles: {
    id: string
    name: string
    isActive: boolean
    colorHex?: string
  }[]
}

export interface NativeTabTearOutSource {
  kind?: 'pane'
  /** Complete native split collection represented by the captured row. */
  tabIds?: number[]
  /** The same native preview owns the row during a reversible sidebar return. */
  docked?: boolean
  pointer: { x: number; y: number }
  tabRect: { x: number; y: number; width: number; height: number }
  tabSnapshotDataUrl?: string
  tabCornerRadius?: number
}

export type NativeBrowserShellProfileMenuResponse =
  | { action: 'select-profile'; profileId: string }
  | { action: 'open-private-window'; profileId: null }
  | { action: 'edit-profiles'; profileId: null }
  | { action: 'create-space'; profileId: null }
  | { action: 'dismiss'; profileId: null }

export type NativeBrowserShellTabSearchRequest = TabSearchPopoverShowRequest & {
  appearance: 'light' | 'dark'
}

export type NativeBrowserShellContextMenuRequest = {
  appearance: 'light' | 'dark'
  groupId?: string
  sectionId?: string
  items: TabContextMenuItem[]
  nativeAnchorPoint?: TabContextMenuShowRequest['nativeAnchorPoint']
  presentationTarget: NonNullable<TabContextMenuShowRequest['presentationTarget']>
  tabId?: number
}

interface NativeBrowserShellModule {
  isNativeBrowserShellLowGraphicsMode?: () => boolean
  setNativeBrowserShellPaneColorCaptureAllowed?: (shellId: string, allowed: boolean) => boolean
  updateNativeBrowserShellPanePreview?: (shellId: string, operationId: string, dataURI: string) => boolean
  copyNativeBrowserShellTearOutSource: (shellId: string, operationId: string, tabId: number,
    action: 'capture' | 'claim' | 'release' | 'position', returnFromRectJson?: string) => string | null
  showNativeBrowserShellWithModelOwner: (
    shellId: string,
    sourceWindowHandle: Buffer,
    modelWindowHandle: Buffer,
    payloadJson: string,
    onIntent: (intentJson: string) => void,
    onGeometry: (geometryJson: string) => void,
  ) => boolean
  updateNativeBrowserShell: (shellId: string, payloadJson: string) => boolean
  updateNativeBrowserShellStateV2: (shellId: string, payloadJson: string) => boolean
  focusNativeBrowserShellAgentControls?: (shellId: string, tabId: number) => boolean
  updateNativeBrowserShellAppUpdate?: (shellId: string, payloadJson: string) => boolean
  updateNativeBrowserShellTearOutTarget?: (
    shellId: string,
    payloadJson: string,
  ) => boolean
  openNativeBrowserShellTabSearch?: (
    shellId: string,
    allowCollapsedSidebarReveal: boolean,
  ) => boolean
  requestNativeBrowserShellSidebarToggle?: (shellId: string) => boolean
  transitionNativeBrowserShellSpace?: (sourceId: string, targetId: string, direction: -1 | 1) => boolean
  setNativeBrowserShellSpacePresented?: (shellId: string, presented: boolean) => boolean
  enableNativeBrowserShellViewportPresentation?: (shellId: string, enabled: boolean) => boolean
  acknowledgeNativeBrowserShellViewportPresentation?: (shellId: string, sequence: number, tabId: number) => boolean
  rehostNativeBrowserShell?: (shellId: string, handle: Buffer) => boolean
  presentNativeBrowserShellSpace?: (sourceId: string, targetId: string, direction: -1 | 1) => boolean
  requestNativeBrowserShellSplitMenu?: (shellId: string) => boolean
  acknowledgeNativeBrowserShellCommand: (shellId: string, payloadJson: string) => boolean
  hideNativeBrowserShell: (shellId: string) => boolean
  showNativeBrowserShellOmnibox?: (
    shellId: string,
    promptId: string,
    payloadJson: string,
    onResolve: (resultJson: string) => void,
    onInput: (eventJson: string) => void,
  ) => boolean
  updateNativeBrowserShellOmnibox?: (
    shellId: string,
    promptId: string,
    payloadJson: string,
  ) => boolean
  hideNativeBrowserShellOmnibox?: (shellId: string, promptId: string) => boolean
  getNativeBrowserShellPinnedFaviconDiagnosticsForTest?: (shellId: string) => string | null
  getNativeBrowserShellOmniboxDiagnosticsForTest?: (shellId: string) => string | null
  replaceNativeBrowserShellOmniboxTextForTest?: (
    shellId: string,
    promptId: string,
    value: string,
  ) => boolean
  showNativeBrowserShellBookmarkPopover?: (
    shellId: string,
    promptId: string,
    payloadJson: string,
    onResolve: (resultJson: string) => void,
  ) => boolean
  hideNativeBrowserShellBookmarkPopover?: (shellId: string, promptId: string) => boolean
  showNativeBrowserShellSiteMenu?: (
    shellId: string,
    payloadJson: string,
  ) => string | null
  showNativeBrowserShellPermissionPopover?: (
    shellId: string,
    promptId: string,
    payloadJson: string,
    onResolve: (decision: string) => void,
  ) => boolean
  hideNativeBrowserShellPermissionPopover?: (
    shellId: string,
    promptId: string,
  ) => boolean
  showNativeBrowserShellFindInPage?: (
    shellId: string,
    sessionId: string,
    payloadJson: string,
    onEvent: (eventJson: string) => void,
  ) => boolean
  updateNativeBrowserShellFindInPage?: (
    shellId: string,
    sessionId: string,
    payloadJson: string,
  ) => boolean
  hideNativeBrowserShellFindInPage?: (shellId: string, sessionId: string) => boolean
  showNativeBrowserShellDownloadsPopover?: (
    shellId: string,
    payloadJson: string,
    onAction: (actionJson: string) => void,
  ) => boolean
  updateNativeBrowserShellDownloadsPopover?: (
    shellId: string,
    payloadJson: string,
  ) => boolean
  hideNativeBrowserShellDownloadsPopover?: (shellId: string) => boolean
  isNativeBrowserShellDownloadsPopoverVisible?: (shellId: string) => boolean
  showNativeBrowserShellPasswordSavePrompt?: (
    shellId: string,
    promptId: string,
    payloadJson: string,
    onResolve: (decision: string) => void,
  ) => boolean
  hideNativeBrowserShellPasswordSavePrompt?: (
    shellId: string,
    promptId: string,
  ) => boolean
  showNativeBrowserShellChooserDialog?: (
    shellId: string,
    promptId: string,
    payloadJson: string,
    onResolve: (responseJson: string) => void,
  ) => boolean
  updateNativeBrowserShellChooserDialog?: (
    shellId: string,
    promptId: string,
    payloadJson: string,
  ) => boolean
  hideNativeBrowserShellChooserDialog?: (
    shellId: string,
    promptId: string,
  ) => boolean
  showNativeBrowserShellAddProjectDialog?: (
    shellId: string,
    promptId: string,
    payloadJson: string,
    onEvent: (eventJson: string) => void,
  ) => boolean
  updateNativeBrowserShellAddProjectDialog?: (
    shellId: string,
    promptId: string,
    payloadJson: string,
  ) => boolean
  hideNativeBrowserShellAddProjectDialog?: (
    shellId: string,
    promptId: string,
  ) => boolean
  showNativeBrowserShellTabHoverCard?: (
    shellId: string,
    promptId: string,
    payloadJson: string,
    onEvent: (eventJson: string) => void,
  ) => boolean
  updateNativeBrowserShellTabHoverCard?: (
    shellId: string,
    promptId: string,
    payloadJson: string,
  ) => boolean
  hideNativeBrowserShellTabHoverCard?: (shellId: string, promptId: string) => boolean
  showNativeBrowserShellProfileMenu?: (
    shellId: string,
    payloadJson: string,
  ) => string | null
  showNativeBrowserShellTabSearch?: (
    shellId: string,
    promptId: string,
    payloadJson: string,
    onResolve: (resultJson: string) => void,
    onPreview: (eventJson: string) => void,
  ) => boolean
  hideNativeBrowserShellTabSearch?: (shellId: string, promptId: string) => boolean
  showNativeBrowserShellContextMenu?: (
    shellId: string,
    payloadJson: string,
  ) => string | null
}

export interface NativeBrowserShellTabHoverCardHandlers {
  onButtonAction?: (
    buttonId: string,
    action: TabHoverCardButtonAction,
    buttonAnchorRect?: TabHoverCardButtonEvent['buttonAnchorRect'],
  ) => void
  onHoverChange?: (hovered: boolean) => void
}

export interface NativeBrowserShellBridge {
  setPaneColorCaptureAllowed?: (shellId: string, allowed: boolean) => boolean
  tearOutSource: (shellId: string, operationId: string, tabId: number,
    action: 'capture' | 'claim' | 'release' | 'position', returnFromRect?: NativeTabTearOutSource['tabRect']) => NativeTabTearOutSource | null
  isAvailable: () => boolean
  show: (
    shellId: string,
    sourceWindowHandle: Buffer,
    state: NativeBrowserShellState,
    onIntent: (intent: NativeBrowserShellIntent) => void,
    onGeometry: (geometry: NativeBrowserShellGeometry) => void,
    onPanePreview?: (operationId: string, tabId: number) => void,
    modelWindowHandle?: Buffer,
  ) => boolean
  update: (shellId: string, state: NativeBrowserShellState, previous?: NativeBrowserShellState) => boolean
  updatePanePreview?: (shellId: string, operationId: string, dataURI: string | null) => boolean
  updateAppUpdate: (shellId: string, presentation: NativeSidebarUpdatePresentation) => boolean
  updateTearOutTarget: (
    shellId: string,
    event: NativeTearOutTargetPresentationEvent,
  ) => boolean
  openTabSearch: (shellId: string, allowCollapsedSidebarReveal: boolean) => boolean
  requestSidebarToggle: (shellId: string) => boolean
  transitionSpace: (sourceId: string, targetId: string, direction: -1 | 1) => boolean
  setSpacePresented: (shellId: string, presented: boolean) => boolean
  enableViewportPresentation: (shellId: string, enabled: boolean) => boolean
  acknowledgeViewportPresentation: (shellId: string, sequence: number, tabId: number) => boolean
  rehost: (shellId: string, handle: Buffer) => boolean
  presentSpace: (sourceId: string, targetId: string, direction: -1 | 1) => boolean
  requestSplitMenu: (shellId: string) => boolean
  focusAgentControls: (shellId: string, tabId: number) => boolean
  acknowledgeCommand: (shellId: string, result: NativeBrowserShellCommandResult) => boolean
  hide: (shellId: string) => boolean
  isOmniboxAvailable: () => boolean
  showOmnibox: (
    shellId: string,
    request: OmnibarOverlayShowRequest,
    onInput: (event: OmnibarOverlayInputEvent) => void,
  ) => Promise<OmnibarOverlayShowResponse>
  updateOmnibox: (
    shellId: string,
    request: OmnibarOverlayUpdateRequest,
  ) => boolean
  hideOmnibox: (shellId: string, promptId: string) => boolean
  getPinnedFaviconDiagnosticsForTest: (shellId: string) => NativeBrowserShellPinnedFaviconDiagnostics | null
  getOmniboxDiagnosticsForTest: (shellId: string) => NativeOmnibarDiagnostics | null
  replaceOmniboxTextForTest: (
    shellId: string,
    promptId: string,
    value: string,
  ) => boolean
  isBookmarkPopoverAvailable: () => boolean
  showBookmarkPopover: (
    shellId: string,
    request: BookmarkPopoverShowRequest,
  ) => Promise<BookmarkPopoverShowResponse | null>
  hideBookmarkPopover: (shellId: string, promptId: string) => boolean
  isSiteMenuAvailable: () => boolean
  showSiteMenu: (
    shellId: string,
    request: SiteMenuShowRequest,
  ) => SiteMenuShowResponse | null
  isPermissionPopoverAvailable: () => boolean
  showPermissionPopover: (
    shellId: string,
    promptId: string,
    request: PermissionPopoverRequest,
  ) => Promise<PermissionPopoverDecision> | null
  hidePermissionPopover: (shellId: string, promptId: string) => boolean
  isFindInPageAvailable: () => boolean
  showFindInPage: (
    shellId: string,
    request: FindInPageShowRequest,
    onEvent: (event: FindInPageNativeEvent) => void,
  ) => boolean
  updateFindInPage: (shellId: string, request: FindInPageUpdateRequest) => boolean
  hideFindInPage: (shellId: string, sessionId: string) => boolean
  isDownloadsPopoverAvailable: () => boolean
  showDownloadsPopover: (
    shellId: string,
    snapshot: NativeDownloadsSnapshot,
    onAction: (action: NativeDownloadsAction) => void,
  ) => boolean
  updateDownloadsPopover: (
    shellId: string,
    snapshot: NativeDownloadsSnapshot,
  ) => boolean
  hideDownloadsPopover: (shellId: string) => boolean
  isDownloadsPopoverVisible: (shellId: string) => boolean
  isPasswordSavePromptAvailable: () => boolean
  showPasswordSavePrompt: (
    shellId: string,
    promptId: string,
    request: PasswordSavePromptShowRequest,
  ) => Promise<PasswordSavePromptDecision> | null
  hidePasswordSavePrompt: (shellId: string, promptId: string) => boolean
  isChooserDialogAvailable: () => boolean
  showChooserDialog: (
    shellId: string,
    promptId: string,
    request: BrowserShellChooserDialogRequest,
  ) => Promise<BrowserShellChooserDialogResponse> | null
  updateChooserDialog: (
    shellId: string,
    promptId: string,
    request: BrowserShellChooserDialogRequest,
  ) => boolean
  hideChooserDialog: (shellId: string, promptId: string) => boolean
  isAddProjectDialogAvailable: () => boolean
  /**
   * Shows the card for adding a project. `onEvent` is called with each thing
   * the person does, as the card wrote it (`parseAddProjectDialogEvent` reads
   * it), until the card is hidden: hide it after the event that ends it too,
   * which lets the callback go.
   */
  showAddProjectDialog: (
    shellId: string,
    promptId: string,
    request: AddProjectDialogRequest,
    onEvent: (eventJson: string) => void,
  ) => boolean
  updateAddProjectDialog: (
    shellId: string,
    promptId: string,
    request: AddProjectDialogRequest,
  ) => boolean
  hideAddProjectDialog: (shellId: string, promptId: string) => boolean
  isTabHoverCardAvailable: () => boolean
  showTabHoverCard: (
    shellId: string,
    request: TabHoverCardShowRequest,
    handlers?: NativeBrowserShellTabHoverCardHandlers,
  ) => boolean
  updateTabHoverCard: (
    shellId: string,
    request: TabHoverCardUpdateRequest,
  ) => boolean
  hideTabHoverCard: (shellId: string, promptId: string) => boolean
  isProfileMenuAvailable: () => boolean
  showProfileMenu: (
    shellId: string,
    request: NativeBrowserShellProfileMenuRequest,
  ) => NativeBrowserShellProfileMenuResponse | null
  isTabSearchAvailable: () => boolean
  showTabSearch: (
    shellId: string,
    request: NativeBrowserShellTabSearchRequest,
    onPreview: (tabId: number | null) => void,
  ) => Promise<TabSearchPopoverShowResponse | null>
  hideTabSearch: (shellId: string, promptId: string) => boolean
  isContextMenuAvailable: () => boolean
  showContextMenu: (
    shellId: string,
    request: NativeBrowserShellContextMenuRequest,
  ) => TabContextMenuShowResponse | null
}

const FALLBACK_OMNIBOX_RESPONSE: OmnibarOverlayShowResponse = {
  action: 'fallback',
  value: null,
}

function parseNativeOmniboxDiagnostics(raw: string | null | undefined): NativeOmnibarDiagnostics | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as NativeOmnibarDiagnostics
    if (
      typeof parsed.active !== 'boolean'
      || typeof parsed.value !== 'string'
      || typeof parsed.suggestionCount !== 'number'
      || typeof parsed.textFieldIsFirstResponder !== 'boolean'
      || !parsed.editorFrame
      || !parsed.textFieldFrame
    ) return null
    return parsed
  } catch {
    return null
  }
}

function parseBookmarkPopoverResponse(json: string): BookmarkPopoverShowResponse {
  try {
    const parsed = JSON.parse(json) as Partial<BookmarkPopoverShowResponse>
    const action = parsed.action
    if (
      action !== 'done' &&
      action !== 'remove' &&
      action !== 'dismiss' &&
      action !== 'cancel'
    ) {
      return { action: 'dismiss', name: '', folderId: null, newFolderName: null }
    }
    return {
      action,
      name: typeof parsed.name === 'string' ? parsed.name : '',
      folderId: typeof parsed.folderId === 'string' ? parsed.folderId : null,
      newFolderName:
        typeof parsed.newFolderName === 'string' ? parsed.newFolderName : null,
    }
  } catch {
    return { action: 'dismiss', name: '', folderId: null, newFolderName: null }
  }
}

function parseFindInPageEvent(json: string): FindInPageNativeEvent | null {
  try {
    const parsed = JSON.parse(json) as Partial<FindInPageNativeEvent>
    if (typeof parsed.sessionId !== 'string') return null
    if (
      parsed.action !== 'query-changed'
      && parsed.action !== 'next'
      && parsed.action !== 'previous'
      && parsed.action !== 'close'
    ) return null
    return {
      sessionId: parsed.sessionId,
      action: parsed.action,
      value: typeof parsed.value === 'string' ? parsed.value : undefined,
    }
  } catch {
    return null
  }
}

function parseDownloadsAction(json: string): NativeDownloadsAction | null {
  try {
    const parsed = JSON.parse(json) as { type?: unknown; id?: unknown; reason?: unknown }
    switch (parsed.type) {
      case 'clear':
      case 'view-all':
      case 'popover-closed':
        return { type: parsed.type }
      case 'open':
      case 'show-in-folder':
      case 'cancel':
      case 'pause':
      case 'resume':
        return typeof parsed.id === 'string' && parsed.id
          ? { type: parsed.type, id: parsed.id }
          : null
      case 'noop':
        return {
          type: 'noop',
          ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
        }
      default:
        return null
    }
  } catch {
    return null
  }
}

function parsePasswordSavePromptDecision(
  decision: string,
): PasswordSavePromptDecision {
  return decision === 'save' || decision === 'decline' || decision === 'never'
    ? decision
    : 'dismiss'
}

function parseChooserDialogResponse(json: string): BrowserShellChooserDialogResponse {
  try {
    const parsed = JSON.parse(json) as {
      action?: unknown
      certIndex?: unknown
      deviceId?: unknown
    }
    if (
      parsed.action === 'select-certificate'
      && typeof parsed.certIndex === 'number'
      && Number.isSafeInteger(parsed.certIndex)
    ) {
      return { action: 'select-certificate', certIndex: parsed.certIndex }
    }
    if (
      parsed.action === 'select-device'
      && typeof parsed.deviceId === 'string'
      && parsed.deviceId.length > 0
    ) {
      return { action: 'select-device', deviceId: parsed.deviceId }
    }
  } catch {
    // Invalid native payloads are secure cancellations.
  }
  return { action: 'cancel' }
}

function parseSiteMenuResponse(json: string | null | undefined): SiteMenuShowResponse | null {
  if (!json) return null
  try {
    const parsed = JSON.parse(json) as Partial<SiteMenuShowResponse>
    const action = parsed.action
    if (
      action !== null &&
      action !== 'share' &&
      action !== 'copy-link' &&
      action !== 'toggle-ads' &&
      action !== 'toggle-auto-pip' &&
      action !== 'clear-cache' &&
      action !== 'clear-cookies' &&
      action !== 'open-advanced-settings' &&
      action !== 'open-threat-protection-settings' &&
      action !== 'prune-expired-threat-rules' &&
      action !== 'show-certificate'
    ) return null
    return { action: action ?? null }
  } catch {
    return null
  }
}

function parseProfileMenuResponse(
  json: string | null | undefined,
): NativeBrowserShellProfileMenuResponse | null {
  if (!json) return null
  try {
    const parsed = JSON.parse(json) as { action?: unknown; profileId?: unknown }
    if (parsed.action === 'select-profile') {
      return typeof parsed.profileId === 'string' && parsed.profileId
        ? { action: 'select-profile', profileId: parsed.profileId }
        : null
    }
    if (parsed.action === 'open-private-window') {
      return { action: 'open-private-window', profileId: null }
    }
    if (parsed.action === 'edit-profiles') {
      return { action: 'edit-profiles', profileId: null }
    }
    if (parsed.action === 'create-space') return { action: 'create-space', profileId: null }
    if (parsed.action === 'dismiss') {
      return { action: 'dismiss', profileId: null }
    }
    return null
  } catch {
    return null
  }
}

function parseTabSearchResponse(json: string): TabSearchPopoverShowResponse {
  try {
    const parsed = JSON.parse(json) as Partial<TabSearchPopoverShowResponse>
    const action = parsed.action
    if (
      action !== 'select'
      && action !== 'new-tab'
      && action !== 'restore-recently-closed'
      && action !== 'open-history'
      && action !== 'open-bookmarks'
      && action !== 'cancel'
      && action !== 'dismiss'
    ) return { action: 'dismiss', tabId: null }
    const tabId = typeof parsed.tabId === 'number' && Number.isFinite(parsed.tabId)
      ? parsed.tabId
      : null
    const recentlyClosedEntryId =
      typeof parsed.recentlyClosedEntryId === 'string' && parsed.recentlyClosedEntryId
        ? parsed.recentlyClosedEntryId
        : null
    const recentlyClosedEntryType =
      parsed.recentlyClosedEntryType === 'tab'
      || parsed.recentlyClosedEntryType === 'tabGroup'
      || parsed.recentlyClosedEntryType === 'window'
        ? parsed.recentlyClosedEntryType
        : null
    return {
      action,
      tabId,
      ...(recentlyClosedEntryId ? { recentlyClosedEntryId } : {}),
      ...(recentlyClosedEntryType ? { recentlyClosedEntryType } : {}),
    }
  } catch {
    return { action: 'dismiss', tabId: null }
  }
}

function load(): NativeBrowserShellModule | null {
  return loadNativeModule<NativeBrowserShellModule>(
    'macos-native-browser-shell',
    'native_browser_shell_bridge.node',
  )
}

let cachedNativeLowGraphicsMode: boolean | null = null

export function isNativeLowGraphicsMode(): boolean {
  if (cachedNativeLowGraphicsMode !== null) return cachedNativeLowGraphicsMode
  const moduleRef = load()
  if (typeof moduleRef?.isNativeBrowserShellLowGraphicsMode !== 'function') {
    return false
  }
  cachedNativeLowGraphicsMode = Boolean(moduleRef.isNativeBrowserShellLowGraphicsMode())
  return cachedNativeLowGraphicsMode
}

export function getNativeBrowserShellBridge(): NativeBrowserShellBridge {
  const moduleRef = load()
  return {
    tearOutSource: (shellId, operationId, tabId, action, returnFromRect) => {
      if (!moduleRef) return null
      const json = moduleRef.copyNativeBrowserShellTearOutSource(shellId, operationId, tabId, action,
        returnFromRect ? JSON.stringify(returnFromRect) : undefined)
      return json ? JSON.parse(json) as NativeTabTearOutSource : null
    },
    isAvailable: () => typeof moduleRef?.showNativeBrowserShellWithModelOwner === 'function'
      && typeof moduleRef.updateNativeBrowserShellStateV2 === 'function',
    show: (shellId, sourceWindowHandle, state, onIntent, onGeometry, onPanePreview, modelWindowHandle = sourceWindowHandle) => {
      if (typeof moduleRef?.showNativeBrowserShellWithModelOwner !== 'function'
        || typeof moduleRef.updateNativeBrowserShellStateV2 !== 'function') return false
      return moduleRef.showNativeBrowserShellWithModelOwner(
        shellId,
        sourceWindowHandle,
        modelWindowHandle,
        JSON.stringify(state),
        (intentJson) => {
          // Private read-only preview request, never forwarded as a tab command.
          try {
            const request = JSON.parse(intentJson)
            if (request?.action === 'pane-drag-preview') {
              if (typeof request.operationId === 'string' && request.operationId.length <= 128 &&
                  Number.isSafeInteger(request.tabId) && request.tabId > 0) {
                onPanePreview?.(request.operationId, request.tabId)
              }
              return
            }
          } catch { return }
          const intent = parseNativeBrowserShellIntent(intentJson)
          if (intent) onIntent(intent)
        },
        (geometryJson) => {
          try {
            const geometry = sanitizeNativeBrowserShellGeometry(JSON.parse(geometryJson))
            if (geometry) onGeometry(geometry)
          } catch {
            // Ignore malformed native geometry payloads.
          }
        },
      )
    },
    update: (shellId, state, previous) => {
      if (!moduleRef) return false
      return writeNativeShellState(payload => moduleRef.updateNativeBrowserShellStateV2(shellId, payload), state, previous)
    },
    updatePanePreview: (shellId, operationId, dataURI) =>
      moduleRef?.updateNativeBrowserShellPanePreview?.(shellId, operationId, dataURI ?? '') ?? false,
    setPaneColorCaptureAllowed: (shellId, allowed) =>
      moduleRef?.setNativeBrowserShellPaneColorCaptureAllowed?.(shellId, allowed) ?? false,
    updateAppUpdate: (shellId, presentation) => {
      return moduleRef?.updateNativeBrowserShellAppUpdate?.(shellId, JSON.stringify(presentation)) ?? false
    },
    updateTearOutTarget: (shellId, event) => {
      try {
        return moduleRef?.updateNativeBrowserShellTearOutTarget?.(
          shellId,
          JSON.stringify(event),
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift tear-out target update failed', error)
        return false
      }
    },
    openTabSearch: (shellId, allowCollapsedSidebarReveal) => {
      try {
        return moduleRef?.openNativeBrowserShellTabSearch?.(
          shellId,
          allowCollapsedSidebarReveal,
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift tab-search shortcut failed', error)
        return false
      }
    },
    requestSidebarToggle: (shellId) => {
      try {
        return moduleRef?.requestNativeBrowserShellSidebarToggle?.(shellId) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift sidebar-toggle shortcut failed', error)
        return false
      }
    },
    transitionSpace: (sourceId, targetId, direction) => {
      try {
        return moduleRef?.transitionNativeBrowserShellSpace?.(sourceId, targetId, direction) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift Space transition failed', error)
        return false
      }
    },
    setSpacePresented: (shellId, presented) =>
      moduleRef?.setNativeBrowserShellSpacePresented?.(shellId, presented) ?? false,
    enableViewportPresentation: (shellId, enabled) =>
      moduleRef?.enableNativeBrowserShellViewportPresentation?.(shellId, enabled) ?? false,
    acknowledgeViewportPresentation: (shellId, sequence, tabId) =>
      moduleRef?.acknowledgeNativeBrowserShellViewportPresentation?.(shellId, sequence, tabId) ?? false,
    rehost: (shellId, handle) => moduleRef?.rehostNativeBrowserShell?.(shellId, handle) ?? false,
    presentSpace: (sourceId, targetId, direction) =>
      moduleRef?.presentNativeBrowserShellSpace?.(sourceId, targetId, direction) ?? false,
    focusAgentControls: (shellId, tabId) => (
      moduleRef?.focusNativeBrowserShellAgentControls?.(shellId, tabId) ?? false
    ),
    requestSplitMenu: (shellId) => {
      try {
        return moduleRef?.requestNativeBrowserShellSplitMenu?.(shellId) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift split-menu shortcut failed', error)
        return false
      }
    },
    acknowledgeCommand: (shellId, result) => {
      return moduleRef?.acknowledgeNativeBrowserShellCommand(
        shellId,
        JSON.stringify(result),
      ) ?? false
    },
    hide: (shellId) => moduleRef?.hideNativeBrowserShell(shellId) ?? false,
    isOmniboxAvailable: () =>
      typeof moduleRef?.showNativeBrowserShellOmnibox === 'function' &&
      typeof moduleRef?.updateNativeBrowserShellOmnibox === 'function' &&
      typeof moduleRef?.hideNativeBrowserShellOmnibox === 'function',
    showOmnibox: (shellId, request, onInput) => {
      if (!moduleRef?.showNativeBrowserShellOmnibox) {
        return Promise.resolve(FALLBACK_OMNIBOX_RESPONSE)
      }
      return new Promise((resolve) => {
        try {
          const shown = moduleRef.showNativeBrowserShellOmnibox?.(
            shellId,
            request.promptId,
            JSON.stringify(request),
            (resultJson) => resolve(parseNativeOmnibarResponse(resultJson)),
            (eventJson) => {
              onInput(parseNativeOmnibarInputEvent(eventJson, request.promptId))
            },
          ) ?? false
          if (shown) {
            console.log('[browser-shell:native-shell] Swift omnibox shown', JSON.stringify({
              shellId,
              promptId: request.promptId,
            }))
          } else {
            resolve(FALLBACK_OMNIBOX_RESPONSE)
          }
        } catch (error) {
          console.error('[browser-shell] Swift omnibox show failed', error)
          resolve(FALLBACK_OMNIBOX_RESPONSE)
        }
      })
    },
    updateOmnibox: (shellId, request) => {
      try {
        return moduleRef?.updateNativeBrowserShellOmnibox?.(
          shellId,
          request.promptId,
          JSON.stringify(request),
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift omnibox update failed', error)
        return false
      }
    },
    hideOmnibox: (shellId, promptId) => {
      try {
        return moduleRef?.hideNativeBrowserShellOmnibox?.(shellId, promptId) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift omnibox hide failed', error)
        return false
      }
    },
    getPinnedFaviconDiagnosticsForTest: (shellId) => {
      try {
        const json = moduleRef?.getNativeBrowserShellPinnedFaviconDiagnosticsForTest?.(shellId)
        const rows: unknown = json ? JSON.parse(json) : null
        if (!Array.isArray(rows)) return null
        return rows.filter((row) => typeof row?.tabId === 'number'
          && typeof row.hasImage === 'boolean' && typeof row.visible === 'boolean')
      } catch {
        return null
      }
    },
    getOmniboxDiagnosticsForTest: (shellId) => {
      try {
        return parseNativeOmniboxDiagnostics(
          moduleRef?.getNativeBrowserShellOmniboxDiagnosticsForTest?.(shellId),
        )
      } catch {
        return null
      }
    },
    replaceOmniboxTextForTest: (shellId, promptId, value) => {
      try {
        return moduleRef?.replaceNativeBrowserShellOmniboxTextForTest?.(
          shellId,
          promptId,
          value,
        ) ?? false
      } catch {
        return false
      }
    },
    isBookmarkPopoverAvailable: () =>
      typeof moduleRef?.showNativeBrowserShellBookmarkPopover === 'function' &&
      typeof moduleRef?.hideNativeBrowserShellBookmarkPopover === 'function',
    showBookmarkPopover: async (shellId, request) => {
      if (!moduleRef?.showNativeBrowserShellBookmarkPopover) return null
      return await new Promise((resolve) => {
        let settled = false
        const settle = (response: BookmarkPopoverShowResponse | null) => {
          if (settled) return
          settled = true
          resolve(response)
        }
        try {
          const shown = moduleRef.showNativeBrowserShellBookmarkPopover(
            shellId,
            request.promptId,
            JSON.stringify(request),
            (resultJson) => settle(parseBookmarkPopoverResponse(resultJson)),
          )
          if (!shown) settle(null)
        } catch (error) {
          console.error('[browser-shell] Swift bookmark popover show failed', error)
          settle(null)
        }
      })
    },
    hideBookmarkPopover: (shellId, promptId) => {
      try {
        return moduleRef?.hideNativeBrowserShellBookmarkPopover?.(shellId, promptId) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift bookmark popover hide failed', error)
        return false
      }
    },
    isSiteMenuAvailable: () =>
      typeof moduleRef?.showNativeBrowserShellSiteMenu === 'function',
    showSiteMenu: (shellId, request) => {
      try {
        return parseSiteMenuResponse(
          moduleRef?.showNativeBrowserShellSiteMenu?.(
            shellId,
            JSON.stringify(request),
          ),
        )
      } catch (error) {
        console.error('[browser-shell] Swift site menu show failed', error)
        return null
      }
    },
    isPermissionPopoverAvailable: () =>
      typeof moduleRef?.showNativeBrowserShellPermissionPopover === 'function' &&
      typeof moduleRef?.hideNativeBrowserShellPermissionPopover === 'function',
    showPermissionPopover: (shellId, promptId, request) => {
      if (!moduleRef?.showNativeBrowserShellPermissionPopover) return null
      return new Promise((resolve) => {
        let settled = false
        const settle = (decision: PermissionPopoverDecision) => {
          if (settled) return
          settled = true
          resolve(decision)
        }
        try {
          const shown = moduleRef.showNativeBrowserShellPermissionPopover(
            shellId,
            promptId,
            JSON.stringify(request),
            (decision) => {
              settle(
                decision === 'allow' || decision === 'not-now'
                  ? decision
                  : 'dismiss',
              )
            },
          )
          if (!shown) settle('dismiss')
        } catch (error) {
          console.error('[browser-shell] Swift permission popover show failed', error)
          settle('dismiss')
        }
      })
    },
    hidePermissionPopover: (shellId, promptId) => {
      try {
        return moduleRef?.hideNativeBrowserShellPermissionPopover?.(
          shellId,
          promptId,
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift permission popover hide failed', error)
        return false
      }
    },
    isFindInPageAvailable: () =>
      typeof moduleRef?.showNativeBrowserShellFindInPage === 'function'
      && typeof moduleRef?.updateNativeBrowserShellFindInPage === 'function'
      && typeof moduleRef?.hideNativeBrowserShellFindInPage === 'function',
    showFindInPage: (shellId, request, onEvent) => {
      try {
        return moduleRef?.showNativeBrowserShellFindInPage?.(
          shellId,
          request.sessionId,
          JSON.stringify(request),
          (eventJson) => {
            const event = parseFindInPageEvent(eventJson)
            if (event) onEvent(event)
          },
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift find-in-page show failed', error)
        return false
      }
    },
    updateFindInPage: (shellId, request) => {
      try {
        return moduleRef?.updateNativeBrowserShellFindInPage?.(
          shellId,
          request.sessionId,
          JSON.stringify(request),
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift find-in-page update failed', error)
        return false
      }
    },
    hideFindInPage: (shellId, sessionId) => {
      try {
        return moduleRef?.hideNativeBrowserShellFindInPage?.(
          shellId,
          sessionId,
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift find-in-page hide failed', error)
        return false
      }
    },
    isDownloadsPopoverAvailable: () =>
      typeof moduleRef?.showNativeBrowserShellDownloadsPopover === 'function'
      && typeof moduleRef?.updateNativeBrowserShellDownloadsPopover === 'function'
      && typeof moduleRef?.hideNativeBrowserShellDownloadsPopover === 'function'
      && typeof moduleRef?.isNativeBrowserShellDownloadsPopoverVisible === 'function',
    showDownloadsPopover: (shellId, snapshot, onAction) => {
      try {
        return moduleRef?.showNativeBrowserShellDownloadsPopover?.(
          shellId,
          JSON.stringify(snapshot),
          (actionJson) => {
            const action = parseDownloadsAction(actionJson)
            if (action) onAction(action)
          },
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift downloads popover show failed', error)
        return false
      }
    },
    updateDownloadsPopover: (shellId, snapshot) => {
      try {
        return moduleRef?.updateNativeBrowserShellDownloadsPopover?.(
          shellId,
          JSON.stringify(snapshot),
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift downloads popover update failed', error)
        return false
      }
    },
    hideDownloadsPopover: (shellId) => {
      try {
        return moduleRef?.hideNativeBrowserShellDownloadsPopover?.(shellId) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift downloads popover hide failed', error)
        return false
      }
    },
    isDownloadsPopoverVisible: (shellId) => {
      try {
        return moduleRef?.isNativeBrowserShellDownloadsPopoverVisible?.(shellId) ?? false
      } catch {
        return false
      }
    },
    isPasswordSavePromptAvailable: () =>
      typeof moduleRef?.showNativeBrowserShellPasswordSavePrompt === 'function'
      && typeof moduleRef?.hideNativeBrowserShellPasswordSavePrompt === 'function',
    showPasswordSavePrompt: (shellId, promptId, request) => {
      if (!moduleRef?.showNativeBrowserShellPasswordSavePrompt) return null
      let settle: ((decision: PasswordSavePromptDecision) => void) | null = null
      const result = new Promise<PasswordSavePromptDecision>((resolve) => {
        let resolved = false
        settle = (decision) => {
          if (resolved) return
          resolved = true
          resolve(decision)
        }
      })
      try {
        const shown = moduleRef.showNativeBrowserShellPasswordSavePrompt(
          shellId,
          promptId,
          JSON.stringify(request),
          (decision) => settle?.(parsePasswordSavePromptDecision(decision)),
        )
        if (!shown) return null
        return result
      } catch (error) {
        console.error('[browser-shell] Swift password-save prompt show failed', error)
        return null
      }
    },
    hidePasswordSavePrompt: (shellId, promptId) => {
      try {
        return moduleRef?.hideNativeBrowserShellPasswordSavePrompt?.(
          shellId,
          promptId,
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift password-save prompt hide failed', error)
        return false
      }
    },
    isChooserDialogAvailable: () =>
      typeof moduleRef?.showNativeBrowserShellChooserDialog === 'function'
      && typeof moduleRef?.updateNativeBrowserShellChooserDialog === 'function'
      && typeof moduleRef?.hideNativeBrowserShellChooserDialog === 'function',
    showChooserDialog: (shellId, promptId, request) => {
      if (!moduleRef?.showNativeBrowserShellChooserDialog) return null
      let settle: ((response: BrowserShellChooserDialogResponse) => void) | null = null
      const result = new Promise<BrowserShellChooserDialogResponse>((resolve) => {
        let resolved = false
        settle = (response) => {
          if (resolved) return
          resolved = true
          resolve(response)
        }
      })
      try {
        const shown = moduleRef.showNativeBrowserShellChooserDialog(
          shellId,
          promptId,
          JSON.stringify(request),
          (responseJson) => settle?.(parseChooserDialogResponse(responseJson)),
        )
        if (!shown) return null
        return result
      } catch (error) {
        console.error('[browser-shell] Swift chooser dialog show failed', error)
        return null
      }
    },
    updateChooserDialog: (shellId, promptId, request) => {
      try {
        return moduleRef?.updateNativeBrowserShellChooserDialog?.(
          shellId,
          promptId,
          JSON.stringify(request),
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift chooser dialog update failed', error)
        return false
      }
    },
    hideChooserDialog: (shellId, promptId) => {
      try {
        return moduleRef?.hideNativeBrowserShellChooserDialog?.(
          shellId,
          promptId,
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift chooser dialog hide failed', error)
        return false
      }
    },
    isAddProjectDialogAvailable: () =>
      typeof moduleRef?.showNativeBrowserShellAddProjectDialog === 'function'
      && typeof moduleRef?.updateNativeBrowserShellAddProjectDialog === 'function'
      && typeof moduleRef?.hideNativeBrowserShellAddProjectDialog === 'function',
    showAddProjectDialog: (shellId, promptId, request, onEvent) => {
      try {
        return moduleRef?.showNativeBrowserShellAddProjectDialog?.(
          shellId,
          promptId,
          JSON.stringify(request),
          onEvent,
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift add-project dialog show failed', error)
        return false
      }
    },
    updateAddProjectDialog: (shellId, promptId, request) => {
      try {
        return moduleRef?.updateNativeBrowserShellAddProjectDialog?.(
          shellId,
          promptId,
          JSON.stringify(request),
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift add-project dialog update failed', error)
        return false
      }
    },
    hideAddProjectDialog: (shellId, promptId) => {
      try {
        return moduleRef?.hideNativeBrowserShellAddProjectDialog?.(
          shellId,
          promptId,
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift add-project dialog hide failed', error)
        return false
      }
    },
    isTabHoverCardAvailable: () =>
      typeof moduleRef?.showNativeBrowserShellTabHoverCard === 'function' &&
      typeof moduleRef?.updateNativeBrowserShellTabHoverCard === 'function' &&
      typeof moduleRef?.hideNativeBrowserShellTabHoverCard === 'function',
    showTabHoverCard: (shellId, request, handlers) => {
      if (!moduleRef?.showNativeBrowserShellTabHoverCard) return false
      try {
        const shown = moduleRef.showNativeBrowserShellTabHoverCard(
          shellId,
          request.promptId,
          JSON.stringify(request),
          (eventJson) => {
            try {
              const event = JSON.parse(eventJson) as {
                action?: unknown
                anchorRect?: Partial<NonNullable<TabHoverCardButtonEvent['buttonAnchorRect']>> | null
                buttonId?: unknown
              }
              const action = event.action
              const anchorRect = event.anchorRect
              const buttonAnchorRect =
                anchorRect &&
                typeof anchorRect.x === 'number' &&
                typeof anchorRect.y === 'number' &&
                typeof anchorRect.width === 'number' &&
                typeof anchorRect.height === 'number'
                  ? {
                      x: anchorRect.x,
                      y: anchorRect.y,
                      width: anchorRect.width,
                      height: anchorRect.height,
                    }
                  : undefined
              if (
                action === 'button-click' ||
                action === 'button-hover-enter' ||
                action === 'button-hover-leave'
              ) {
                handlers?.onButtonAction?.(
                  typeof event.buttonId === 'string' ? event.buttonId : '',
                  action === 'button-click'
                    ? 'click'
                    : action === 'button-hover-enter'
                      ? 'hover-enter'
                      : 'hover-leave',
                  buttonAnchorRect,
                )
                return
              }
              if (action === 'card-hover-enter') handlers?.onHoverChange?.(true)
              if (action === 'card-hover-leave') handlers?.onHoverChange?.(false)
            } catch {
              // Hover events are advisory; malformed native payloads are ignored.
            }
          },
        )
        if (shown) {
          console.log('[browser-shell:native-shell] Swift tab hover card shown', JSON.stringify({
            shellId,
            promptId: request.promptId,
          }))
        }
        return shown
      } catch (error) {
        console.error('[browser-shell] Swift tab hover card show failed', error)
        return false
      }
    },
    updateTabHoverCard: (shellId, request) => {
      try {
        return moduleRef?.updateNativeBrowserShellTabHoverCard?.(
          shellId,
          request.promptId,
          JSON.stringify(request),
        ) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift tab hover card update failed', error)
        return false
      }
    },
    hideTabHoverCard: (shellId, promptId) => {
      try {
        return moduleRef?.hideNativeBrowserShellTabHoverCard?.(shellId, promptId) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift tab hover card hide failed', error)
        return false
      }
    },
    isProfileMenuAvailable: () =>
      typeof moduleRef?.showNativeBrowserShellProfileMenu === 'function',
    showProfileMenu: (shellId, request) => {
      if (!moduleRef?.showNativeBrowserShellProfileMenu) return null
      try {
        return parseProfileMenuResponse(
          moduleRef.showNativeBrowserShellProfileMenu(
            shellId,
            JSON.stringify(request),
          ),
        )
      } catch (error) {
        console.error('[browser-shell] Swift profile menu show failed', error)
        return null
      }
    },
    isTabSearchAvailable: () =>
      typeof moduleRef?.showNativeBrowserShellTabSearch === 'function'
      && typeof moduleRef?.hideNativeBrowserShellTabSearch === 'function',
    showTabSearch: async (shellId, request, onPreview) => {
      if (!moduleRef?.showNativeBrowserShellTabSearch) return null
      return await new Promise((resolve) => {
        let settled = false
        const settle = (response: TabSearchPopoverShowResponse | null) => {
          if (settled) return
          settled = true
          resolve(response)
        }
        try {
          const shown = moduleRef.showNativeBrowserShellTabSearch(
            shellId,
            request.promptId,
            JSON.stringify(request),
            (resultJson) => settle(parseTabSearchResponse(resultJson)),
            (eventJson) => {
              try {
                const parsed = JSON.parse(eventJson) as { tabId?: unknown }
                onPreview(
                  typeof parsed.tabId === 'number' && Number.isFinite(parsed.tabId)
                    ? parsed.tabId
                    : null,
                )
              } catch {
                onPreview(null)
              }
            },
          )
          if (!shown) settle(null)
        } catch (error) {
          console.error('[browser-shell] Swift tab search show failed', error)
          settle(null)
        }
      })
    },
    hideTabSearch: (shellId, promptId) => {
      try {
        return moduleRef?.hideNativeBrowserShellTabSearch?.(shellId, promptId) ?? false
      } catch (error) {
        console.error('[browser-shell] Swift tab search hide failed', error)
        return false
      }
    },
    isContextMenuAvailable: () =>
      typeof moduleRef?.showNativeBrowserShellContextMenu === 'function',
    showContextMenu: (shellId, request) => {
      if (!moduleRef?.showNativeBrowserShellContextMenu) return null
      try {
        return parseContextMenuResponse(
          moduleRef.showNativeBrowserShellContextMenu(
            shellId,
            JSON.stringify(request),
          ),
        )
      } catch (error) {
        console.error('[browser-shell] Swift tab context menu show failed', error)
        return null
      }
    },
  }
}
