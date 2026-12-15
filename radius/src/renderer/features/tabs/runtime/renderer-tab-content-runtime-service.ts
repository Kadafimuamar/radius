import { closeMainWindowGroupPeers, closeMainWindowTab, closeMainWindowTabs, editMainWindowGroup, getMainWindowClient, isMainOwnedWindow, joinMainWindowGroup, moveMainWindowGroup, navigateMainWindowTab, pinMainWindowTab, setMainWindowTabMuted, setMainWindowTabTitle, ungroupMainWindowTab } from '@renderer/browser-runtime/window-session'
import {
  rendererNativeBrowserShellTabsBridgeStore,
  type NativeBrowserShellTabsBridgeStore,
} from '@renderer/features/native-shell/native-browser-shell-tabs-bridge'
import { createMainWindowGroup } from '@renderer/browser-runtime/window-session'
import type { BrowserShellPersistedNavigationHistory } from '@shared/tabs/tab-session'
import type { BrowserFocusIntent } from '@shared/tabs/browser-focus-intent'
import type { AgentTabsPresentationRuntime } from '../agent-tabs/renderer-agent-tabs-bridge-service'
import {
  rendererAgentTabsBridgeService,
  type RendererAgentTabsBridgeService,
} from '../agent-tabs/renderer-agent-tabs-bridge-service'
import type {
  NativeBrowserShellTabsSource,
  NativeBrowserShellTabsSourceSnapshot,
} from '@renderer/features/native-shell/native-browser-shell-tabs-source'
import {
  rendererProjectCommandService,
  type RendererProjectCommandRuntimeContext,
  type RendererProjectCommandService,
} from './renderer-project-command-service'
import {
  rendererTabProductService,
  type RendererTabProductService,
} from './renderer-tab-product-service'
import {
  RendererTabCloseService,
  rendererTabCloseService,
  type RendererTabCloseRuntimeBinding,
} from './renderer-tab-close-service'
import {
  RendererRecentlyClosedService,
  type RendererRecentlyClosedRuntimeBinding,
} from './renderer-recently-closed-service'
import {
  RendererTabSessionRestoreService,
  type RendererTabSessionRestoreRuntimeBinding,
} from './renderer-tab-session-restore-service'
import {
  RendererTabSplitService,
  type RendererTabSplitRuntimeBinding,
} from './renderer-tab-split-service'
import {
  RendererSidebarTabDragService,
  type RendererSidebarTabDragRuntimeBinding,
} from './renderer-sidebar-tab-drag-service'
import {
  RendererTabTearOutService,
  type RendererTabTearOutRuntimeBinding,
} from './renderer-tab-tear-out-service'
import {
  RendererTabTearOutAdoptionService,
  type RendererTabTearOutAdoptionRuntimeBinding,
} from './renderer-tab-tear-out-adoption-service'
import { metadataWithTabTitleOverride } from '../lib/tab-title-override-metadata'
import type { TabManager, WebContentsHandle, WebContentsObservedState } from './tab-manager'
import type { BrowserState, BrowserTab } from './browser-tab-model'
import {
  rendererBrowserPresentationStore,
  type RendererBrowserPresentationPort,
  type RendererBrowserPresentationStore,
} from './renderer-browser-presentation-store'
import {
  rendererBrowserPresentationService,
  type RendererBrowserPresentationRefreshOptions,
  type RendererBrowserPresentationRuntimeBinding,
  type RendererBrowserPresentationService,
} from './renderer-browser-presentation-service'
import {
  rendererTabSwitcherService,
  type RendererTabSwitcherTransport,
  type RendererTabSwitcherService,
} from './renderer-tab-switcher-service'
import type {
  TabWorkspaceModel,
  WorkspaceContainers,
} from '../workspace/tab-workspace-model'
import { isNewtabUrl, NEWTAB_URL } from '@shared/internal-pages/urls'
import {
  rendererContentViewRegistryService,
  type RendererContentViewRegistryService,
} from '../state/active-contentview-registry'
import {
  RendererActiveContentViewCommandService,
  type RendererActiveContentViewCommandRuntimeBinding,
} from './renderer-active-contentview-command-service'
import type { ActiveGuestFocusMode } from '../lib/active-guest-focus'
import {
  rendererNewtabAttachmentService,
  type RendererNewtabAttachmentService,
} from './renderer-newtab-attachment-service'
import {
  rendererChatPageVisibilityService,
  type RendererChatPageVisibilityService,
} from './renderer-chat-page-visibility-service'
import {
  rendererInternalPageProfileService,
  type RendererInternalPageProfileService,
} from '@renderer/features/profiles/renderer-internal-page-profile-service'
import {
  rendererPendingOpenUrlService,
  type RendererPendingOpenUrlService,
} from './renderer-pending-open-url-service'
import {
  rendererChatTabRoutingService,
  type RendererChatTabRoutingService,
} from './renderer-chat-tab-routing-service'
import {
  rendererChatBrowserStateService,
  type RendererChatBrowserStateService,
} from './renderer-chat-browser-state-service'
import {
  rendererProjectGitDiffLiveTurnService,
  type RendererProjectGitDiffLiveTurnService,
} from './renderer-project-git-diff-live-turn-service'
import {
  rendererProjectGitBridgeService,
  type RendererProjectGitBridgeService,
} from './renderer-project-git-bridge-service'
import {
  rendererProjectGitDiffTabStatsService,
  type RendererProjectGitDiffTabStatsService,
} from './renderer-project-git-diff-tab-stats-service'
import { RendererTabMetadataSyncService } from './renderer-tab-metadata-sync-service'
import { rendererJavaScriptDialogFocusService, type RendererJavaScriptDialogFocusService } from './renderer-javascript-dialog-focus-service'
import {
  rendererTabDisplayMetadataService,
  type RendererTabDisplayMetadataBinding,
  type RendererTabDisplayMetadataService,
} from './renderer-tab-display-metadata-service'
import {
  rendererInternalPageShortcutForwardingService,
  type RendererInternalPageShortcutForwardingService,
} from './renderer-internal-page-shortcut-forwarding-service'
import {
  rendererChatLinkNavigationService,
  type RendererChatLinkNavigationBinding,
  type RendererChatLinkNavigationService,
} from './renderer-chat-link-navigation-service'
import {
  rendererContentFetchService,
  type RendererContentFetchService,
} from '@renderer/features/content-fetch/renderer-content-fetch-service'
import {
  rendererTabSessionPersistenceService,
  type RendererTabSessionPersistenceBinding,
  type RendererTabSessionPersistenceService,
} from './renderer-tab-session-persistence-service'
import {
  rendererTabAutomationService,
  type RendererTabAutomationBinding,
  type RendererTabAutomationService,
} from './renderer-tab-automation-service'
import {
  rendererInternalPageCommandSubscriptionService,
  type RendererInternalPageCommandSubscriptionHandlers,
  type RendererInternalPageCommandSubscriptionService,
} from './renderer-internal-page-command-subscription-service'
import {
  rendererTerminalShortcutService,
  type RendererTerminalShortcutService,
} from './renderer-terminal-shortcut-service'
import {
  rendererSavedProjectGroupSyncService,
  type RendererSavedProjectGroupSyncBinding,
  type RendererSavedProjectGroupSyncService,
} from './renderer-saved-project-group-sync-service'
import {
  rendererNewtabCommandService,
  type RendererNewtabCommandBinding,
  type RendererNewtabCommandService,
} from './renderer-newtab-command-service'
import {
  rendererNewtabFocusService,
  type RendererNewtabFocusService,
} from './renderer-newtab-focus-service'
import {
  rendererNativeTabLayoutReconciliationService,
  type RendererNativeTabLayoutReconciliationBinding,
  type RendererNativeTabLayoutReconciliationService,
} from './renderer-native-tab-layout-reconciliation-service'
import {
  rendererNativeTabMutationAckService,
  type RendererNativeTabMutationAckBinding,
  type RendererNativeTabMutationAckService,
} from './renderer-native-tab-mutation-ack-service'
import {
  rendererNativeTabWindowEventService,
  type RendererAcceptedNativeTabProjection,
  type RendererNativeTabCloseProjectionOptions,
  type RendererNativeTabWindowEventBinding,
  type RendererNativeTabWindowEventService,
} from './renderer-native-tab-window-event-service'
import {
  classifyNativeWindowSnapshot,
  type RendererNativeTabSnapshotAdmission,
  type RendererNativeTabSnapshotAdmissionContext,
  type RendererNativeTabStructuralComparison,
} from './renderer-native-tab-snapshot-policy'
import {
  reconcileNativeTabHandles,
  missingNativeVisibleTabHandleIds,
  type RendererNativeTabHandleReconciliationInput,
  type RendererNativeTabHandleReconciliationResult,
} from './renderer-native-tab-handle-reconciliation'

