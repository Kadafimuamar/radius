import { runtimeModelIconName } from '../chat/runtime-model-icon'
import { isChatCreationUrl } from '../chat/chat-creation-seed'
import { readNewtabPresentationSeedFromUrl } from '../internal-pages/newtab-presentation-seed'
import { getChatAppFavicon, isChatAppFavicon } from '../tabs/chat-app-favicon'
import type { BrowserWindowModel } from './window-session'
import { equalBrowserWireValue } from '@inspector/browser-runtime/session'
import { nativeProductGroups } from '../tabs/native-product-groups'
import { tabTitleOverrideFromMetadata } from '../tabs/tab-title-override-metadata'
import { browserShellTabExtrasFromMetadata } from '../tabs/tab-extras'
import { tabGroupProjectContext } from '../tabs/tab-project-context'
import { buildSidebarGroupSectionMap } from '../tabs/sidebar-sections'
import {
  getBrowserTabFaviconsForUrl,
  getTerminalPageFaviconDataUri,
} from '../tabs/page-favicon'
import { toUserFacingInternalPageUrl } from '../internal-pages/urls'
import { parseRadiusCoreSurfaceUrl } from '../radius-core-surfaces'
import {
  NATIVE_BROWSER_SHELL_PROTOCOL_VERSION,
  NATIVE_BROWSER_SHELL_SIDEBAR_MINIMUM_WIDTH,
  NATIVE_BROWSER_SHELL_SIDEBAR_WIDTH,
  type NativeBrowserShellState,
  type NativeBrowserShellPaneToolbarLayout,
  type NativeBrowserShellTabSlotNode,
  type NativeBrowserShellTabGroup,
} from '../native-shell/contracts'

export interface WindowPresentation {
  shellId: string
  profileName: string
  accentColor: string
  dark: boolean
  privateWindow: boolean
  pagePopup?: boolean
  groupNameProgress?: ReadonlyMap<string, { loading: boolean; generation: number }>
  favicons?: ReadonlyMap<number, string>
  /** Supplied only by an owned, revisioned image store. Plain maps stay value-checked. */
  faviconRevision?: number
}

const emptyToolbar: NativeBrowserShellPaneToolbarLayout = {
  layoutRevision: 0, enabled: false, targetWebContentsId: null,
  bookmarksVisible: false, extensionToolbarVisible: false, extensionActions: [],
  terminalActionVisible: false, terminalActionEnabled: false,
  diffActionVisible: false, diffActionEnabled: false,
  pwaInstallActionVisible: false, pwaInstallActionEnabled: false, pwaInstallAppName: null,
  bookmarkActionVisible: false, bookmarkActionEnabled: false, bookmarkActionBookmarked: false,
  permissionPromptHost: null, permissionPromptId: null, permissionPromptKind: null,
  siteMenuVisible: false, siteActionEnabled: false, siteActionMenuOpen: false, siteActionPrivateBrowsing: false,
}

/** Only call with owned data or already immutable native snapshots. */
export function freezeAppKitProjection<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeAppKitProjection(child)
    Object.freeze(value)
  }
  return value
}

type TabState = BrowserWindowModel['states'][number]
type TabRow = NativeBrowserShellState['tabs'][number]
export interface AppKitNativeObservation {
  previousModel: BrowserWindowModel
  changedTabs: readonly TabState[]
}