type RendererTabContentManager = Pick<
  TabManager,
  | 'adopt'
  | 'close'
  | 'foldNativeSnapshotOrder'
  | 'foldNativeSnapshotStates'
  | 'has'
  | 'list'
  | 'move'
  | 'onTabAdded'
  | 'onTabRemoved'
  | 'observedState'
  | 'open'
  | 'removeWithoutDestroy'
  | 'size'
  | 'getSnapshot'
  | 'subscribe'
  | 'updateObservedState'
>

type MetadataCapableWebContents = WebContentsHandle & {
  readonly metadata?: unknown
  setMetadata?: (metadata: unknown) => boolean
  setAudioMuted?: (muted: boolean) => void
  stopMediaCapture?: (options?: { userMedia?: boolean; displayMedia?: boolean }) => boolean
}

type OmniboxFocusCapableWebContents = WebContentsHandle & {
  internalPages?: { send?: (channel: string, payload?: unknown) => void }
}

export interface RendererTabContentOmniboxBinding {
  focusAcceptedNavigation?: (intent: BrowserFocusIntent) => void
  navigate: (
    rawValue: string,
    options?: { tabId?: number | null },
  ) => Promise<string | null>
}

/**
 * Temporary renderer adapter for semantic tab shortcuts whose durable
 * mutations already live in Electron/TabWorkspaceModel. The window-lifetime
 * shortcut coordinator calls these operations without depending on React;
 * this binding can disappear as the remaining focus/presentation work moves
 * into native services.
 */
export interface RendererTabContentShortcutBinding {
  closeActiveTab: () => Promise<boolean>
  focusActiveTabSurface: (focusMode: ActiveGuestFocusMode) => void
  reorderTab: (tabId: number, newIndex: number) => void
  switchToAdjacentTabSlot: (direction: -1 | 1) => void
  switchToTabSlot: (target: number | 'last') => void
}

export interface RendererNativeTabRuntimeStatePort {
  getAcceptedTabRevision: () => number
  noteAcceptedTabRevision: (...revisions: Array<number | null | undefined>) => number
  getAcceptedLayoutRevision: () => number
  noteAcceptedLayoutRevision: (...revisions: Array<number | null | undefined>) => number
  getFoldedSnapshotRevision: () => number
  hasFoldedSnapshot: () => boolean
  noteFoldedSnapshotRevision: (revision: number | null | undefined) => number
  readAcceptedProjection: () => RendererAcceptedNativeTabProjection
  acceptCompleteSnapshot: (
    snapshot: BrowserShellElectronWebContentsCurrentWindowSnapshot,
  ) => RendererAcceptedNativeTabProjection | null
  acceptCreateProjection: (
    ids: readonly number[],
    states: readonly WebContentsObservedState[],
    revision: number,
  ) => RendererAcceptedNativeTabProjection | null
  acceptPromotedOrder: (
    ids: readonly number[],
    revision: number,
    activeTabId?: number | null,
  ) => boolean | null
  acceptCloseProjection: (
    options: RendererNativeTabCloseProjectionOptions,
  ) => RendererAcceptedNativeTabProjection | null
  compareSnapshotToCurrentProjection: (
    snapshot: BrowserShellElectronWebContentsCurrentWindowSnapshot,
  ) => RendererNativeTabStructuralComparison | null
  classifySnapshot: (
    snapshot: BrowserShellElectronWebContentsCurrentWindowSnapshot,
    context: RendererNativeTabSnapshotAdmissionContext,
    currentTabs: readonly BrowserTab[],
  ) => RendererNativeTabSnapshotAdmission | null
  reconcileHandles: (
    input: Omit<RendererNativeTabHandleReconciliationInput, 'isClosing'>,
  ) => RendererNativeTabHandleReconciliationResult | null
  foldAcceptedSnapshot: (
    snapshot: BrowserShellElectronWebContentsCurrentWindowSnapshot,
    activeTabId: number | null,
    containers?: WorkspaceContainers,
  ) => boolean
}

type RendererTabTearOutAdoptionLifecycle = Omit<
  RendererTabTearOutAdoptionRuntimeBinding,
  'markSourceTabsAdopted' | 'tabManager' | 'workspaceModel'
>

export interface RendererTabContentRuntimeBinding {
  agentTabs?: boolean
  automation?: RendererTabAutomationBinding
  browserPresentation?: Omit<
    RendererBrowserPresentationRuntimeBinding,
    'manager' | 'presentation' | 'workspaceModel'
  >
  canCreateTabs: boolean
  chatLinkNavigation?: Omit<RendererChatLinkNavigationBinding, 'source'>
  contentFetch?: boolean
  closeLifecycle: Omit<
    RendererTabCloseRuntimeBinding,
    | 'workspaceModel'
    | 'prepareRecentlyClosed'
    | 'prepareRecentlyClosedGroup'
    | 'recordRecentlyClosed'
    | 'recordRecentlyClosedGroup'
    | 'stashRecentlyClosed'
  >
  recentlyClosed: Omit<RendererRecentlyClosedRuntimeBinding, 'restoreTabSessionSnapshot'>
  nativeLayoutReconciliation?: RendererNativeTabLayoutReconciliationBinding
  nativeTabMutationAck?: RendererNativeTabMutationAckBinding
  nativeTabWindowEvents?: RendererNativeTabWindowEventBinding
  newtabCommands?: Omit<RendererNewtabCommandBinding, 'manager'>
  omnibox?: RendererTabContentOmniboxBinding
  savedProjectGroups?: Omit<
    RendererSavedProjectGroupSyncBinding,
    'source' | 'workspaceModel' | 'getAcceptedNativeGroupIds' | 'subscribeAcceptedNativeGroups'
  >
  sidebarDragLifecycle: Omit<
    RendererSidebarTabDragRuntimeBinding,
    'workspaceModel'
  >
  source: NativeBrowserShellTabsSource
  sourceSnapshot: NativeBrowserShellTabsSourceSnapshot
  tabDisplayMetadata?: RendererTabDisplayMetadataBinding
  tabMetadataSync?: boolean
  tabSessionPersistence?: RendererTabSessionPersistenceBinding
  tabSwitcherTransport?: RendererTabSwitcherTransport
  shortcuts?: RendererTabContentShortcutBinding
  splitLifecycle: Omit<
    RendererTabSplitRuntimeBinding,
    'closeTab' | 'tabManager' | 'workspaceModel'
  >
  tearOutLifecycle: Omit<
    RendererTabTearOutRuntimeBinding,
    'source' | 'tabManager' | 'workspaceModel'
  >
  /** Atomic Electron transfer transport; presentation observes the authority stores. */
  tearOutAdoptionLifecycle: RendererTabTearOutAdoptionLifecycle
  tabSessionRestore: Omit<RendererTabSessionRestoreRuntimeBinding, 'workspaceModel'>
  tabManager: RendererTabContentManager
  workspaceModel: Pick<
    TabWorkspaceModel,
    | 'addTabToGroup'
    | 'adoptCommittedClose'
    | 'activateTab'
    | 'clearAutoLastTabReplacement'
    | 'closeActiveTab'
    | 'closeTabs'
    | 'commitGroupRename'
    | 'commitProjectAttachment'
    | 'createGroup'
    | 'dissolveGroup'
    | 'renameGroup'
    | 'reorderGroup'
    | 'restoreCommittedSnapshot'
    | 'setGroupPinned'
    | 'setTabPinned'
    | 'splitTabs'
    | 'splitWithNewTab'
    | 'ungroupTab'
    | 'unsplitTab'
    | 'getLatest'
    | 'markAutoLastTabReplacement'
    | 'moveTabsToSlot'
    | 'moveSplitTab'
    | 'setSplitSizes'
    | 'createActiveTab'
    | 'foldWorkspaceChange'
    | 'foldNativeCommit'
    | 'publishCoherent'
    | 'subscribe'
  >
}

/** Commit a native title override through the Electron-backed tab handle. */
export function setNativeTabTitleOverride(
  manager: RendererTabContentManager,
  tabId: number,
  title: string | null | undefined,
): boolean | Promise<boolean> {
  if (isMainOwnedWindow()) return setMainWindowTabTitle(tabId, title).catch(error => {
    console.warn('[browser-shell] Main title update rejected', error)
    return false
  })
  const webContents = manager.list().find((candidate) => candidate.id === tabId)
  if (!webContents || webContents.isDestroyed) return false

  const handle = webContents as MetadataCapableWebContents
  let nativeMetadata: unknown
  try {
    nativeMetadata = handle.metadata
  } catch {
    nativeMetadata = undefined
  }
  const currentMetadata = manager.observedState(webContents)?.metadata ?? nativeMetadata
  const nextMetadata = metadataWithTabTitleOverride(currentMetadata, title)
  if (typeof handle.setMetadata !== 'function') {
    console.warn('[browser-shell] cannot rename tab; native tab metadata API is unavailable', { tabId })
    return false
  }

  try {
    if (handle.setMetadata(nextMetadata) === false) return false
  } catch (error) {
    console.warn('[browser-shell] failed to update native tab title metadata', { error, tabId })
    return false
  }

  manager.updateObservedState(webContents, { metadata: nextMetadata })
  return true
}

export function setNativeTabMuted(
  manager: RendererTabContentManager,
  tabId: number,
  muted: boolean,
): boolean | Promise<boolean> {
  if (isMainOwnedWindow()) return setMainWindowTabMuted(tabId, muted).catch(error => {
    console.warn('[browser-shell] Main mute rejected', error)
    return false
  })
  const webContents = manager.list().find((candidate) => candidate.id === tabId)
  if (!webContents || webContents.isDestroyed) return false
  const handle = webContents as MetadataCapableWebContents
  if (typeof handle.setAudioMuted !== 'function') return false
  try {
    handle.setAudioMuted(muted)
    manager.updateObservedState(webContents, { muted })
    return true
  } catch (error) {
    console.warn('[browser-shell] failed to update muted tab state', error)
    return false
  }
}

export function stopNativeTabMediaCapture(
  manager: RendererTabContentManager,
  activeTabId: number | null,
  options?: { tabId?: number | null },
): boolean {
  const targetTabId = typeof options?.tabId === 'number' ? options.tabId : activeTabId
  if (targetTabId === null) return false
  const webContents = manager.list().find((candidate) => candidate.id === targetTabId)
  const handle = webContents as MetadataCapableWebContents | undefined
  if (!handle || handle.isDestroyed || typeof handle.stopMediaCapture !== 'function') return false
  try {
    return Boolean(handle.stopMediaCapture({ userMedia: true, displayMedia: true }))
  } catch (error) {
    console.warn('[browser-shell] failed to stop tab media capture', error)
    return false
  }
}

/**
 * Window-lifetime registry for the current React content-runtime adapter.
 *
 * It owns stable native-shell bridge and product-service identities but never
 * owns tab state. Electron/TabWorkspaceModel remain authoritative; React may
 * temporarily supply command implementations until the content host itself is
 * extracted. Releasing an adapter disables its commands without clearing the
 * AppKit source or tearing down the native shell.
 */
export class RendererTabContentRuntimeService {
  private owner: object | null = null
  private binding: RendererTabContentRuntimeBinding | null = null
  private source: NativeBrowserShellTabsSource | null = null
  private bindingRevision = 0
  private releasing = false
  private pendingBinding: { owner: object; binding: RendererTabContentRuntimeBinding } | null = null

  readonly restoreRecentlyClosedEntry = (
    target?: Parameters<RendererRecentlyClosedService['restoreEntry']>[0],
  ): Promise<boolean> => this.recentlyClosed.restoreEntry(target)

  readonly restoreLastRecentlyClosedEntry = (): Promise<boolean> => (
    this.recentlyClosed.restoreLatestEntry()
  )

  readonly hasRecentlyClosedEntry = (): Promise<boolean> => this.recentlyClosed.hasEntry()

  readonly getRecentlyClosedEntryType = () => this.recentlyClosed.getLatestEntryType()

  readonly closeActiveTabFromShortcut = (): Promise<boolean> => (
    this.binding?.shortcuts?.closeActiveTab() ?? Promise.resolve(false)
  )

  readonly focusActiveTabSurfaceFromShortcut = (
    focusMode: ActiveGuestFocusMode,
  ): boolean => {
    const focusActiveTabSurface = this.binding?.shortcuts?.focusActiveTabSurface
    if (!focusActiveTabSurface) return false
    focusActiveTabSurface(focusMode)
    return true
  }

  readonly reorderTabFromShortcut = (tabId: number, newIndex: number): boolean => {
    const reorderTab = this.binding?.shortcuts?.reorderTab
    if (!reorderTab) return false
    reorderTab(tabId, newIndex)
    return true
  }

  readonly runFocusedContentTerminalShortcut = (
    action: 'new-tab' | 'close-tab',
  ): boolean => this.terminalShortcuts.runFocused(action)

  readonly setTerminalShortcutFocus = (
    tabId: number,
    focused: boolean,
  ): void => {
    this.terminalShortcuts.setFocused(tabId, focused)
  }

  readonly switchToAdjacentTabSlotFromShortcut = (direction: -1 | 1): boolean => {
    const switchToAdjacentTabSlot = this.binding?.shortcuts?.switchToAdjacentTabSlot
    if (!switchToAdjacentTabSlot) return false
    switchToAdjacentTabSlot(direction)
    return true
  }

  readonly switchToTabSlotFromShortcut = (target: number | 'last'): boolean => {
    const switchToTabSlot = this.binding?.shortcuts?.switchToTabSlot
    if (!switchToTabSlot) return false
    switchToTabSlot(target)
    return true
  }

  readonly getOmniboxContentViewElement = (
    tabId: number | null,
  ): ContentViewElement | null => {
    const element = this.contentViews.getActive()
    if (!element || tabId === null) return element
    const boundWebContentsId = element.getBoundWebContentsId?.()
      ?? element.webContents?.id
      ?? null
    return boundWebContentsId === null || boundWebContentsId === tabId
      ? element
      : null
  }

  readonly navigateFromOmnibox = (tabId: number | null, target: string): void => {
    if (tabId === null) return
    const navigate = this.binding?.omnibox?.navigate
    if (!navigate) return
    void navigate(target, { tabId })
  }

  readonly focusAcceptedOmniboxNavigation = (
    intent: BrowserFocusIntent,
  ): void => {
    this.binding?.omnibox?.focusAcceptedNavigation?.(intent)
  }

  readonly buildNewtabCommandHandlers = (
    owner: object,
    webContents: WebContentsHandle,
  ): ReturnType<RendererActiveContentViewCommandRuntimeBinding['buildHandlers']>
    & RendererInternalPageCommandSubscriptionHandlers => (
      this.newtabCommands.buildHandlers(owner, webContents)
    )

  readonly scheduleBlankTabAddressBarFocus = (
    targetTabId: number,
    options?: { immediate?: boolean; traceId?: string },
  ): boolean => this.newtabFocus.schedule(targetTabId, options)

  readonly scheduleAcceptedNewTabAddressBarFocus = (
    targetTabId: number,
    operationId: string | null | undefined,
    traceId: string,
  ): boolean => this.newtabFocus.accept(targetTabId, operationId, traceId)

  readonly cancelActiveAddressBarForTabLifecycle = (reason: string): boolean => (
    this.newtabFocus.cancelActive(reason)
  )

  readonly nativeTabWindowStateForOwner = (
    owner: object,
  ): RendererNativeTabRuntimeStatePort => {
    const windowEvents = this.nativeTabWindowEvents.forOwner(owner)
    return {
      getAcceptedTabRevision: windowEvents.getAcceptedRevision,
      noteAcceptedTabRevision: windowEvents.noteAcceptedRevision,
      getAcceptedLayoutRevision: () => (
        this.currentBinding(owner)
          ? this.nativeLayoutReconciliation.getAcceptedRevision()
          : 0
      ),
      noteAcceptedLayoutRevision: (...revisions) => (
        this.currentBinding(owner)
          ? this.nativeLayoutReconciliation.noteAcceptedRevision(...revisions)
          : 0
      ),
      getFoldedSnapshotRevision: windowEvents.getFoldedSnapshotRevision,
      hasFoldedSnapshot: windowEvents.hasFoldedSnapshot,
      noteFoldedSnapshotRevision: windowEvents.noteFoldedSnapshotRevision,
      readAcceptedProjection: () => {
        const workspace = this.currentBinding(owner)?.workspaceModel.getLatest()
        return windowEvents.readAcceptedProjection({
          ids: workspace?.orderedTabIds ?? [],
          known: Boolean(workspace && (
            workspace.nativeRevision > 0 || workspace.orderedTabIds.length > 0
          )),
          revision: workspace?.nativeRevision ?? 0,
          statesById: (workspace?.statesById ?? new Map()) as ReadonlyMap<
            number,
            WebContentsObservedState
          >,
        })
      },
      acceptCompleteSnapshot: windowEvents.acceptCompleteSnapshot,
      acceptCreateProjection: windowEvents.acceptCreateProjection,
      acceptPromotedOrder: windowEvents.acceptPromotedOrder,
      acceptCloseProjection: windowEvents.acceptCloseProjection,
      compareSnapshotToCurrentProjection: windowEvents.compareSnapshotToCurrentProjection,
      classifySnapshot: (snapshot, context, currentTabs) => {
        const binding = this.currentBinding(owner)
        if (!binding) return null
        const workspace = binding.workspaceModel.getLatest()
        const structuralComparison = windowEvents.compareSnapshotToCurrentProjection(snapshot)
        if (!structuralComparison) return null
        const acceptedProjection = windowEvents.readAcceptedProjection({
          ids: workspace.orderedTabIds,
          known: workspace.nativeRevision > 0 || workspace.orderedTabIds.length > 0,
          revision: workspace.nativeRevision,
          statesById: workspace.statesById as ReadonlyMap<number, WebContentsObservedState>,
        })
        return classifyNativeWindowSnapshot(snapshot, context, {
          acceptedLayoutRevision: Math.max(
            this.nativeLayoutReconciliation.getAcceptedRevision(),
            workspace.nativeLayoutRevision,
          ),
          acceptedProjection,
          acceptedTabRevision: Math.max(
            windowEvents.getAcceptedRevision(),
            workspace.nativeRevision,
          ),
          currentTabs,
          foldedSnapshotRevision: windowEvents.getFoldedSnapshotRevision(),
          hasFoldedSnapshot: windowEvents.hasFoldedSnapshot(),
          structuralComparison,
          workspaceNativeRevision: workspace.nativeRevision,
          missingVisibleHandleIds: missingNativeVisibleTabHandleIds(binding.tabManager.list(), snapshot),
        })
      },
      reconcileHandles: (input) => {
        const binding = this.currentBinding(owner)
        if (!binding) return null
        return reconcileNativeTabHandles(binding.tabManager, {
          ...input,
          isClosing: this.tabClose.isClosing,
        })
      },
      foldAcceptedSnapshot: (snapshot, activeTabId, containers = {}) => {
        const binding = this.currentBinding(owner)
        if (!binding || !windowEvents.acceptCompleteSnapshot(snapshot)) return false
        windowEvents.noteAcceptedRevision(snapshot.revision)
        this.nativeLayoutReconciliation.noteAcceptedRevision(snapshot.layoutRevision)
        windowEvents.noteFoldedSnapshotRevision(snapshot.revision)
        binding.workspaceModel.foldNativeCommit({
          revision: snapshot.revision,
          layoutRevision: snapshot.layoutRevision,
          ids: snapshot.ids,
          statesById: new Map(snapshot.states.map((state) => [state.id, state])),
          activeTabId,
        }, containers)
        return true
      },
    }
  }