/** Window-scoped, disposable presentation cache; never predicts native state. */
export class AppKitProjectionCache {
  private rows = new Map<number, { state: TabState | undefined; extra: TabRow | undefined; dark: boolean;
    image: string | undefined; active: boolean; row: TabRow }>()
  private inputs = new WeakMap<TabState, string>()
  private groupInputs: string[] = []
  private ids: BrowserWindowModel['ids'] | undefined
  private nativeGroups: BrowserWindowModel['groups'] | undefined
  private groups: ReturnType<typeof nativeProductGroups> = []
  private sections: NativeBrowserShellState['tabSections'] = []
  private model: BrowserWindowModel | undefined
  private states = new Map<number, TabState>()
  private stateIndexes = new Map<number, number>()
  private structureDirty = true
  private dirtyRows = new Set<number>()
  private tabList: TabRow[] | undefined
  private tabIds: BrowserWindowModel['ids'] | undefined
  private tabIndexes = new Map<number, number>()
  private tabExtras: NativeBrowserShellState['tabs'] | undefined
  private extras = new Map<number, TabRow>()
  private rowDark: boolean | undefined
  private activeId: number | null = null
  private images = new Map<number, string>()
  private imageSource: ReadonlyMap<number, string> | undefined
  private imageRevision: number | undefined

  /** A sparse hint is accepted only from the contiguous, immutable native
   * journal stream. Recovery/pure callers rebuild the indexes normally. */
  prepare(model: BrowserWindowModel, observation?: AppKitNativeObservation): ReadonlyMap<number, TabState> {
    if (!Object.isFrozen(model)) return new Map(model.states.map(state => [state.id, state]))
    if (this.model === model) return this.states
    const sparse = observation && this.model === observation.previousModel && this.model !== undefined
      && this.model.ids === model.ids && this.model.groups === model.groups
      && this.model.states.length === model.states.length
      && observation.changedTabs.every(state => {
        const index = this.stateIndexes.get(state.id)
        return index !== undefined && model.states[index] === state && Object.isFrozen(state)
      })
    if (sparse && observation) {
      for (const state of observation.changedTabs) {
        const index = this.stateIndexes.get(state.id)
        if (index === undefined) throw Error('Native projection index changed during a synchronous update')
        const key = this.structureKey(state)
        if (key !== this.groupInputs[index]) this.structureDirty = true
        this.groupInputs[index] = key
        this.states.set(state.id, state)
        this.dirtyRows.add(state.id)
      }
    } else {
      const keys = model.states.map(state => this.structureKey(state))
      this.structureDirty ||= this.ids !== model.ids || this.nativeGroups !== model.groups
        || keys.length !== this.groupInputs.length || keys.some((key, index) => key !== this.groupInputs[index])
      this.states = new Map(model.states.map(state => [state.id, state]))
      this.stateIndexes = new Map(model.states.map((state, index) => [state.id, index]))
      this.groupInputs = keys
      for (const id of model.ids) this.dirtyRows.add(id)
    }
    this.model = model
    this.ids = model.ids
    this.nativeGroups = model.groups
    return this.states
  }

  private structureKey(state: TabState): string {
    const previous = Object.isFrozen(state) ? this.inputs.get(state) : undefined
    if (previous !== undefined) return previous
    const extras = browserShellTabExtrasFromMetadata(state.metadata)
    const key = JSON.stringify([state.id, state.groupId, extras?.projectPath, extras?.projectLabel,
      extras?.profileId, extras?.persistenceRootPath, extras?.workspaceKind, extras?.workspaceId, extras?.sourceProjectPath])
    if (Object.isFrozen(state)) this.inputs.set(state, key)
    return key
  }

  structure(model: BrowserWindowModel) {
    if (!Object.isFrozen(model)) {
      const groups = nativeProductGroups(model)
      return { groups, sections: projectNativeSections(model, null, groups) }
    }
    this.prepare(model)
    if (this.structureDirty) {
      this.groups = freezeAppKitProjection(nativeProductGroups(model))
      this.sections = freezeAppKitProjection(projectNativeSections(model, null, this.groups))
      this.structureDirty = false
    }
    return { groups: this.groups, sections: this.sections }
  }