  readonly browserPresentationForOwner = (
    owner: object,
    initial: BrowserState,
  ): RendererBrowserPresentationPort => this.browserPresentation.forOwner(owner, initial)

  readonly refreshBrowserPresentation = (
    owner: object,
    overrides: Partial<Pick<BrowserTab, 'loading' | 'canGoBack' | 'canGoForward'>> = {},
    activeTabIdOverride?: number | null,
    options: RendererBrowserPresentationRefreshOptions = {},
  ) => this.browserPresentationRuntime.refresh(
    owner,
    overrides,
    activeTabIdOverride,
    options,
  )

  readonly scheduleBrowserPresentationRefresh = (
    owner: object,
    delayMs: number,
    options: RendererBrowserPresentationRefreshOptions,
  ) => this.browserPresentationRuntime.schedule(owner, delayMs, options)

  readonly getBrowserNavigationHistory = (
    owner: object,
    tabId: number,
  ) => this.browserPresentationRuntime.getNavigationHistory(owner, tabId)

  readonly setBrowserNavigationHistory = (
    owner: object,
    tabId: number,
    snapshot: BrowserShellPersistedNavigationHistory | undefined,
  ) => this.browserPresentationRuntime.setNavigationHistory(owner, tabId, snapshot)

  readonly getTabSwitcherHighlightedTabId = () => (
    this.tabSwitcher.getHighlightedTabId()
  )

  readonly subscribeTabSwitcherHighlightedTabId = (listener: () => void) => (
    this.tabSwitcher.subscribeHighlightedTabId(listener)
  )

  readonly focusChatFromOmnibox = (tabId: number | null): void => {
    if (tabId === null || !this.owner) return
    const owner = this.owner
    const target = this.targetWebContents(owner, tabId) as
      | OmniboxFocusCapableWebContents
      | null
    if (!target) return
    if (isNewtabUrl(target.url)) {
      target.internalPages?.send?.('newtab:focus-input')
      return
    }

    this.navigateFromOmnibox(tabId, NEWTAB_URL)
    globalThis.setTimeout(() => {
      if (this.owner !== owner) return
      const current = this.targetWebContents(owner, tabId) as
        | OmniboxFocusCapableWebContents
        | null
      current?.internalPages?.send?.('newtab:focus-input')
    }, 120)
  }

  readonly adoptStartupTabSession = (
    ...args: Parameters<RendererTabSessionRestoreService['adoptPrecreated']>
  ) => this.tabSessionRestore.adoptPrecreated(...args)

  readonly bootstrapEmptyTabSession = (
    ...args: Parameters<RendererTabSessionRestoreService['bootstrapEmptyWindow']>
  ) => this.tabSessionRestore.bootstrapEmptyWindow(...args)

  readonly splitTabWithTab = (...args: Parameters<RendererTabSplitService['splitTabWithTab']>) => (
    this.tabSplit.splitTabWithTab(...args)
  )

  readonly splitTabWithNewTab = (
    ...args: Parameters<RendererTabSplitService['splitTabWithNewTab']>
  ) => this.tabSplit.splitTabWithNewTab(...args)

  readonly splitTabWithUrl = (...args: Parameters<RendererTabSplitService['splitTabWithUrl']>) => (
    this.tabSplit.splitTabWithUrl(...args)
  )

  readonly separateTabFromSplit = (
    ...args: Parameters<RendererTabSplitService['separateTabFromSplit']>
  ) => this.tabSplit.separateTabFromSplit(...args)

  readonly moveSplitTab = (...args: Parameters<RendererTabSplitService['moveSplitTab']>) => (
    this.tabSplit.moveSplitTab(...args)
  )

  readonly closeSplitCell = (...args: Parameters<RendererTabSplitService['closeSplitCell']>) => (
    this.tabSplit.closeSplitCell(...args)
  )

  readonly requestCloseSplitCell = (...args: Parameters<RendererTabSplitService['requestCloseSplitCell']>) => (
    this.tabSplit.requestCloseSplitCell(...args)
  )

  readonly focusAdjacentSplitPane = (...args: Parameters<RendererTabSplitService['focusAdjacentSplitPane']>) => (
    this.tabSplit.focusAdjacentSplitPane(...args)
  )

  readonly focusSplitCell = (...args: Parameters<RendererTabSplitService['focusSplitCell']>) => (
    this.tabSplit.focusSplitCell(...args)
  )

  readonly setSplitSizes = (...args: Parameters<RendererTabSplitService['setSplitSizes']>) => (
    this.tabSplit.setSplitSizes(...args)
  )

  readonly moveTabToSidebarSlot = (
    ...args: Parameters<RendererSidebarTabDragService['moveTabToSidebarSlot']>
  ) => this.sidebarDrag.moveTabToSidebarSlot(...args)

  readonly quarantineSidebarDragSnapshot = (
    snapshot: BrowserShellElectronWebContentsCurrentWindowSnapshot,
  ): boolean => this.sidebarDrag.quarantineNativeSnapshot(snapshot)

  readonly beginTabTearOutPreview = (
    ...args: Parameters<RendererTabTearOutService['beginTabTearOutPreview']>
  ) => this.tabTearOut.beginTabTearOutPreview(...args)

  readonly beginTabGroupTearOutPreview = (
    ...args: Parameters<RendererTabTearOutService['beginTabGroupTearOutPreview']>
  ) => this.tabTearOut.beginTabGroupTearOutPreview(...args)

  readonly updateTabTearOutPreview = (
    ...args: Parameters<RendererTabTearOutService['updateTabTearOutPreview']>
  ) => this.tabTearOut.updateTabTearOutPreview(...args)

  readonly beginTabTearOutLift = (
    ...args: Parameters<RendererTabTearOutService['beginTabTearOutLift']>
  ) => this.tabTearOut.beginTabTearOutLift(...args)

  readonly returnTabTearOutToDockedReplica = (
    ...args: Parameters<RendererTabTearOutService['returnTabTearOutToDockedReplica']>
  ) => this.tabTearOut.returnTabTearOutToDockedReplica(...args)

  readonly cancelTabTearOutPreview = (
    ...args: Parameters<RendererTabTearOutService['cancelTabTearOutPreview']>
  ) => this.tabTearOut.cancelTabTearOutPreview(...args)

  readonly moveToSpace = (
    ...args: Parameters<RendererTabTearOutService['moveToSpace']>
  ) => this.tabTearOut.moveToSpace(...args)

  readonly commitTabTearOut = (
    ...args: Parameters<RendererTabTearOutService['commitTabTearOut']>
  ) => this.tabTearOut.commitTabTearOut(...args)

  readonly commitTabGroupTearOut = (
    ...args: Parameters<RendererTabTearOutService['commitTabGroupTearOut']>
  ) => this.tabTearOut.commitTabGroupTearOut(...args)

  readonly isTearOutSourceClosePending = () => this.tabTearOut.isSourceClosePending()

  readonly getTearOutInFlightTabIds = () => this.tabTearOut.getInFlightTabIds()

  readonly markTearOutTabsAdopted = (tabIds: readonly number[]) => {
    this.tabTearOut.markTabsAdopted(tabIds)
  }

  readonly resetTearOutSourceWindowState = () => {
    this.tabTearOut.resetSourceWindowState()
  }

  constructor(
    private readonly bridge: Pick<NativeBrowserShellTabsBridgeStore, 'publish'> =
      rendererNativeBrowserShellTabsBridgeStore,
    private readonly projectCommands: Pick<RendererProjectCommandService, 'bind' | 'clear'> =
      rendererProjectCommandService,
    private readonly tabProduct: Pick<RendererTabProductService, 'bindRuntime' | 'releaseRuntime'> =
      rendererTabProductService,
    private readonly tabClose: Pick<
      RendererTabCloseService,
      | 'bind'
      | 'closeTab'
      | 'requestCloseTab'
      | 'closeOtherTabs'
      | 'closeTabs'
      | 'closeTabsOutsideGroup'
      | 'closeTabsToRight'
      | 'closeTabsToRightOfGroup'
      | 'deleteTabGroup'
      | 'isClosing'
      | 'release'
    > = new RendererTabCloseService(),
    private readonly recentlyClosed = new RendererRecentlyClosedService(),
    private readonly tabSessionRestore: Pick<
      RendererTabSessionRestoreService,
      'adoptPrecreated' | 'bind' | 'bootstrapEmptyWindow' | 'release' | 'restore'
    > = new RendererTabSessionRestoreService(),
    private readonly tabSplit: Pick<
      RendererTabSplitService,
      | 'bind'
      | 'closeSplitCell'
      | 'requestCloseSplitCell'
      | 'focusAdjacentSplitPane'
      | 'focusSplitCell'
      | 'moveSplitTab'
      | 'release'
      | 'separateTabFromSplit'
      | 'setSplitSizes'
      | 'splitTabWithNewTab'
      | 'splitTabWithTab'
      | 'splitTabWithUrl'
    > = new RendererTabSplitService(),
    private readonly sidebarDrag: Pick<
      RendererSidebarTabDragService,
      'bind' | 'moveTabToSidebarSlot' | 'quarantineNativeSnapshot' | 'release'
    > = new RendererSidebarTabDragService(),
    private readonly tabTearOut: Pick<
      RendererTabTearOutService,
      | 'beginTabGroupTearOutPreview'
      | 'beginTabTearOutLift'
      | 'beginTabTearOutPreview'
      | 'bind'
      | 'cancelTabTearOutPreview'
      | 'commitTabGroupTearOut'
      | 'commitTabTearOut'
      | 'moveToSpace'
      | 'getInFlightTabIds'
      | 'isSourceClosePending'
      | 'markTabsAdopted'
      | 'release'
      | 'resetSourceWindowState'
      | 'returnTabTearOutToDockedReplica'
      | 'updateTabTearOutPreview'
    > = new RendererTabTearOutService(),
    private readonly tabTearOutAdoption: Pick<
      RendererTabTearOutAdoptionService,
      'bind' | 'release'
    > = new RendererTabTearOutAdoptionService(),
    private readonly contentViews: Pick<
      RendererContentViewRegistryService,
      'forOwner' | 'getActive' | 'release'
    > = rendererContentViewRegistryService,
    private readonly activeContentViewCommands: Pick<
      RendererActiveContentViewCommandService,
      'bind' | 'release'
    > = new RendererActiveContentViewCommandService(contentViews),
    private readonly newtabAttachments: Pick<
      RendererNewtabAttachmentService,
      'bind' | 'release'
    > = rendererNewtabAttachmentService,
    private readonly chatPageVisibility: Pick<
      RendererChatPageVisibilityService,
      'bind' | 'release'
    > = rendererChatPageVisibilityService,
    private readonly internalPageProfiles: Pick<
      RendererInternalPageProfileService,
      'bind' | 'release'
    > = rendererInternalPageProfileService,
    private readonly pendingOpenUrls: Pick<
      RendererPendingOpenUrlService,
      'bind' | 'release'
    > = rendererPendingOpenUrlService,
    private readonly chatTabRouting: Pick<
      RendererChatTabRoutingService,
      'bind' | 'release'
    > = rendererChatTabRoutingService,
    private readonly chatBrowserState: Pick<
      RendererChatBrowserStateService,
      'bind' | 'release'
    > = rendererChatBrowserStateService,
    private readonly chatLinkNavigation: Pick<
      RendererChatLinkNavigationService,
      'bind' | 'release'
    > = rendererChatLinkNavigationService,
    private readonly projectGitDiffLiveTurn: Pick<
      RendererProjectGitDiffLiveTurnService,
      'bind' | 'release'
    > = rendererProjectGitDiffLiveTurnService,
    private readonly projectGitBridge: Pick<
      RendererProjectGitBridgeService,
      'bind' | 'release'
    > = rendererProjectGitBridgeService,
    private readonly projectGitDiffTabStats: Pick<
      RendererProjectGitDiffTabStatsService,
      'bind' | 'release'
    > = rendererProjectGitDiffTabStatsService,
    private readonly agentTabsBridge: Pick<
      RendererAgentTabsBridgeService,
      'bind' | 'release'
    > = rendererAgentTabsBridgeService,
    private readonly tabMetadataSync: Pick<
      RendererTabMetadataSyncService,
      'bind' | 'release'
    > = new RendererTabMetadataSyncService({ isClosing: tabClose.isClosing }),
    private readonly tabDisplayMetadata: Pick<
      RendererTabDisplayMetadataService,
      'bind' | 'release'
    > = rendererTabDisplayMetadataService,
    private readonly internalPageShortcutForwarding: Pick<
      RendererInternalPageShortcutForwardingService,
      'bind' | 'release'
    > = rendererInternalPageShortcutForwardingService,
    private readonly contentFetch: Pick<
      RendererContentFetchService,
      'bind' | 'release'
    > = rendererContentFetchService,
    private readonly tabSessionPersistence: Pick<
      RendererTabSessionPersistenceService,
      'bind' | 'release'
    > = rendererTabSessionPersistenceService,
    private readonly automation: Pick<
      RendererTabAutomationService,
      'bind' | 'release'
    > = rendererTabAutomationService,
    private readonly internalPageCommandSubscriptions: Pick<
      RendererInternalPageCommandSubscriptionService,
      'bind' | 'release'
    > = rendererInternalPageCommandSubscriptionService,
    private readonly terminalShortcuts: Pick<
      RendererTerminalShortcutService,
      'bind' | 'release' | 'runFocused' | 'setFocused'
    > = rendererTerminalShortcutService,
    private readonly savedProjectGroups: Pick<
      RendererSavedProjectGroupSyncService,
      'bind' | 'release'
    > = rendererSavedProjectGroupSyncService,
    private readonly newtabCommands: Pick<
      RendererNewtabCommandService,
      'bind' | 'buildHandlers' | 'release'
    > = rendererNewtabCommandService,
    private readonly newtabFocus: Pick<
      RendererNewtabFocusService,
      'accept' | 'bind' | 'cancelActive' | 'release' | 'schedule'
    > = rendererNewtabFocusService,
    private readonly nativeLayoutReconciliation: Pick<
      RendererNativeTabLayoutReconciliationService,
      'bind' | 'getAcceptedRevision' | 'noteAcceptedRevision' | 'release'
    > = rendererNativeTabLayoutReconciliationService,
    private readonly nativeTabMutationAck: Pick<
      RendererNativeTabMutationAckService,
      'bind' | 'release'
    > = rendererNativeTabMutationAckService,
    private readonly nativeTabWindowEvents: Pick<
      RendererNativeTabWindowEventService,
      'bind' | 'forOwner' | 'release'
    > = rendererNativeTabWindowEventService,
    private readonly browserPresentation: Pick<
      RendererBrowserPresentationStore,
      'activate' | 'forOwner' | 'release'
    > = rendererBrowserPresentationStore,
    private readonly browserPresentationRuntime: Pick<
      RendererBrowserPresentationService,
      | 'bind'
      | 'getNavigationHistory'
      | 'refresh'
      | 'release'
      | 'schedule'
      | 'setNavigationHistory'
    > = rendererBrowserPresentationService,
    private readonly tabSwitcher: Pick<
      RendererTabSwitcherService,
      | 'bind'
      | 'getHighlightedTabId'
      | 'release'
      | 'subscribeHighlightedTabId'
    > = rendererTabSwitcherService,
    private readonly javaScriptDialogFocus: Pick<RendererJavaScriptDialogFocusService, 'bind' | 'release'> = rendererJavaScriptDialogFocusService,
  ) {}