  row(id: number, state: TabState | undefined, extra: TabRow | undefined, dark: boolean,
    image: string | undefined, active: boolean, project: () => TabRow): TabRow {
    // Identity reuse is valid only for deeply immutable session/presentation
    // inputs. Pure callers with mutable fixtures retain uncached semantics.
    if (state && !Object.isFrozen(state) || extra && !Object.isFrozen(extra)) return project()
    const previous = this.rows.get(id)
    if (previous && previous.state === state && previous.extra === extra && previous.dark === dark
      && previous.image === image && previous.active === active) return previous.row
    const candidate = project()
    const row = previous && equalBrowserWireValue(previous.row, candidate)
      ? previous.row : freezeAppKitProjection(candidate)
    this.rows.set(id, { state, extra, dark, image, active, row })
    return row
  }

  retain(ids: readonly number[]) {
    const live = new Set(ids)
    for (const id of this.rows.keys()) if (!live.has(id)) this.rows.delete(id)
  }

  /** Sparse row projection with immutable outputs. Mutable presentation maps
   * are compared by value; Map identity is not a valid invalidation fence. */
  tabs(model: BrowserWindowModel, supplemental: NativeBrowserShellState | null,
    presentation: WindowPresentation, imageRevision: number | undefined,
    project: (id: number, extra?: TabRow) => TabRow): TabRow[] {
    if (!Object.isFrozen(model) || supplemental && !Object.isFrozen(supplemental)) {
      const extras = new Map(supplemental?.tabs.map(tab => [tab.tabId, tab]) ?? [])
      return model.ids.map(id => project(id, extras.get(id)))
    }
    if (this.tabIds !== model.ids) {
      this.retain(model.ids)
      this.tabIndexes = new Map(model.ids.map((id, index) => [id, index]))
      for (const id of model.ids) this.dirtyRows.add(id)
    }
    if (this.tabExtras !== supplemental?.tabs) {
      const extras = new Map(supplemental?.tabs.map(tab => [tab.tabId, tab]) ?? [])
      for (const [id, extra] of extras) if (this.extras.get(id) !== extra) this.dirtyRows.add(id)
      for (const id of this.extras.keys()) if (!extras.has(id)) this.dirtyRows.add(id)
      this.extras = extras
      this.tabExtras = supplemental?.tabs
    }
    if (this.rowDark !== presentation.dark) for (const id of model.ids) this.dirtyRows.add(id)
    if (this.activeId !== model.activeTabId) {
      if (this.activeId !== null) this.dirtyRows.add(this.activeId)
      if (model.activeTabId !== null) this.dirtyRows.add(model.activeTabId)
    }
    let imagesChanged = false
    const revisionedImages = Number.isSafeInteger(imageRevision) && Number(imageRevision) >= 0
    if (!revisionedImages || this.imageSource !== presentation.favicons || this.imageRevision !== imageRevision) {
      for (const [id, image] of presentation.favicons ?? []) {
        if (this.images.get(id) !== image) { this.dirtyRows.add(id); imagesChanged = true }
      }
      for (const id of this.images.keys()) if (!presentation.favicons?.has(id)) { this.dirtyRows.add(id); imagesChanged = true }
    }
    let next = this.tabIds === model.ids ? this.tabList : undefined
    const previous = next
    if (!next) next = model.ids.map(id => freezeAppKitProjection(project(id, this.extras.get(id))))
    else for (const id of this.dirtyRows) {
      const index = this.tabIndexes.get(id)
      if (index === undefined) continue
      const row = freezeAppKitProjection(project(id, this.extras.get(id)))
      if (row !== next[index]) {
        if (next === previous) next = next.slice()
        next[index] = row
      }
    }
    // A recovery may replace ids with an equal array; preserve output identity
    // after the full check so a renderer echo does not force a bridge write.
    const previousList = this.tabList
    if (this.tabIds !== model.ids && next !== previousList && previousList?.length === next.length
      && next.every((row, index) => row === previousList[index])) next = previousList
    Object.freeze(next)
    this.tabList = next
    this.tabIds = model.ids
    this.activeId = model.activeTabId
    this.rowDark = presentation.dark
    if (imagesChanged) this.images = new Map(presentation.favicons)
    this.imageSource = presentation.favicons
    this.imageRevision = revisionedImages ? imageRevision : undefined
    this.dirtyRows.clear()
    return next
  }