  update(owner: object, binding: RendererTabContentRuntimeBinding): void {
    const revision = ++this.bindingRevision
    if (this.releasing) {
      // Finish retiring every old service before installing a replacement.
      // This is same-stack ordering, not a timer or an input delay.
      this.pendingBinding = { owner, binding }
      return
    }
    if (this.owner && (this.owner !== owner || this.source !== binding.source)) {
      this.releaseServices()
      if (this.bindingRevision !== revision) return
    }
    this.owner = owner
    this.binding = binding
    this.source = binding.source
    this.browserPresentation.activate(owner)
    if (binding.newtabCommands) {
      this.newtabCommands.bind(owner, {
        ...binding.newtabCommands,
        manager: binding.tabManager,
      })
      const buildHandlers = (webContents: WebContentsHandle) => (
        this.newtabCommands.buildHandlers(owner, webContents)
      )
      this.activeContentViewCommands.bind(owner, {
        buildHandlers,
        getActiveTabId: () => (
          this.currentBinding(owner)?.source.getSnapshot().activeTabId ?? null
        ),
        getWebContentsById: (tabId) => this.getWebContentsById(owner, tabId),
      })
      this.internalPageCommandSubscriptions.bind(owner, {
        buildHandlers,
        manager: binding.tabManager,
        source: binding.source,
      })
    } else {
      this.newtabCommands.release(owner)
      this.activeContentViewCommands.release(owner)
      this.internalPageCommandSubscriptions.release(owner)
    }
    this.tabSessionRestore.bind(owner, {
      ...binding.tabSessionRestore,
      workspaceModel: binding.workspaceModel,
    })
    this.tabSplit.bind(owner, {
      ...binding.splitLifecycle,
      closeTab: (tabId, expectedLayoutRevision) => this.tabClose.requestCloseTab(tabId, {
        causeLabel: 'runtime.close-split-cell',
        expectedLayoutRevision,
      }),
      tabManager: binding.tabManager,
      workspaceModel: binding.workspaceModel,
    })
    this.sidebarDrag.bind(owner, {
      ...binding.sidebarDragLifecycle,
      workspaceModel: binding.workspaceModel,
    })
    this.tabTearOut.bind(owner, {
      ...binding.tearOutLifecycle,
      source: binding.source,
      tabManager: binding.tabManager,
      workspaceModel: binding.workspaceModel,
    })
    this.tabTearOutAdoption.bind(owner, {
      ...binding.tearOutAdoptionLifecycle,
      markSourceTabsAdopted: (tabIds) => this.tabTearOut.markTabsAdopted(tabIds),
      tabManager: binding.tabManager,
      workspaceModel: binding.workspaceModel,
    })
    this.recentlyClosed.bind(owner, {
      ...binding.recentlyClosed,
      restoreTabSessionSnapshot: async (snapshot) => (
        (await this.tabSessionRestore.restore(snapshot))?.restoredTabIds ?? []
      ),
    })
    this.tabClose.bind(owner, {
      ...binding.closeLifecycle,
      prepareRecentlyClosed: this.recentlyClosed.prepareTab,
      prepareRecentlyClosedGroup: this.recentlyClosed.prepareGroup,
      recordRecentlyClosed: this.recentlyClosed.recordTab,
      recordRecentlyClosedGroup: this.recentlyClosed.recordGroup,
      stashRecentlyClosed: this.recentlyClosed.stash,
      workspaceModel: binding.workspaceModel,
    })
    binding.source.bind(owner, this.nativeSourceSnapshot(owner, binding.sourceSnapshot))
    this.bridge.publish({ source: binding.source })
    if (binding.tabSwitcherTransport) {
      this.tabSwitcher.bind(owner, {
        getContentViewElement: this.contentViews.getActive,
        source: binding.source,
        transport: binding.tabSwitcherTransport,
      })
    } else {
      this.tabSwitcher.release(owner)
    }
    if (binding.browserPresentation) {
      this.browserPresentationRuntime.bind(owner, {
        ...binding.browserPresentation,
        manager: binding.tabManager,
        presentation: this.browserPresentation.forOwner(owner),
        workspaceModel: binding.workspaceModel,
      })
    } else {
      this.browserPresentationRuntime.release(owner)
    }
    this.newtabFocus.bind(owner, binding.source)
    if (binding.nativeLayoutReconciliation) {
      this.nativeLayoutReconciliation.bind(owner, binding.nativeLayoutReconciliation)
    } else {
      this.nativeLayoutReconciliation.release(owner)
    }
    if (binding.nativeTabMutationAck) {
      this.nativeTabMutationAck.bind(owner, binding.nativeTabMutationAck)
    } else {
      this.nativeTabMutationAck.release(owner)
    }
    if (binding.nativeTabWindowEvents) {
      this.nativeTabWindowEvents.bind(owner, binding.nativeTabWindowEvents)
    } else {
      this.nativeTabWindowEvents.release(owner)
    }
    this.terminalShortcuts.bind(owner, binding.source)
    if (binding.agentTabs) {
      this.agentTabsBridge.bind(owner, this.agentTabsPresentation(owner))
    } else {
      this.agentTabsBridge.release(owner)
    }
    if (binding.automation) {
      this.automation.bind(owner, {
        ...binding.automation,
        moveToSpace: (target, spaceId, expectedRevision) => this.tabTearOut.moveToSpace(
          target, spaceId, { x: 0, y: 0 }, { x: 0, y: 0, width: 1, height: 1 },
          expectedRevision,
        ),
      })
    } else {
      this.automation.release(owner)
    }
    if (binding.savedProjectGroups) {
      this.savedProjectGroups.bind(owner, {
        ...binding.savedProjectGroups,
        getAcceptedNativeGroupIds: this.nativeTabWindowEvents.forOwner(owner).getAcceptedNativeGroupIds,
        subscribeAcceptedNativeGroups: this.nativeTabWindowEvents.forOwner(owner).subscribeAcceptedNativeGroups,
        source: binding.source,
        workspaceModel: binding.workspaceModel,
      })
    } else {
      this.savedProjectGroups.release(owner)
    }
    this.projectCommands.bind(owner, () => this.projectCommandContext(owner))
    this.newtabAttachments.bind(owner, binding.source)
    this.chatPageVisibility.bind(owner, binding.source)
    this.internalPageProfiles.bind(owner, binding.source)
    this.pendingOpenUrls.bind(owner, binding.source)
    this.chatTabRouting.bind(owner, binding.source)
    this.chatBrowserState.bind(owner, binding.source)
    this.projectGitDiffLiveTurn.bind(owner, binding.source)
    this.projectGitBridge.bind(owner, binding.source)
    this.projectGitDiffTabStats.bind(owner, binding.source)
    this.javaScriptDialogFocus.bind(owner, binding.source)
    this.internalPageShortcutForwarding.bind(owner, binding.source)
    if (binding.contentFetch) {
      this.contentFetch.bind(owner, binding.source)
    } else {
      this.contentFetch.release(owner)
    }
    if (binding.tabDisplayMetadata) {
      this.tabDisplayMetadata.bind(owner, binding.source, binding.tabDisplayMetadata)
    } else {
      this.tabDisplayMetadata.release(owner)
    }
    if (binding.tabMetadataSync) {
      this.tabMetadataSync.bind(owner, binding.source, binding.tabManager, {
        getTabChatRestoreMetadata: binding.tabSessionPersistence?.getTabChatRestoreMetadata,
      })
    } else {
      this.tabMetadataSync.release(owner)
    }
    if (binding.tabSessionPersistence) {
      this.tabSessionPersistence.bind(
        owner,
        binding.source,
        binding.tabSessionPersistence,
      )
    } else {
      this.tabSessionPersistence.release(owner)
    }
    if (binding.chatLinkNavigation) {
      this.chatLinkNavigation.bind(owner, {
        ...binding.chatLinkNavigation,
        source: binding.source,
      })
    } else {
      this.chatLinkNavigation.release(owner)
    }
    this.tabProduct.bindRuntime(owner, {
      getTab: (tabId) => this.currentBinding(owner)?.source
        .getSnapshot()
        .tabs.find((tab) => tab.tabId === tabId) ?? null,
      setNativeTitleOverride: (tabId, title) => (
        this.setNativeTitleOverride(owner, tabId, title)
      ),
    })
  }

  release(owner: object): boolean {
    if (this.releasing) {
      if (this.pendingBinding?.owner !== owner) return false
      this.pendingBinding = null
      this.bindingRevision++
      return true
    }
    if (this.owner !== owner) return false
    this.bindingRevision++
    this.releaseServices()
    return true
  }