  clear() {
    this.rows.clear(); this.inputs = new WeakMap(); this.groupInputs = []
    this.ids = undefined; this.nativeGroups = undefined; this.groups = []; this.sections = []
    this.model = undefined; this.states.clear(); this.stateIndexes.clear(); this.structureDirty = true
    this.dirtyRows.clear(); this.tabList = undefined; this.tabIds = undefined; this.tabIndexes.clear()
    this.tabExtras = undefined; this.extras.clear(); this.rowDark = undefined; this.activeId = null; this.images.clear()
    this.imageSource = undefined; this.imageRevision = undefined
  }
}
function leaves(node: NativeBrowserShellTabSlotNode): Array<{ id: string; tabId: number }> {
  return node.kind === 'leaf' ? [node] : node.children.flatMap(leaves)
}

/** Resolve UI aliases and empty product groups against native-owned identities. */
export function projectNativeGroups(model: BrowserWindowModel, supplemental: NativeBrowserShellState | null,
  progress?: WindowPresentation['groupNameProgress'], groups = nativeProductGroups(model)) {
  const extraGroups = supplemental ? new Map(supplemental.tabGroups.map(value => [value.id, value])) : null
  return groups.map(group => {
    const extra = extraGroups?.get(`native-${group.nativeGroupId}`) ?? extraGroups?.get(group.id)
    const presentation: NativeBrowserShellTabGroup = {
      id: group.id, managed: group.managed === true, pinned: group.pinned === true,
      name: group.name, tabIds: group.tabIds, color: group.color, collapsed: group.collapsed,
      kind: group.kind, projectId: group.projectId, workspaceKind: group.workspaceKind,
      nativeOrderIndex: group.nativeOrderIndex,
      ...(extra?.name === group.name ? { nameLoading: extra.nameLoading, nameGeneration: extra.nameGeneration } : {}),
      ...(progress?.has(group.id) ? { nameLoading: progress.get(group.id)?.loading, nameGeneration: progress.get(group.id)?.generation } : {}),
    }
    return { nativeGroupId: group.nativeGroupId as number, presentation }
  })
}

/** Workspace ancestry comes from native metadata. Adapters may supply only
 * collapsed presentation, never foreign group membership or folder paths. */
export function projectNativeSections(model: BrowserWindowModel, supplemental: NativeBrowserShellState | null,
  groups = nativeProductGroups(model)) {
  // Preserve the first eligible record in native state order. Iterating group
  // members instead would change precedence when state order differs from ids.
  const groupByTab = new Map(groups.flatMap(group => group.tabIds.map(id => [id, group.nativeGroupId] as const)))
  const extrasByGroup = new Map<number, NonNullable<ReturnType<typeof browserShellTabExtrasFromMetadata>>>()
  for (const tab of model.states) {
    const groupId = groupByTab.get(tab.id)
    if (groupId === undefined || extrasByGroup.has(groupId)) continue
    const extras = browserShellTabExtrasFromMetadata(tab.metadata)
    if (extras?.projectPath) extrasByGroup.set(groupId, extras)
  }
  const projectsById = Object.fromEntries(groups.flatMap(group => {
    const extras = group.nativeGroupId === undefined ? undefined : extrasByGroup.get(group.nativeGroupId)
    const project = tabGroupProjectContext(group, extras).groupProject
    return group.projectId && project ? [[group.projectId, { id: group.projectId, rootPath: project.projectPath,
      label: project.projectLabel ?? group.name, kind: project.workspaceKind, sourceProjectPath: project.sourceProjectPath }]] : []
  }))
  const map = buildSidebarGroupSectionMap({ groups, projectsById })
  const extraSections = supplemental ? new Map(supplemental.tabSections.map(value => [value.id, value])) : null
  return [...new Map([...map.values()].map(section => [section.id, {
    id: section.id, title: section.title ?? '', rootPath: section.rootPath, groupIds: [...section.groupIds],
    collapsed: extraSections?.get(section.id)?.collapsed ?? false,
  }])).values()]
}