  private releaseServices(): void {
    const owner = this.owner
    if (!owner) return
    const source = this.source
    this.owner = null
    this.binding = null
    this.source = null
    this.releasing = true
    let failed = false, failure: unknown
    const run = (cleanup: () => unknown) => {
      try { cleanup() } catch (error) {
        if (!failed) { failed = true; failure = error }
      }
    }
    // Preserve teardown order, but never let one external cleanup strand the
    // later subscriptions, timers, command adapters or view references.
    for (const service of [
      this.activeContentViewCommands, this.internalPageCommandSubscriptions,
      this.newtabCommands, this.newtabFocus, this.nativeLayoutReconciliation,
      this.nativeTabMutationAck, this.nativeTabWindowEvents,
      this.browserPresentationRuntime, this.browserPresentation, this.tabSwitcher,
      this.terminalShortcuts, source, this.tabClose, this.recentlyClosed,
      this.tabSessionRestore, this.tabSplit, this.sidebarDrag, this.tabTearOut,
      this.tabTearOutAdoption, this.newtabAttachments, this.chatPageVisibility,
      this.internalPageProfiles, this.pendingOpenUrls, this.chatTabRouting,
      this.chatBrowserState, this.chatLinkNavigation, this.projectGitDiffLiveTurn,
      this.projectGitBridge, this.projectGitDiffTabStats, this.agentTabsBridge,
      this.automation, this.savedProjectGroups, this.tabMetadataSync,
      this.tabSessionPersistence, this.javaScriptDialogFocus,
      this.internalPageShortcutForwarding, this.contentFetch, this.tabDisplayMetadata,
    ]) if (service) run(() => service.release(owner))
    run(() => this.projectCommands.clear(owner))
    run(() => this.tabProduct.releaseRuntime(owner))
    run(() => this.contentViews.release(owner))
    this.releasing = false
    const pending = this.pendingBinding
    this.pendingBinding = null
    if (pending) run(() => this.update(pending.owner, pending.binding))
    if (failed) throw failure
  }

  private currentBinding(owner: object): RendererTabContentRuntimeBinding | null {
    return this.owner === owner ? this.binding : null
  }

  private agentTabsPresentation(owner: object): AgentTabsPresentationRuntime {
    const currentBinding = () => this.currentBinding(owner)
    return {
      get browser() {
        return { tabs: currentBinding()?.source.getSnapshot().tabs ?? [] }
      },
      switchTab: (tabId) => (
        currentBinding()?.source.getSnapshot().setActiveTab(tabId)
        ?? Promise.resolve()
      ),
    }
  }

  private nativeSourceSnapshot(
    owner: object,
    snapshot: NativeBrowserShellTabsSourceSnapshot,
  ): NativeBrowserShellTabsSourceSnapshot {
    return {
      ...snapshot,
      loadAddress: (value, options) => this.currentBinding(owner)
        ? snapshot.loadAddress(value, options) : Promise.resolve(null),
      addTabToGroup: (tabId, groupId, tabIndex, options) => {
        if (isMainOwnedWindow()) {
          if (this.currentBinding(owner)) return joinMainWindowGroup(tabId, groupId, tabIndex, options).then(() => {})
          return
        }
        this.currentBinding(owner)?.workspaceModel.addTabToGroup(
          tabId,
          groupId,
          tabIndex,
          options,
        )
        return undefined
      },
      beginTabTearOutPreview: (...args) => this.currentBinding(owner)
        ? this.tabTearOut.beginTabTearOutPreview(...args)
        : Promise.resolve(null),
      cancelTabTearOutPreview: (...args) => this.currentBinding(owner)
        ? this.tabTearOut.cancelTabTearOutPreview(...args)
        : Promise.resolve(),
      commitTabTearOut: (...args) => this.currentBinding(owner)
        ? this.tabTearOut.commitTabTearOut(...args)
        : Promise.resolve(),
      createGroupWithTab: (tabId, options) => (
        this.createGroupWithTab(owner, tabId, options)
      ),
      closeOtherTabs: (tabId) => this.closeOtherTabs(owner, tabId),
      closeTabs: (tabIds, options) => this.closeTabs(owner, tabIds, options),
      closeTabsOutsideGroup: (groupTabIds) => (
        this.closeTabsOutsideGroup(owner, groupTabIds)
      ),
      closeTabsToRight: (tabId) => this.closeTabsToRight(owner, tabId),
      closeTabsToRightOfGroup: (groupTabIds) => (
        this.closeTabsToRightOfGroup(owner, groupTabIds)
      ),
      deleteTabGroup: (groupId) => {
        void this.deleteTabGroup(owner, groupId)
      },
      removeTab: (tabId) => this.requestCloseTab(owner, tabId),
      getWebContentsById: (tabId) => this.getWebContentsById(owner, tabId),
      focusAdjacentSplitPane: (direction) => this.currentBinding(owner)
        ? this.tabSplit.focusAdjacentSplitPane(direction)
        : Promise.resolve(),
      focusSplitCell: (cellId) => this.currentBinding(owner)
        ? this.tabSplit.focusSplitCell(cellId)
        : Promise.resolve(),
      closeSplitCell: (cellId) => this.currentBinding(owner)
        ? this.tabSplit.requestCloseSplitCell(cellId)
        : Promise.resolve({ closed: false, reason: 'runtime-unbound' }),
      setSplitSizes: (splitId, sizes) => this.currentBinding(owner)
        ? this.tabSplit.setSplitSizes(splitId, sizes)
        : null,
      goBack: (options) => this.goBack(owner, options?.tabId),
      goForward: (options) => this.goForward(owner, options?.tabId),
      reload: (options) => this.reload(owner, options),
      restoreLastRecentlyClosedEntry: () => this.currentBinding(owner)
        ? this.recentlyClosed.restoreLatestEntry()
        : Promise.resolve(false),
      restoreRecentlyClosedEntry: (target) => this.currentBinding(owner)
        ? this.recentlyClosed.restoreEntry(target)
        : Promise.resolve(false),
      reorderTabGroup: (groupId, newIndex, options) => {
        if (!this.currentBinding(owner)) return
        if (isMainOwnedWindow()) {
          void moveMainWindowGroup(groupId, newIndex, options)
            .catch(error => console.error('[main-tab-groups] Move rejected', error))
          return
        }
        this.currentBinding(owner)?.workspaceModel.reorderGroup(groupId, newIndex, options)
      },
      setTabGroupPinned: (groupId, pinned) => {
        if (!this.currentBinding(owner)) return
        if (isMainOwnedWindow()) {
          void editMainWindowGroup(groupId, { command: 'set-pinned', pinned })
            .catch(error => console.error('[main-tab-groups] Pin rejected', error))
          return
        }
        this.currentBinding(owner)?.workspaceModel.setGroupPinned(groupId, pinned)
      },
      setTabPinned: (tabId, pinned, options) => {
        const binding = this.currentBinding(owner)
        if (!binding) return
        if (isMainOwnedWindow()) {
          return pinMainWindowTab(tabId, pinned, options).then(() => true, error => {
            console.error('[main-tab-groups] Pin rejected', error)
            return false
          })
        }
        binding.workspaceModel.setTabPinned(tabId, pinned, {
          ...options,
          expectedRevision: binding.source.getSnapshot().nativeRevision,
        })
        return undefined
      },
      setTabMuted: (tabId, muted) => this.setTabMuted(owner, tabId, muted),
      splitTabWithTab: (...args) => this.currentBinding(owner)
        ? this.tabSplit.splitTabWithTab(...args)
        : Promise.resolve(),
      splitTabWithNewTab: (...args) => this.currentBinding(owner)
        ? this.tabSplit.splitTabWithNewTab(...args)
        : Promise.resolve(null),
      splitTabWithUrl: (...args) => this.currentBinding(owner)
        ? this.tabSplit.splitTabWithUrl(...args)
        : Promise.resolve(null),
      separateTabFromSplit: (...args) => this.currentBinding(owner)
        ? this.tabSplit.separateTabFromSplit(...args)
        : Promise.resolve(),
      moveSplitTab: (tabId, direction) => this.currentBinding(owner)
        ? this.tabSplit.moveSplitTab(tabId, direction)
        : Promise.resolve(),
      moveTabToSidebarSlot: (...args) => this.currentBinding(owner)
        ? this.sidebarDrag.moveTabToSidebarSlot(...args)
        : Promise.resolve(null),
      stopTabMediaCapture: (options) => this.stopTabMediaCapture(owner, options),
      updateTabTearOutPreview: (...args) => this.currentBinding(owner)
        ? this.tabTearOut.updateTabTearOutPreview(...args)
        : Promise.resolve(),
      ungroupTab: (tabId) => {
        if (!this.currentBinding(owner)) return
        if (isMainOwnedWindow()) {
          void ungroupMainWindowTab(tabId).catch(error => console.error('[main-tab-groups] Ungroup rejected', error))
          return
        }
        this.currentBinding(owner)?.workspaceModel.ungroupTab(tabId)
      },
      ungroupTabGroup: (groupId) => {
        if (!this.currentBinding(owner)) return
        if (isMainOwnedWindow()) {
          void editMainWindowGroup(groupId, { command: 'ungroup' })
            .catch(error => console.error('[main-tab-groups] Ungroup rejected', error))
          return
        }
        this.currentBinding(owner)?.workspaceModel.dissolveGroup(groupId)
      },
    }
  }

  private createGroupWithTab(
    owner: object,
    tabId: number,
    options?: Parameters<NativeBrowserShellTabsSourceSnapshot['createGroupWithTab']>[1],
  ): string | null | Promise<string | null> {
    if (isMainOwnedWindow()) return createMainWindowGroup(tabId, options).catch(error => {
      console.error('[main-tab-groups] Creation rejected', error)
      return null
    })
    return this.currentBinding(owner)?.workspaceModel.createGroup(tabId, options)?.groupId ?? null
  }

  private closeTabs(
    owner: object,
    tabIds: readonly number[],
    options?: { causeLabel?: string; expectedRevision?: number; nextActiveTabId?: number },
  ): Promise<BrowserShellElectronWebContentsCloseTabsResult | null> {
    const binding = this.currentBinding(owner)
    if (!binding) return Promise.resolve(null)
    if (isMainOwnedWindow()) return closeMainWindowTabs(tabIds, options)
    return this.tabClose.closeTabs(tabIds, {
      ...options,
      expectedRevision: options?.expectedRevision ?? binding.source.getSnapshot().nativeRevision,
    })
  }

  private requestCloseTab(owner: object, tabId: number): Promise<ElectronWebContentsCloseResult> {
    const binding = this.currentBinding(owner)
    if (!binding) return Promise.resolve({ closed: false, reason: 'runtime-unbound' })
    if (isMainOwnedWindow()) return closeMainWindowTab(tabId)
    return this.tabClose.requestCloseTab(tabId, {
      expectedRevision: binding.source.getSnapshot().nativeRevision,
    })
  }

  private closeOtherTabs(owner: object, tabId: number): Promise<void> {
    if (this.currentBinding(owner) && isMainOwnedWindow()) {
      return getMainWindowClient().execute({ type: 'close-other', tabId }).then(() => {})
    }
    return this.currentBinding(owner)
      ? this.tabClose.closeOtherTabs(tabId)
      : Promise.resolve()
  }

  private closeTabsOutsideGroup(
    owner: object,
    groupId: string,
  ): Promise<void> {
    const binding = this.currentBinding(owner)
    if (binding && isMainOwnedWindow()) return closeMainWindowGroupPeers(groupId, 'other')
    const group = binding?.workspaceModel.getLatest().groups.find(group => group.id === groupId)
    return group
      ? this.tabClose.closeTabsOutsideGroup(group.tabIds)
      : Promise.resolve()
  }

  private closeTabsToRight(owner: object, tabId: number): Promise<void> {
    if (this.currentBinding(owner) && isMainOwnedWindow()) {
      return getMainWindowClient().execute({ type: 'close-right', tabId }).then(() => {})
    }
    return this.currentBinding(owner)
      ? this.tabClose.closeTabsToRight(tabId)
      : Promise.resolve()
  }

  private closeTabsToRightOfGroup(
    owner: object,
    groupId: string,
  ): Promise<void> {
    const binding = this.currentBinding(owner)
    if (binding && isMainOwnedWindow()) return closeMainWindowGroupPeers(groupId, 'right')
    const group = binding?.workspaceModel.getLatest().groups.find(group => group.id === groupId)
    return group
      ? this.tabClose.closeTabsToRightOfGroup(group.tabIds)
      : Promise.resolve()
  }

  private deleteTabGroup(owner: object, groupId: string): Promise<void> {
    return this.currentBinding(owner)
      ? this.tabClose.deleteTabGroup(groupId)
      : Promise.resolve()
  }

  private getWebContentsById(
    owner: object,
    tabId: number | null | undefined,
  ): WebContentsHandle | null {
    if (typeof tabId !== 'number') return null
    const binding = this.currentBinding(owner)
    return binding?.tabManager.list().find((candidate) => candidate.id === tabId) ?? null
  }

  private targetWebContents(owner: object, tabId?: number | null): WebContentsHandle | null {
    const binding = this.currentBinding(owner)
    if (!binding) return null
    const targetTabId = typeof tabId === 'number'
      ? tabId
      : binding.source.getSnapshot().activeTabId
    return this.getWebContentsById(owner, targetTabId)
  }

  private goBack(owner: object, tabId?: number | null): void {
    if (isMainOwnedWindow()) {
      if (this.currentBinding(owner)) void navigateMainWindowTab('back', tabId)
        .catch(error => console.error('[main-navigation] Back rejected', error))
      return
    }
    const webContents = this.targetWebContents(owner, tabId)
    if (webContents && !webContents.isDestroyed && webContents.canGoBack) {
      webContents.goBack()
    }
  }

  private goForward(owner: object, tabId?: number | null): void {
    if (isMainOwnedWindow()) {
      if (this.currentBinding(owner)) void navigateMainWindowTab('forward', tabId)
        .catch(error => console.error('[main-navigation] Forward rejected', error))
      return
    }
    const webContents = this.targetWebContents(owner, tabId)
    if (webContents && !webContents.isDestroyed && webContents.canGoForward) {
      webContents.goForward()
    }
  }

  private reload(
    owner: object,
    options?: { bypassCache?: boolean; tabId?: number | null },
  ): void {
    if (isMainOwnedWindow()) {
      if (this.currentBinding(owner)) void navigateMainWindowTab('reload-or-stop', options?.tabId, options?.bypassCache)
        .catch(error => console.error('[main-navigation] Reload rejected', error))
      return
    }
    const webContents = this.targetWebContents(owner, options?.tabId)
    if (!webContents || webContents.isDestroyed) return
    if (webContents.loading) {
      webContents.stop()
      return
    }
    webContents.reload(options?.bypassCache ? { ignoreCache: true } : undefined)
  }

  private setTabMuted(owner: object, tabId: number, muted: boolean): boolean | Promise<boolean> {
    const binding = this.currentBinding(owner)
    return binding ? setNativeTabMuted(binding.tabManager, tabId, muted) : false
  }

  private stopTabMediaCapture(
    owner: object,
    options?: { tabId?: number | null },
  ): boolean {
    const binding = this.currentBinding(owner)
    return binding
      ? stopNativeTabMediaCapture(
          binding.tabManager,
          binding.source.getSnapshot().activeTabId,
          options,
        )
      : false
  }

  private projectCommandContext(owner: object): RendererProjectCommandRuntimeContext | null {
    const binding = this.currentBinding(owner)
    if (!binding) return null
    const snapshot = binding.source.getSnapshot()
    return {
      commitNativeAttachment: (input) => binding.workspaceModel.commitProjectAttachment(input),
      commitNativeWorktreeRename: (input) => binding.workspaceModel.commitGroupRename(input),
      createBackgroundTab: (rawValue, options) => this.createProjectTab(
        owner,
        rawValue,
        options,
      ),
      deleteNativeTabGroup: snapshot.deleteTabGroup,
      closeTab: (tabId) => snapshot.closeTabs([tabId]),
      getWebContentsById: snapshot.getWebContentsById,
      nativeRevision: snapshot.nativeRevision,
      renameNativeTabGroup: (groupId, name) => Boolean(
        binding.workspaceModel.renameGroup(groupId, name),
      ),
      setActiveTab: (tabId) => snapshot.setActiveTab(tabId),
      tabGroups: snapshot.tabGroups,
      tabs: snapshot.tabs,
    }
  }

  private setNativeTitleOverride(
    owner: object,
    tabId: number,
    title: string | null | undefined,
  ): boolean | Promise<boolean> {
    const binding = this.currentBinding(owner)
    return binding
      ? setNativeTabTitleOverride(binding.tabManager, tabId, title)
      : false
  }

  private async createProjectTab(
    owner: object,
    rawValue: string,
    options: { placement?: BrowserShellElectronWebContentsPlacement; metadata?: unknown } = {},
  ): Promise<number | null> {
    const binding = this.currentBinding(owner)
    if (!binding?.canCreateTabs || !rawValue.trim()) return null
    binding.workspaceModel.clearAutoLastTabReplacement()
    return binding.tabManager.open(rawValue, {
      active: false,
      placement: options.placement,
      metadata: options.metadata,
    }).id
  }
}

export const rendererTabContentRuntimeService = new RendererTabContentRuntimeService(
  rendererNativeBrowserShellTabsBridgeStore,
  rendererProjectCommandService,
  rendererTabProductService,
  rendererTabCloseService,
)