/** Presentation only. Even a stale/racing UI cannot replace native topology. */
export function projectAppKitWindow(model: BrowserWindowModel, presentation: WindowPresentation,
  revision: number, supplemental: NativeBrowserShellState | null = null,
  cache?: AppKitProjectionCache, observation?: AppKitNativeObservation): NativeBrowserShellState {
  const states = cache?.prepare(model, observation) ?? new Map(model.states.map(tab => [tab.id, tab]))
  const extraToolbars = supplemental
    ? new Map(supplemental.splitPaneToolbars.map(toolbar => [`${toolbar.tabId}:${toolbar.cellId}`, toolbar]))
    : null
  const address = (tabId: number | null) => {
    const tab = tabId === null ? undefined : states.get(tabId)
    const extra = supplemental?.addressBarPresentation.tabId === tabId ? supplemental.addressBarPresentation : null
    return {
      displayTitle: null, displaySubtitle: null, displayPathLabel: null, displayPathLabelTrailingSlash: false,
      zoomPercent: null, zoomSequence: null, zoomCommand: null, zoomOccurredAtMs: null,
      ...extra, tabId, url: tab?.url ?? '', loading: Boolean(tab?.loading), loadProgress: tab?.loadProgress ?? 0,
    }
  }
  const slot = model.layout.slots.find(slot => slot.id === model.layout.activeSlotId)
  const visible = slot ? leaves(slot.root) : []
  const single = visible.length === 1 ? visible[0].tabId : null
  const { groupNameProgress, favicons, faviconRevision, ...chromePresentation } = presentation
  const structure = cache?.structure(model)
  const groups = structure?.groups ?? nativeProductGroups(model)
  const nativeGroups = projectNativeGroups(model, supplemental, groupNameProgress, groups)
  const nativeGroupIds = new Set(nativeGroups.map(group => group.presentation.id))
  const extraSections = new Map(supplemental?.tabSections.map(section => [section.id, section]) ?? [])
  const projectTab = (tabId: number, extra?: TabRow): TabRow => {
    const tab = states.get(tabId)
    const project = (): TabRow => {
      // Native durable titles override optional renderer conversation labels.
      const surfaceExtra = extra && extra.url === toUserFacingInternalPageUrl(tab?.url) ? extra : undefined
      const surface = surfaceExtra ? parseRadiusCoreSurfaceUrl(tab?.url)?.surfaceName : null
      const surfaceTitle = (surface === 'chat' || surface === 'terminal') ? surfaceExtra?.title.trim() : null
      const title = tabTitleOverrideFromMetadata(tab?.metadata) ?? (surfaceTitle || tab?.title || tab?.url || 'New Tab')
      const theme = presentation.dark ? 'dark' : 'light'
      const faviconStatus = surfaceExtra?.faviconStatus
      const appFavicon = surface === 'chat' ? surfaceExtra?.favicons.find(isChatAppFavicon) : undefined
      // Creation seeds provide correct artwork before a renderer attaches.
      const draftRuntime = !appFavicon && tab?.url && isChatCreationUrl(tab.url)
        ? browserShellTabExtrasFromMetadata(tab.metadata)?.startChatRuntime
          ?? readNewtabPresentationSeedFromUrl(tab.url)?.runtime.selection
        : undefined
      const chatFaviconOverride = appFavicon ?? (draftRuntime
        ? getChatAppFavicon(runtimeModelIconName(draftRuntime), faviconStatus === 'done')
        : undefined)
      const image = favicons?.get(tabId)
      const candidates = image ? [image] : extra?.url === tab?.url ? extra?.favicons : tab?.favicons
      const icons = tab?.url?.startsWith('radius://terminal/')
        ? [getTerminalPageFaviconDataUri(theme)]
        : getBrowserTabFaviconsForUrl(tab?.url, candidates, undefined, faviconStatus, undefined, chatFaviconOverride, theme)
      return {
        ...extra, faviconStatus, tabId, title, url: tab?.url ?? '',
        active: model.activeTabId === tabId, pinned: Boolean(tab?.pinned), loading: Boolean(tab?.loading),
        canGoBack: Boolean(tab?.canGoBack), canGoForward: Boolean(tab?.canGoForward),
        audible: Boolean(tab?.audible), muted: Boolean(tab?.muted),
        favicons: icons.filter(icon => icon.startsWith('data:image/')),
      }
    }
    return cache ? cache.row(tabId, tab, extra, presentation.dark, favicons?.get(tabId),
      model.activeTabId === tabId, project) : project()
  }
  const extraTabs = !cache && supplemental ? new Map(supplemental.tabs.map(tab => [tab.tabId, tab])) : null
  return {
    sidebarCollapsed: false, sidebarWidth: NATIVE_BROWSER_SHELL_SIDEBAR_WIDTH,
    sidebarMinimumWidth: NATIVE_BROWSER_SHELL_SIDEBAR_MINIMUM_WIDTH,
    contentFullscreen: false, contentFullscreenWebContentsId: null, browserContentHidden: false,
    projectsCollapsed: false,
    downloadsPresentation: { visible: false, showProgress: false, progress: 0, progressCompletionMs: 0, shimmering: false },
    updatePresentation: { visible: false, busy: false, label: 'Update', tooltip: '' },
    bookmarkBar: { revision: 0, visibility: 'never', items: [] },
    ...supplemental, ...chromePresentation,
    pagePopup: presentation.pagePopup === true,
    nativeSplitControlEnabled: presentation.pagePopup !== true && (supplemental?.nativeSplitControlEnabled ?? true),
    protocolVersion: NATIVE_BROWSER_SHELL_PROTOCOL_VERSION, revision,
    nativeRevision: model.revision, nativeLayoutRevision: model.layoutRevision,
    activeTabId: model.activeTabId, splitLayout: model.layout,
    addressBarPresentation: address(model.activeTabId),
    singlePaneLayout: {
      ...emptyToolbar, ...(supplemental?.singlePaneLayout.targetWebContentsId === single ? supplemental.singlePaneLayout : {}),
      ...(presentation.pagePopup ? { bookmarksVisible: false } : {}),
      layoutRevision: revision, enabled: single !== null, targetWebContentsId: single,
    },
    splitPaneToolbars: visible.length < 2 ? [] : visible.map(leaf => ({
      ...emptyToolbar, presentationRevision: revision, viewportHostingEligible: true,
      extensionActions: [],
      closeSplitVisible: true, closeSplitEnabled: true, trailingExtensionActionCount: 0,
      trailingTerminalActionVisible: false, trailingDiffActionVisible: false, trailingCloseSplitVisible: true,
      ...extraToolbars?.get(`${leaf.tabId}:${leaf.id}`),
      splitActionVisible: presentation.pagePopup !== true, splitActionEnabled: presentation.pagePopup !== true,
      layoutRevision: revision, cellId: leaf.id, tabId: leaf.tabId, addressBarPresentation: address(leaf.tabId),
    })),
    tabs: cache ? cache.tabs(model, supplemental, presentation, faviconRevision, projectTab)
      : model.ids.map(id => projectTab(id, extraTabs?.get(id))),
    tabGroups: [...nativeGroups.map(group => group.presentation),
      ...(supplemental?.tabGroups.filter(group => group.tabIds.length === 0 && group.managed
        && !group.id.startsWith('native-') && !nativeGroupIds.has(group.id)) ?? [])],
    tabSections: structure ? structure.sections.map(section => ({ ...section,
      collapsed: extraSections.get(section.id)?.collapsed ?? false,
    })) : projectNativeSections(model, supplemental, groups),
  }
}
