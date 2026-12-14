import { isChatAppFavicon } from '@shared/tabs/chat-app-favicon'
import { rendererTabContentRuntimeService } from '../runtime/renderer-tab-content-runtime-service'
import { isMainOwnedWindow } from '@renderer/browser-runtime/window-session'
import {
  type CSSProperties,
  type Dispatch,
  type DragEvent as ReactDragEvent,
  memo,
  type MutableRefObject,
  Profiler,
  type ProfilerOnRenderCallback,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { SquarePen, X } from 'lucide-react'
import ProfileSwitcherButton from '@renderer/features/profiles/components/profile-switcher-button'
import { DownloadsTrigger } from '@renderer/features/downloads/components/DownloadsTrigger'
import { BrowserChromeTitleText } from '@renderer/features/tabs/components/browser-chrome-title-text'
import { TabGroupNameInlineEditor } from '@renderer/features/tabs/components/tab-group-name-inline-editor'
import { TabTitleInlineEditor } from '@renderer/features/tabs/components/tab-title-inline-editor'
import { TabAudioIndicator } from '@renderer/features/tabs/components/tab-audio-indicator'
import { TabTerminalCommandIndicator } from '@renderer/features/tabs/components/tab-terminal-command-indicator'
import TabSearchButton from '@renderer/features/tabs/components/tab-search-button'
import { SplitTabIcon } from '@renderer/features/tabs/components/tabs-split-icon'
import { BrowserUpdateButton } from '@renderer/features/updates/components/BrowserUpdateButton'
import { WorkspaceIcon } from '@renderer/features/workspaces/components/workspace-icon'
import { useAgentClaimedTabIds } from '@renderer/features/tabs/agent-tabs/use-agent-claimed-tab-ids'
import { useTabsBar } from '@renderer/features/tabs/context/tabs-context'
import type {
  BrowserTab,
  BrowserTabSelectionOptions,
} from '@renderer/features/tabs/hooks/use-contentview-runtime'
import type { BrowserTabDisplayTitleSource } from '@renderer/features/tabs/lib/browser-tab-display-metadata'
import { useHorizontalDragGeometry } from '@renderer/features/tabs/hooks/use-horizontal-drag-geometry'
import { useHorizontalLayoutState } from '@renderer/features/tabs/hooks/use-horizontal-layout-state'
import { useHorizontalMotionController } from '@renderer/features/tabs/hooks/use-horizontal-motion-controller'
import { useHorizontalPendingGroupDrop } from '@renderer/features/tabs/hooks/use-horizontal-pending-group-drop'
import { useHorizontalPointerGestureController } from '@renderer/features/tabs/hooks/use-horizontal-pointer-gesture-controller'
import { useTabFinderTargetStateGetter } from '@renderer/features/tabs/hooks/use-tab-finder-target-state'
import { useTabHoverCard } from '@renderer/features/tabs/hooks/use-tab-hover-card'
import { useTabHoverCardActions } from '@renderer/features/tabs/hooks/use-tab-hover-card-actions'
import { runWithBookmarkPopoverAnchor } from '@renderer/features/bookmarks/lib/bookmark-popover-anchor'
import {
  projectHorizontalDraggedRect,
  resolveHorizontalGroupPreviewTabIndex,
  resolveHorizontalGroupPreviewTarget,
  type HorizontalRect,
} from '@renderer/features/tabs/lib/horizontal-drag-model'
import {
  buildHorizontalDragSourceGroupPlaceholder,
  projectHorizontalTabGroupsForPreview,
  type HorizontalReorderPreviewState,
  type HorizontalSourceGroupPlaceholder,
  type HorizontalSourceGroupPlaceholderSide,
} from '@renderer/features/tabs/lib/horizontal-layout-model'
import { planHorizontalDragGhostFrame } from '@renderer/features/tabs/lib/horizontal-motion-model'
import type { HorizontalGroupPreviewCandidate } from '@renderer/features/tabs/lib/horizontal-pending-group-drop'
import type { HorizontalTabSlotEntry } from '@renderer/features/tabs/lib/horizontal-tab-slot-entries'
import {
  getPinnedFaviconBorderColors,
  type PinnedFaviconBorderColors,
} from '@renderer/features/tabs/lib/pinned-favicon-border'
import { isRadiusInternalPageFavicon } from '@renderer/features/tabs/lib/chat-page-favicon'
import {
  getBrowserTabChromeDiffStats,
  getBrowserTabChromeTitle,
  getBrowserTabChromeTitleAnimationIdentity,
  shouldAnimateBrowserTabChromeTitle,
} from '@renderer/features/tabs/lib/browser-tab-title'
import {
  buildTabHoverCardPreviewItems,
  getTabHoverCardDisplayHost,
} from '@renderer/features/tabs/lib/tab-hover-card-preview-items'
import {
  addBookmarkToFolder,
  listBookmarkFoldersForTab,
  openBookmarkEditorForTab,
  type HoverCardBookmarksHost,
} from '@renderer/features/tabs/lib/tab-hover-card-actions'
import {
  findActiveTabSlotLeaf,
  isTabSlotEntryActive,
  isTabSlotLeafActive,
} from '@renderer/features/tabs/lib/tab-slot-active-state'
import {
  buildGroupedTabRenderItems,
  shouldCommitPinnedTabReorderOnRelease,
  type TabGroup,
} from '@renderer/features/tabs/groups/tab-groups'
import {
  buildGroupContextMenuShowRequest,
  buildTabContextMenuShowRequest,
} from '@renderer/features/tabs/lib/tab-context-menu-request'
import { copyTabGroupLinks } from '@renderer/features/tabs/lib/copy-tab-group-links'
import {
  ensureFaviconDataUri,
  getRenderableFaviconSrc,
} from '@renderer/shared/lib/favicon-cache'
import {
  benchmarkTime,
  recordBenchmarkEvent,
  recordBenchmarkDuration,
  recordBenchmarkSample,
} from '@renderer/features/tabs/lib/benchmark-diagnostics'
import Tooltip from '@renderer/components/native-tooltip'

const TAB_GAP_PX = 4
/**
 * Vertical distance the pointer must travel out of the tab strip's Y band
 * before the gesture commits to a tear-out. Pure vertical-axis threshold
 * now — horizontal motion within the band escalates to in-strip reordering
 * instead, gated by `TAB_REORDER_DISTANCE_PX`.
 */
const TAB_TEAR_OUT_DISTANCE_PX = 12
/**
 * Horizontal distance the pointer must travel inside the tab strip's Y band
 * before the gesture commits to in-strip reordering. Smaller than the
 * tear-out threshold because the user's intent is unambiguous as soon as
 * they slide a tab sideways while keeping it docked.
 */
const TAB_REORDER_DISTANCE_PX = 6
const HORIZONTAL_PINNED_GHOST_WIDTH_PX = 30
const HORIZONTAL_PINNED_GHOST_HEIGHT_PX = 28
const HORIZONTAL_PINNED_TO_TAB_GHOST_WIDTH_PX = 132
const HORIZONTAL_PINNED_TO_TAB_GHOST_HEIGHT_PX = 30
const HORIZONTAL_PINNED_REORDER_MOTION_DURATION_MS = 150
const HORIZONTAL_PINNED_GROUP_CLOSE_MOTION_DURATION_MS = 170
const roundToHundredth = (value: number) => Math.round(value * 100) / 100

const handleTabsBarBenchmarkProfilerRender: ProfilerOnRenderCallback = (
  id,
  phase,
  actualDuration,
  baseDuration,
  startTime,
  commitTime,
) => {
  if (window.__browserShellBenchmarkProfilerEnabled !== true) return
  recordBenchmarkSample(`reactProfiler.${id}.${phase}`, actualDuration, {
    baseDuration,
    startTime,
    commitTime,
  })
}

function TabsBarBenchmarkProfiler({
  children,
  id,
}: {
  children: ReactNode
  id: string
}) {
  return (
    <Profiler id={`TabsBar.${id}`} onRender={handleTabsBarBenchmarkProfilerRender}>
      {children}
    </Profiler>
  )
}

type HorizontalDragGhost = {
  height: number
  left: number
  origin: 'pinned' | 'tab' | 'tab-to-pinned'
  tabId: number
  top: number
  width: number
}

type HorizontalGroupDragGhost = {
  groupId: string
  height: number
  left: number
  top: number
  width: number
}

type HorizontalPinnedMotionRect = {
  height: number
  left: number
  top: number
  width: number
}

type HorizontalPinnedDragGhost = HorizontalPinnedMotionRect & {
  tabId: number
}

type HorizontalGroupRenderItem = {
  kind: 'group'
  group: TabGroup
  tabs: HorizontalTabSlotEntry[]
  representativeTab: HorizontalTabSlotEntry | null
}

type ActiveSlotState = {
  activeCellId: string | null
  activeTabId: number | null
}

type TabTitleEditingState = {
  tabId: number
  value: string
}

type TabTitleEditingController = {
  editing: TabTitleEditingState | null
  onCancel: (tabId: number) => void
  onChange: (tabId: number, value: string) => void
  onCommit: (tabId: number, value: string) => void
}

type HorizontalTabDragSession = {
  /**
   * Drag stage. Drives the gesture state machine:
   * - `pressed`: pointer is down, no preview yet. Awaiting threshold.
   * - `reordering`: in-strip horizontal drag, panel sits at docked size.
   * - `lifting`: tear-out path, panel grows to floating preview card.
   * Stage transitions are one-way: pressed -> reordering -> lifting (or
   * pressed -> lifting directly if pointer leaves Y band first).
   */
  dragStage: 'pressed' | 'reordering' | 'lifting'
  draggedTabIds: readonly number[]
  latestScreenPoint: { x: number; y: number }
  previewSessionId: string | null
  pointerId: number
  lastClientX: number
  candidateTarget: HorizontalGroupPreviewCandidate | null
  groupGeometryReady: boolean
  groupPreviewDirection: 'left' | 'right' | null
  previewTargetGroupId: string | null
  startX: number
  startY: number
  stableGroupRects: Map<string, HorizontalRect>
  tabId: number
  tabRect: DOMRect
  lastExitedGroupId: string | null
  lastTargetIndex: number | null
  pinnedDropIndex: number | null
  sourceGroupId: string | null
  sourceGroupPinned: boolean
  /** True while `beginTabTearOutPreview` is in flight. */
  previewBeginInFlight: boolean
  sourcePinned: boolean
}

type HorizontalPinnedGroupCloseState = {
  closing: boolean
  width: number
}

type HorizontalPinnedFaviconBorderStyle = CSSProperties & {
  '--tabs-sidebar-pinned-active-border-bottom'?: string
  '--tabs-sidebar-pinned-active-border-left'?: string
  '--tabs-sidebar-pinned-active-border-right'?: string
  '--tabs-sidebar-pinned-active-border-top'?: string
}

type TabsBarRenderCauseInputs = Record<string, unknown>

function useTabsBarRenderCauseDiagnostics(inputs: TabsBarRenderCauseInputs): void {
  const previousInputsRef = useRef<TabsBarRenderCauseInputs | null>(null)
  const previousInputs = previousInputsRef.current

  if (previousInputs === null) {
    recordBenchmarkEvent('tabsBar.render.cause.initial')
  } else {
    let changed = false
    for (const [key, value] of Object.entries(inputs)) {
      if (previousInputs[key] === value) continue
      changed = true
      recordBenchmarkEvent(`tabsBar.render.cause.${key}`)
    }
    if (!changed) {
      recordBenchmarkEvent('tabsBar.render.cause.noTrackedInput')
    }
  }

  previousInputsRef.current = inputs
}

function getScreenPointFromPointer(event: PointerEvent | ReactPointerEvent<HTMLElement>) {
  return {
    x: Math.round(window.screenX + event.clientX),
    y: Math.round(window.screenY + event.clientY),
  }
}

function getScreenPointFromMouse(event: React.MouseEvent<HTMLElement>) {
  return {
    x: Math.round(event.screenX),
    y: Math.round(event.screenY),
  }
}

function getScreenRect(rect: DOMRect) {
  return {
    x: Math.round(window.screenX + rect.left),
    y: Math.round(window.screenY + rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  }
}

function preventHorizontalFaviconDrag(event: ReactDragEvent<HTMLImageElement>): void {
  event.preventDefault()
}

function isPointerInsideRect(
  event: PointerEvent | ReactPointerEvent<HTMLElement>,
  rect: DOMRect | null,
  insetY = 8,
): boolean {
  if (!rect) return false
  return (
    event.clientX >= rect.left &&
    event.clientX <= rect.right &&
    event.clientY >= rect.top - insetY &&
    event.clientY <= rect.bottom + insetY
  )
}

function buildHorizontalPinnedDropOrder(
  pinnedEntries: readonly HorizontalTabSlotEntry[],
  draggedTabIds: readonly number[],
  insertionIndex: number,
): number[] {
  const draggedTabIdSet = new Set(draggedTabIds)
  const pinnedEntriesWithoutDragged = pinnedEntries.filter((entry) =>
    !entry.leaves.some((leaf) => draggedTabIdSet.has(leaf.tabId)),
  )
  const targetIndex = Math.max(
    0,
    Math.min(pinnedEntriesWithoutDragged.length, Math.floor(insertionIndex)),
  )
  return [
    ...pinnedEntriesWithoutDragged.slice(0, targetIndex)
      .flatMap((entry) => entry.leaves.map((leaf) => leaf.tabId)),
    ...draggedTabIds,
    ...pinnedEntriesWithoutDragged.slice(targetIndex)
      .flatMap((entry) => entry.leaves.map((leaf) => leaf.tabId)),
  ]
}

function readCssVariable(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback
  const value = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || fallback
}

async function loadPreviewFavicon(faviconSrc: string, size: number): Promise<HTMLImageElement | null> {
  if (!faviconSrc) return null
  try {
    const faviconDataUri = await ensureFaviconDataUri(faviconSrc)
    const drawableFaviconSrc = faviconDataUri || (faviconSrc.startsWith('data:') ? faviconSrc : '')
    if (!drawableFaviconSrc) {
      throw new Error('favicon data uri unavailable')
    }
    const favicon = new Image()
    favicon.decoding = 'async'
    await new Promise<void>((resolve, reject) => {
      favicon.onload = () => resolve()
      favicon.onerror = () => reject(new Error('favicon decode failed'))
      favicon.src = drawableFaviconSrc
    })
    const testCanvas = document.createElement('canvas')
    testCanvas.width = size
    testCanvas.height = size
    const testContext = testCanvas.getContext('2d')
    testContext?.drawImage(favicon, 0, 0, size, size)
    testCanvas.toDataURL('image/png')
    return favicon
  } catch {
    return null
  }
}

function ellipsizeCanvasText(context: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (context.measureText(text).width <= maxWidth) return text
  const ellipsis = '...'
  if (context.measureText(ellipsis).width > maxWidth) return ''

  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (context.measureText(`${text.slice(0, mid)}${ellipsis}`).width <= maxWidth) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return `${text.slice(0, low)}${ellipsis}`
}

function drawPreviewText(
  context: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
) {
  const clippedText = ellipsizeCanvasText(context, text, maxWidth)
  if (!clippedText) return
  context.fillText(clippedText, x, y)
}

function drawFallbackFavicon(context: CanvasRenderingContext2D, x: number, y: number, size: number) {
  const isDark = document.documentElement.classList.contains('dark')
  context.beginPath()
  context.arc(x + size / 2, y + size / 2, size * 0.38, 0, Math.PI * 2)
  context.fillStyle = isDark ? 'rgba(255, 255, 255, 0.38)' : '#9aa0a6'
  context.fill()
}

async function createHorizontalTabPreviewDataUrl(
  entry: {
    kind: 'single' | 'split'
    tab: {
      displayTitle?: string | null
      displayTitleSource?: BrowserTabDisplayTitleSource | null
      favicons: string[]
      tabId: number
      title: string
    }
    leaves: readonly { id: string; tabId: number }[]
  },
  allTabs: readonly {
    displayTitle?: string | null
    displayTitleSource?: BrowserTabDisplayTitleSource | null
    favicons: string[]
    tabId: number
    title: string
  }[],
  options: {
    activeCellId: string | null
    activeTabId: number | null
    height: number
    width: number
  },
): Promise<string | undefined> {
  const width = Math.max(1, Math.ceil(options.width))
  const height = Math.max(1, Math.ceil(options.height))
  const canvas = document.createElement('canvas')
  const scale = Math.min(2, window.devicePixelRatio || 1)
  canvas.width = Math.round(width * scale)
  canvas.height = Math.round(height * scale)
  const context = canvas.getContext('2d')
  if (!context) return undefined

  context.scale(scale, scale)
  const isDark = document.documentElement.classList.contains('dark')
  const activeSlotState = { activeCellId: options.activeCellId, activeTabId: options.activeTabId }
  const isActive = isTabSlotEntryActive(entry.leaves, activeSlotState)
  const activeBackground = readCssVariable('--window-c-tab-active-bg', isDark ? 'rgba(60, 60, 65, 0.7)' : 'rgba(255, 255, 255, 0.6)')
  const hoverBackground = readCssVariable('--window-c-tab-hover-bg', isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(255, 255, 255, 0.5)')
  const activeTextColor = readCssVariable('--window-c-tab-active-text', isDark ? '#ffffff' : '#000000')
  const inactiveTextColor = readCssVariable('--window-c-tab-inactive-text', isDark ? 'rgba(255, 255, 255, 0.7)' : '#000000')
  const faviconBg = readCssVariable(
    isActive ? '--window-c-tab-active-favicon-bg' : '--window-c-tab-favicon-bg',
    isDark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.06)',
  )

  context.beginPath()
  context.roundRect(0, 0, width, height, 10)
  context.fillStyle = isActive ? activeBackground : hoverBackground
  context.fill()

  context.font = '12px system-ui'
  context.textBaseline = 'middle'

  if (entry.kind === 'split') {
    const gap = 4
    const segmentWidth = Math.max(1, (width - gap * (entry.leaves.length - 1)) / entry.leaves.length)
    for (let index = 0; index < entry.leaves.length; index++) {
      const leaf = entry.leaves[index]
      const childTab = allTabs.find((candidate) => candidate.tabId === leaf.tabId)
      const childActive = isTabSlotLeafActive(leaf, activeSlotState)
      const x = index * (segmentWidth + gap)
      if (childActive) {
        context.beginPath()
        context.roundRect(x, 0, segmentWidth, height, 7)
        context.fillStyle = activeBackground
        context.fill()
      }
      const faviconSize = 10
      const faviconX = x + 6
      const faviconY = Math.max(0, (height - faviconSize) / 2)
      const favicon = await loadPreviewFavicon(childTab?.favicons[0] || '', faviconSize)
      if (favicon) {
        context.drawImage(favicon, faviconX, faviconY, faviconSize, faviconSize)
      } else {
        drawFallbackFavicon(context, faviconX, faviconY, faviconSize)
      }
      context.fillStyle = childActive ? activeTextColor : inactiveTextColor
      drawPreviewText(context, getBrowserTabChromeTitle(childTab), faviconX + faviconSize + 4, height / 2, Math.max(0, segmentWidth - faviconSize - 22))
    }
  } else {
    const faviconSize = 16
    const faviconX = 6
    const faviconY = Math.max(0, (height - faviconSize) / 2)
    context.beginPath()
    context.roundRect(faviconX - 1, faviconY - 1, faviconSize + 2, faviconSize + 2, 4)
    context.fillStyle = faviconBg
    context.fill()
    const favicon = await loadPreviewFavicon(entry.tab.favicons[0] || '', faviconSize)
    if (favicon) {
      context.drawImage(favicon, faviconX, faviconY, faviconSize, faviconSize)
    } else {
      drawFallbackFavicon(context, faviconX, faviconY, faviconSize)
    }
    context.fillStyle = isActive ? activeTextColor : inactiveTextColor
    drawPreviewText(context, getBrowserTabChromeTitle(entry.tab), faviconX + faviconSize + 6, height / 2, Math.max(0, width - faviconSize - 28))
  }

  try {
    return canvas.toDataURL('image/png')
  } catch {
    return undefined
  }
}

function createGroupPreviewDataUrl(group: TabGroup) {
  const label = `${group.name} (${group.tabIds.length})`
  const escaped = label
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="30" viewBox="0 0 180 30"><rect width="180" height="30" rx="9" fill="rgba(255,255,255,0.82)"/><text x="12" y="19" font-family="system-ui" font-size="12" font-weight="600" fill="#1f2328">${escaped}</text></svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

type HorizontalTabItemProps = {
  activeSlotState: ActiveSlotState
  allTabSlotEntriesRef: MutableRefObject<readonly HorizontalTabSlotEntry[]>
  dragSessionRef: MutableRefObject<HorizontalTabDragSession | null>
  draggingTabId: number | null
  entry: HorizontalTabSlotEntry
  handleCloseTab: (tabId: number, event: React.MouseEvent<HTMLButtonElement>) => void
  handleRenameTab: (tabId: number) => void
  handleSelectTab: (tabId: number, options?: BrowserTabSelectionOptions) => void
  handleShowTabContextMenu: (
    event: React.MouseEvent<HTMLElement>,
    tabId: number,
    group: TabGroup | null,
  ) => void
  isAgentClaimed: boolean
  isTabDragInProgress: boolean
  layoutWidth?: number
  popoverPreviewTabId: number | null
  readStableGroupRects: () => Map<string, HorizontalRect>
  refreshPreparedHorizontalGeometry: () => unknown
  reorderingTabId: number | null
  setDragSourceGroupPlaceholder: Dispatch<SetStateAction<HorizontalSourceGroupPlaceholder | null>>
  setTabElementRef: (tabId: number, element: HTMLElement | null) => void
  tabById: ReadonlyMap<number, BrowserTab>
  tabElementRefs: MutableRefObject<Map<number, HTMLElement>>
  tabGroup: TabGroup | null
  tabGroups: readonly TabGroup[]
  tabHoverCard: ReturnType<typeof useTabHoverCard>
  tabHoverCardActions: ReturnType<typeof useTabHoverCardActions>
  tabTitleEditing: TabTitleEditingController
  tabSlotEntriesRef: MutableRefObject<readonly HorizontalTabSlotEntry[]>
  tornOutTabId: number | null
}

type HorizontalTabItemElementCacheEntry = {
  activeLeafId: string
  allTabSlotEntriesRef: MutableRefObject<readonly HorizontalTabSlotEntry[]>
  dragSessionRef: MutableRefObject<HorizontalTabDragSession | null>
  entry: HorizontalTabSlotEntry
  handleCloseTab: (tabId: number, event: React.MouseEvent<HTMLButtonElement>) => void
  handleRenameTab: (tabId: number) => void
  handleSelectTab: (tabId: number, options?: BrowserTabSelectionOptions) => void
  handleShowTabContextMenu: (
    event: React.MouseEvent<HTMLElement>,
    tabId: number,
    group: TabGroup | null,
  ) => void
  isAgentClaimed: boolean
  isDraggingTab: boolean
  isPopoverPreviewTab: boolean
  isReorderingTab: boolean
  isTabDragInProgress: boolean
  isTornOutTab: boolean
  layoutWidth?: number
  node: ReactNode
  readStableGroupRects: () => Map<string, HorizontalRect>
  refreshPreparedHorizontalGeometry: () => unknown
  setDragSourceGroupPlaceholder: Dispatch<SetStateAction<HorizontalSourceGroupPlaceholder | null>>
  setTabElementRef: (tabId: number, element: HTMLElement | null) => void
  tabElementRefs: MutableRefObject<Map<number, HTMLElement>>
  tabGroup: TabGroup | null
  tabGroups: readonly TabGroup[]
  tabHoverCard: ReturnType<typeof useTabHoverCard>
  tabHoverCardActions: ReturnType<typeof useTabHoverCardActions>
  tabTitleEditing: TabTitleEditingController
  tabSlotEntriesRef: MutableRefObject<readonly HorizontalTabSlotEntry[]>
  splitChildSignature: string
}

function horizontalTabActiveSignature(
  entry: HorizontalTabSlotEntry,
  activeSlotState: ActiveSlotState,
): string {
  return findActiveTabSlotLeaf(entry.leaves, activeSlotState)?.id ?? ''
}

function splitChildTabSignature(
  entry: HorizontalTabSlotEntry,
  tabById: ReadonlyMap<number, BrowserTab>,
): string {
  if (entry.kind !== 'split') return ''
  return entry.leaves
    .map((leaf) => {
      const tab = tabById.get(leaf.tabId)
      return [
        leaf.id,
        leaf.tabId,
        getBrowserTabChromeTitle(tab),
        tab?.url ?? '',
        tab?.favicons[0] ?? '',
        tab?.audible === true ? 'audible' : 'silent',
      ].join('\u0000')
    })
    .join('\u0001')
}

function firstHorizontalTabItemCacheMissReason({
  activeLeafId,
  cached,
  dragSessionRef,
  draggingTabId,
  entry,
  handleCloseTab,
  handleRenameTab,
  handleSelectTab,
  handleShowTabContextMenu,
  isAgentClaimed,
  isTabDragInProgress,
  layoutWidth,
  popoverPreviewTabId,
  readStableGroupRects,
  reorderingTabId,
  refreshPreparedHorizontalGeometry,
  setDragSourceGroupPlaceholder,
  setTabElementRef,
  splitChildSignature,
  tabElementRefs,
  tabGroup,
  tabGroups,
  tabHoverCard,
  tabHoverCardActions,
  tabTitleEditing,
  tabId,
  tornOutTabId,
}: {
  activeLeafId: string
  cached: HorizontalTabItemElementCacheEntry | undefined
  dragSessionRef: MutableRefObject<HorizontalTabDragSession | null>
  draggingTabId: number | null
  entry: HorizontalTabSlotEntry
  handleCloseTab: (tabId: number, event: React.MouseEvent<HTMLButtonElement>) => void
  handleRenameTab: (tabId: number) => void
  handleSelectTab: (tabId: number, options?: BrowserTabSelectionOptions) => void
  handleShowTabContextMenu: (
    event: React.MouseEvent<HTMLElement>,
    tabId: number,
    group: TabGroup | null,
  ) => void
  isAgentClaimed: boolean
  isTabDragInProgress: boolean
  layoutWidth?: number
  popoverPreviewTabId: number | null
  readStableGroupRects: () => Map<string, HorizontalRect>
  reorderingTabId: number | null
  refreshPreparedHorizontalGeometry: () => unknown
  setDragSourceGroupPlaceholder: Dispatch<SetStateAction<HorizontalSourceGroupPlaceholder | null>>
  setTabElementRef: (tabId: number, element: HTMLElement | null) => void
  splitChildSignature: string
  tabElementRefs: MutableRefObject<Map<number, HTMLElement>>
  tabGroup: TabGroup | null
  tabGroups: readonly TabGroup[]
  tabHoverCard: ReturnType<typeof useTabHoverCard>
  tabHoverCardActions: ReturnType<typeof useTabHoverCardActions>
  tabTitleEditing: TabTitleEditingController
  tabId: number
  tornOutTabId: number | null
}): string {
  if (!cached) return 'cold'
  if (cached.activeLeafId !== activeLeafId) return 'activeLeaf'
  if (cached.entry !== entry) return 'entry'
  if (cached.layoutWidth !== layoutWidth) return 'layoutWidth'
  if (cached.splitChildSignature !== splitChildSignature) return 'splitChild'
  if (cached.tabGroup !== tabGroup) return 'tabGroup'
  if (cached.tabGroups !== tabGroups) return 'tabGroups'
  if (cached.tabHoverCard !== tabHoverCard) return 'tabHoverCard'
  if (cached.tabHoverCardActions !== tabHoverCardActions) return 'tabHoverCardActions'
  if (cached.tabTitleEditing !== tabTitleEditing) return 'tabTitleEditing'
  if (cached.handleSelectTab !== handleSelectTab) return 'handleSelect'
  if (cached.handleRenameTab !== handleRenameTab) return 'handleRename'
  if (cached.handleCloseTab !== handleCloseTab) return 'handleClose'
  if (cached.handleShowTabContextMenu !== handleShowTabContextMenu) return 'handleContextMenu'
  if (cached.isAgentClaimed !== isAgentClaimed) return 'agentClaimed'
  if (cached.setTabElementRef !== setTabElementRef) return 'setTabElementRef'
  if (cached.setDragSourceGroupPlaceholder !== setDragSourceGroupPlaceholder) return 'setDragSourceGroupPlaceholder'
  if (cached.readStableGroupRects !== readStableGroupRects) return 'readStableGroupRects'
  if (cached.refreshPreparedHorizontalGeometry !== refreshPreparedHorizontalGeometry) return 'refreshGeometry'
  if (cached.tabElementRefs !== tabElementRefs) return 'tabElementRefs'
  if (cached.dragSessionRef !== dragSessionRef) return 'dragSessionRef'
  if (cached.isTabDragInProgress !== isTabDragInProgress) return 'tabDragInProgress'
  if (cached.isDraggingTab !== (draggingTabId === tabId)) return 'draggingTab'
  if (cached.isPopoverPreviewTab !== (popoverPreviewTabId === tabId)) return 'popoverPreview'
  if (cached.isTornOutTab !== (tornOutTabId === tabId)) return 'tornOut'
  if (cached.isReorderingTab !== (reorderingTabId === tabId)) return 'reordering'
  return 'unknown'
}

const HorizontalTabItem = memo(function HorizontalTabItem({
  activeSlotState,
  allTabSlotEntriesRef,
  dragSessionRef,
  draggingTabId,
  entry,
  handleCloseTab,
  handleRenameTab,
  handleSelectTab,
  handleShowTabContextMenu,
  isAgentClaimed,
  isTabDragInProgress,
  layoutWidth,
  popoverPreviewTabId,
  readStableGroupRects,
  refreshPreparedHorizontalGeometry,
  reorderingTabId,
  setDragSourceGroupPlaceholder,
  setTabElementRef,
  tabById,
  tabElementRefs,
  tabGroup,
  tabGroups,
  tabHoverCard,
  tabHoverCardActions,
  tabTitleEditing,
  tabSlotEntriesRef,
  tornOutTabId,
}: HorizontalTabItemProps) {
  const tab = entry.tab
  const tabTitle = getBrowserTabChromeTitle(tab)
  const slotLeaves = entry.leaves
  const isSplitGroup = entry.kind === 'split'
  const favicon = tab.favicons[0] || ''
  const faviconSrc = getRenderableFaviconSrc(favicon)
  const isRadiusFavicon = isRadiusInternalPageFavicon(faviconSrc)
  const hoverPreviewItems = buildTabHoverCardPreviewItems(
    isSplitGroup ? slotLeaves.map((leaf) => tabById.get(leaf.tabId)) : [tab],
    { includeDefaultRows: isSplitGroup },
  )
  const isActiveSlot = isTabSlotEntryActive(slotLeaves, activeSlotState)
  recordBenchmarkEvent('tabsBar.horizontalTabItem.render', {
    active: isActiveSlot,
    split: isSplitGroup,
    tabId: tab.tabId,
  })
  const isTornOut = tornOutTabId === tab.tabId
  const isReordering = reorderingTabId === tab.tabId
  const inGroup = Boolean(tabGroup)
  const layoutWidthPx =
    typeof layoutWidth === 'number' && Number.isFinite(layoutWidth)
      ? `${roundToHundredth(layoutWidth)}px`
      : undefined
  const editingTitleValue =
    tabTitleEditing.editing?.tabId === tab.tabId
      ? tabTitleEditing.editing.value
      : null

  return (
    <div
      ref={(element) => setTabElementRef(tab.tabId, element)}
      className="tab"
      data-active={isActiveSlot}
      data-agent-claimed={isAgentClaimed ? 'true' : undefined}
      data-dragging={draggingTabId === tab.tabId ? 'true' : 'false'}
      data-hovered={
        !isTabDragInProgress &&
        popoverPreviewTabId === tab.tabId
          ? 'true'
          : 'false'
      }
      data-in-group={inGroup ? 'true' : 'false'}
      data-torn-out={isTornOut ? 'true' : 'false'}
      data-reordering={isReordering ? 'true' : 'false'}
      data-width-mode="auto"
      style={{
        position: 'relative',
        opacity: isTornOut || isReordering ? 0 : 1,
        flexBasis: isTornOut ? '0px' : layoutWidthPx,
        flexGrow: layoutWidthPx ? 0 : undefined,
        flexShrink: layoutWidthPx ? 0 : undefined,
        width: isTornOut ? '0px' : layoutWidthPx,
        marginLeft: isTornOut && !inGroup ? `${-TAB_GAP_PX / 2}px` : 0,
        marginRight: isTornOut && !inGroup ? `${-TAB_GAP_PX / 2}px` : 0,
        maxWidth: isTornOut ? '0px' : layoutWidthPx,
        minWidth: 0,
        paddingLeft: isTornOut ? 0 : undefined,
        paddingRight: isTornOut ? 0 : undefined,
        overflow: isTornOut ? 'hidden' : undefined,
        pointerEvents: isTornOut || isReordering ? 'none' : undefined,
      }}
      onMouseEnter={(event) => {
        if (dragSessionRef.current) {
          return
        }
        const hoverCardActionPayload = tabHoverCardActions.getActionPayload(tab)
        tabHoverCard.requestShow(event.currentTarget, {
          tabId: tab.tabId,
          title: tabTitle,
          url: tab.url || '',
          displayHost: isSplitGroup ? undefined : getTabHoverCardDisplayHost(tab),
          favicon: tab.favicons[0],
          items: hoverPreviewItems,
          ...hoverCardActionPayload,
          showBookmarkAction: isSplitGroup
            ? false
            : hoverCardActionPayload.showBookmarkAction,
        })
      }}
      onMouseLeave={() => {
        tabHoverCard.scheduleHide()
      }}
    >
      {(!inGroup || isActiveSlot) && (
        <>
          <div className="tab-flare tab-flare-left">
            <svg viewBox="0 0 22 22" preserveAspectRatio="none">
              <path d="M22 22 L22 0 C22 20 20 22 0 22 Z" />
            </svg>
          </div>
          <div className="tab-flare tab-flare-right">
            <svg viewBox="0 0 22 22" preserveAspectRatio="none">
              <path d="M0 22 L0 0 C0 20 2 22 22 22 Z" />
            </svg>
          </div>
        </>
      )}
      {isActiveSlot && (
        <div
          className="tab-active-bg"
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            bottom: -4,
            borderRadius: '10px 10px 0 0',
            zIndex: -1,
          }}
        />
      )}
      <div
        role="button"
        tabIndex={0}
        onClick={() => handleSelectTab(tab.tabId)}
        onDoubleClick={(event) => {
          if (isSplitGroup) return
          event.preventDefault()
          event.stopPropagation()
          handleRenameTab(tab.tabId)
        }}
        onContextMenu={(event) => handleShowTabContextMenu(event, tab.tabId, tabGroup)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          handleSelectTab(tab.tabId)
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) {
            return
          }
          event.stopPropagation()
          tabHoverCard.hide()
          const tabElement = tabElementRefs.current.get(tab.tabId) ?? null
          const tabRect = tabElement?.getBoundingClientRect() ?? event.currentTarget.getBoundingClientRect()
          setDragSourceGroupPlaceholder(tabGroup
            ? buildHorizontalDragSourceGroupPlaceholder({
                entries: tabGroup.pinned ? allTabSlotEntriesRef.current : tabSlotEntriesRef.current,
                entry,
                getEntryTabIds: (candidate) => candidate.leaves.map((leaf) => leaf.tabId),
                getTabId: (candidate) => candidate.tab.tabId,
                group: tabGroup,
              })
            : null)
          handleSelectTab(tab.tabId)
          dragSessionRef.current = {
            dragStage: 'pressed',
            draggedTabIds: entry.leaves.map((leaf) => leaf.tabId),
            latestScreenPoint: getScreenPointFromPointer(event),
            previewSessionId: null,
            pointerId: event.pointerId,
            lastClientX: event.clientX,
            candidateTarget: null,
            groupGeometryReady: true,
            groupPreviewDirection: null,
            lastTargetIndex: null,
            previewTargetGroupId: tabGroups.find((group) => group.tabIds.includes(tab.tabId))?.id ?? null,
            sourceGroupId: tabGroup?.id ?? null,
            sourceGroupPinned: tabGroup?.pinned === true,
            startX: event.clientX,
            startY: event.clientY,
            stableGroupRects: readStableGroupRects(),
            tabId: tab.tabId,
            tabRect,
            lastExitedGroupId: null,
            pinnedDropIndex: null,
            previewBeginInFlight: false,
            sourcePinned: false,
          }
          refreshPreparedHorizontalGeometry()
        }}
        style={{
          position: 'relative',
          zIndex: 1,
          pointerEvents: 'auto',
          cursor: 'pointer',
          width: '100%',
          height: '100%',
          minWidth: 0,
          display: 'flex',
          alignItems: 'center',
          WebkitAppRegion: 'no-drag',
        } as CSSProperties}
      >
        {isSplitGroup ? (
          <div className="tab-split-group">
            {slotLeaves.map((leaf) => {
              const childTab = tabById.get(leaf.tabId)
              const childTitle = getBrowserTabChromeTitle(childTab)
              const childFavicon = childTab?.favicons[0] || ''
              const childFaviconSrc = getRenderableFaviconSrc(childFavicon)
              const childIsRadiusFavicon = isRadiusInternalPageFavicon(childFaviconSrc)
              const childActive = isTabSlotLeafActive(leaf, activeSlotState)
              const childEditingTitleValue =
                tabTitleEditing.editing?.tabId === leaf.tabId
                  ? tabTitleEditing.editing.value
                  : null
              const childFaviconNode = (
                <span
                  className="tab-split-favicon"
                  data-has-image={childFaviconSrc ? 'true' : 'false'}
                  data-chat-app-favicon={isChatAppFavicon(childFaviconSrc || '') || undefined}
                  data-radius-internal-favicon={childIsRadiusFavicon ? 'true' : undefined}
                >
                  {childFaviconSrc ? (
                    <img src={childFaviconSrc} alt="" />
                  ) : (
                    <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor">
                      <circle cx="5" cy="5" r="4" opacity="0.3" />
                    </svg>
                  )}
                </span>
              )
              return (
                <div
                  key={leaf.id}
                  className="tab-split-segment"
                  data-active={childActive ? 'true' : 'false'}
                  onContextMenu={(event) => handleShowTabContextMenu(event, leaf.tabId, tabGroup)}
                >
                  <span className="tab-split-favicon-stack">
                    {childEditingTitleValue !== null ? (
                      childFaviconNode
                    ) : (
                      <button
                        type="button"
                        className="tab-split-favicon-button"
                        tabIndex={-1}
                        onPointerDown={(event) => {
                          if (event.button !== 0) return
                          event.stopPropagation()
                          handleSelectTab(leaf.tabId, { focusedCellId: leaf.id })
                        }}
                        onClick={(event) => {
                          event.stopPropagation()
                        }}
                        onDoubleClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          handleRenameTab(leaf.tabId)
                        }}
                        aria-label={`Focus split tab ${childTitle}`}
                      >
                        {childFaviconNode}
                      </button>
                    )}
                    <TabTerminalCommandIndicator
                      tabId={leaf.tabId}
                      className="tab-audio-indicator tab-terminal-command-indicator--after-favicon"
                    />
                  </span>
                  {childEditingTitleValue !== null ? (
                    <div
                      className="tab-split-focus tab-split-focus--editing"
                      onClick={(event) => event.stopPropagation()}
                      onPointerDown={(event) => event.stopPropagation()}
                    >
                      <TabTitleInlineEditor
                        ariaLabel="Tab name"
                        className="tab-split-title tab-title-input"
                        value={childEditingTitleValue}
                        onCancel={() => tabTitleEditing.onCancel(leaf.tabId)}
                        onChange={(value) => tabTitleEditing.onChange(leaf.tabId, value)}
                        onCommit={(value) => tabTitleEditing.onCommit(leaf.tabId, value)}
                      />
                      <TabAudioIndicator
                        audible={childTab?.audible === true}
                        muted={childTab?.muted === true}
                        className="tab-audio-indicator"
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="tab-split-focus"
                      onPointerDown={(event) => {
                        if (event.button !== 0) return
                        event.stopPropagation()
                        handleSelectTab(leaf.tabId, { focusedCellId: leaf.id })
                      }}
                      onClick={(event) => {
                        event.stopPropagation()
                      }}
                      onDoubleClick={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        handleRenameTab(leaf.tabId)
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter' && event.key !== ' ') return
                        event.preventDefault()
                        event.stopPropagation()
                        handleSelectTab(leaf.tabId, { focusedCellId: leaf.id })
                      }}
                      aria-label={`Focus split tab ${childTitle}`}
                    >
                      <BrowserChromeTitleText
                        animateFromNewChat={shouldAnimateBrowserTabChromeTitle(childTab)}
                        animationIdentity={getBrowserTabChromeTitleAnimationIdentity(childTab)}
                        className="tab-split-title"
                        diffStats={getBrowserTabChromeDiffStats(childTab)}
                        title={childTitle}
                      />
                      <TabAudioIndicator
                        audible={childTab?.audible === true}
                        muted={childTab?.muted === true}
                        className="tab-audio-indicator"
                      />
                    </button>
                  )}
                  <button
                    type="button"
                    className="tab-split-close"
                    onPointerDown={(event) => {
                      event.stopPropagation()
                    }}
                    onClick={(event) => handleCloseTab(leaf.tabId, event)}
                    aria-label={`Close split tab ${childTitle}`}
                    style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
                  >
                    <svg width="14" height="14" viewBox="0 0 8 8" fill="currentColor">
                      <path d="M4.7 4l2.15-2.15a.5.5 0 0 0-.7-.7L4 3.29 1.85 1.15a.5.5 0 1 0-.7.7L3.29 4 1.15 6.15a.5.5 0 0 0 .7.7L4 4.71l2.15 2.14a.5.5 0 0 0 .7-.7L4.71 4z" />
                    </svg>
                  </button>
                </div>
              )
            })}
          </div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', width: '100%', minWidth: 0 }}>
            <span className="tab-favicon-stack">
              <span
                className="tab-favicon"
                data-has-image={faviconSrc ? 'true' : 'false'}
                data-chat-app-favicon={isChatAppFavicon(faviconSrc || '') || undefined}
                data-radius-internal-favicon={isRadiusFavicon ? 'true' : undefined}
              >
                {faviconSrc ? (
                  <img
                    src={faviconSrc}
                    alt=""
                    style={{ width: 18, height: 18, objectFit: 'cover', borderRadius: 3 }}
                  />
                ) : (
                  <svg width="12" height="12" viewBox="0 0 10 10" fill="currentColor">
                    <circle cx="5" cy="5" r="4" opacity="0.3" />
                  </svg>
                )}
              </span>
              <TabTerminalCommandIndicator
                tabId={tab.tabId}
                className="tab-audio-indicator tab-terminal-command-indicator--after-favicon"
              />
            </span>
            <span className="tab-title-cluster">
              {editingTitleValue !== null ? (
                <TabTitleInlineEditor
                  ariaLabel="Tab name"
                  className="tab-title tab-title-input"
                  value={editingTitleValue}
                  onCancel={() => tabTitleEditing.onCancel(tab.tabId)}
                  onChange={(value) => tabTitleEditing.onChange(tab.tabId, value)}
                  onCommit={(value) => tabTitleEditing.onCommit(tab.tabId, value)}
                />
              ) : (
                <BrowserChromeTitleText
                  animateFromNewChat={shouldAnimateBrowserTabChromeTitle(tab)}
                  animationIdentity={getBrowserTabChromeTitleAnimationIdentity(tab)}
                  className="tab-title"
                  diffStats={getBrowserTabChromeDiffStats(tab)}
                  title={tabTitle}
                />
              )}
              <TabAudioIndicator
                audible={tab.audible === true}
                muted={tab.muted === true}
                className="tab-audio-indicator"
              />
            </span>
          </div>
        )}
        {!isSplitGroup && (
          <button
            type="button"
            className="tab-close"
            onPointerDown={(event) => {
              event.stopPropagation()
            }}
            onClick={(event) => {
              const targetLeaf =
                findActiveTabSlotLeaf(slotLeaves, activeSlotState) ??
                slotLeaves[0]
              handleCloseTab(targetLeaf?.tabId ?? tab.tabId, event)
            }}
            aria-label="Close tab"
            style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
          >
            <svg width="14" height="14" viewBox="0 0 8 8" fill="currentColor">
              <path d="M4.7 4l2.15-2.15a.5.5 0 0 0-.7-.7L4 3.29 1.85 1.15a.5.5 0 1 0-.7.7L3.29 4 1.15 6.15a.5.5 0 0 0 .7.7L4 4.71l2.15 2.14a.5.5 0 0 0 .7-.7L4.71 4z" />
            </svg>
          </button>
        )}
      </div>
    </div>
  )
}, (previous, next) => {
  const tabId = previous.entry.tab.tabId
  return previous.entry === next.entry &&
    previous.tabGroup === next.tabGroup &&
    splitChildTabSignature(previous.entry, previous.tabById) ===
      splitChildTabSignature(next.entry, next.tabById) &&
    previous.tabHoverCard === next.tabHoverCard &&
    previous.tabHoverCardActions === next.tabHoverCardActions &&
    previous.tabTitleEditing === next.tabTitleEditing &&
    previous.handleSelectTab === next.handleSelectTab &&
    previous.handleRenameTab === next.handleRenameTab &&
    previous.handleCloseTab === next.handleCloseTab &&
    previous.handleShowTabContextMenu === next.handleShowTabContextMenu &&
    previous.isAgentClaimed === next.isAgentClaimed &&
    previous.setTabElementRef === next.setTabElementRef &&
    previous.setDragSourceGroupPlaceholder === next.setDragSourceGroupPlaceholder &&
    previous.readStableGroupRects === next.readStableGroupRects &&
    previous.refreshPreparedHorizontalGeometry === next.refreshPreparedHorizontalGeometry &&
    previous.tabElementRefs === next.tabElementRefs &&
    previous.allTabSlotEntriesRef === next.allTabSlotEntriesRef &&
    previous.tabSlotEntriesRef === next.tabSlotEntriesRef &&
    previous.tabGroups === next.tabGroups &&
    previous.dragSessionRef === next.dragSessionRef &&
    previous.isTabDragInProgress === next.isTabDragInProgress &&
    previous.draggingTabId === next.draggingTabId &&
    (previous.popoverPreviewTabId === tabId) === (next.popoverPreviewTabId === tabId) &&
    (previous.tornOutTabId === tabId) === (next.tornOutTabId === tabId) &&
    (previous.reorderingTabId === tabId) === (next.reorderingTabId === tabId) &&
    horizontalTabActiveSignature(previous.entry, previous.activeSlotState) ===
      horizontalTabActiveSignature(next.entry, next.activeSlotState)
})

export const TabsBar = memo(function TabsBar() {
  const renderStartedAtMs = window.performance.now()
  const {
    tabs,
    tabGroups,
    editingTabGroupId,
    tabSlots,
    activeTabId,
    activeCellId,
    addTab,
    addTabToRight,
    addTabToGroupRight,
    getWebContentsById,
    beginTabGroupTearOutPreview,
    beginTabTearOutLift,
    beginTabTearOutPreview,
    cancelTabTearOutPreview,
    commitTabTearOut,
    reorderTab,
    reorderTabBlock,
    reorderTabGroup,
    returnTabTearOutToDockedReplica,
    setActiveTab,
    setTabPinned,
    splitTabWithTab,
    splitTabWithNewTab,
    moveSplitTab,
    separateTabFromSplit,
    removeTab,
    commitTabGroupTearOut,
    closeOtherTabs,
    closeTabsOutsideGroup,
    closeTabsToRight,
    closeTabsToRightOfGroup,
    createGroupWithTab,
    createWorktreeFromProjectGroup,
    deleteWorktreeFromProjectGroup,
    addTabToGroup,
    duplicateTab,
    setTabTitleOverride,
    renameTabGroup,
    reload,
    restoreRecentlyClosedEntry,
    restoreLastRecentlyClosedEntry,
    toggleTabGroupCollapsed,
    setTabGroupPinned,
    setTabMuted,
    ungroupTab,
    ungroupTabGroup,
    stopTabMediaCapture,
    deleteTabGroup,
    setEditingTabGroupId,
    updateTabTearOutPreview,
    popoverPreviewTabId,
    setPopoverPreviewTabId,
  } = useTabsBar()
  const getFinderTargetState = useTabFinderTargetStateGetter()
  const tabHoverCard = useTabHoverCard()
  const tabHoverCardActions = useTabHoverCardActions()
  /**
   * rAF-coalesced wrapper around `updateTabTearOutPreview`. Pointermove
   * events on macOS can fire at 1000+Hz with high-end mice; firing one
   * IPC + main hit-test + native panel update per pointer event puts
   * unnecessary load on every step of the chain (visible as judder on
   * the cross-window hover path). Coalescing to once-per-frame matches
   * the native panel's 60-120Hz repaint rate without losing fidelity.
   */
  const pendingPreviewUpdateRef = useRef<{
    previewSessionId: string
    pointer: { x: number; y: number }
    options?: Parameters<typeof updateTabTearOutPreview>[2]
  } | null>(null)
  const previewUpdateRafRef = useRef<number | null>(null)
  const flushPreviewUpdate = useCallback(() => {
    previewUpdateRafRef.current = null
    const pending = pendingPreviewUpdateRef.current
    if (!pending) return
    pendingPreviewUpdateRef.current = null
    void updateTabTearOutPreview(pending.previewSessionId, pending.pointer, pending.options)
  }, [updateTabTearOutPreview])
  const scheduleUpdatePreview = useCallback(
    (
      previewSessionId: string,
      pointer: { x: number; y: number },
      options?: Parameters<typeof updateTabTearOutPreview>[2],
    ) => {
      // Latest-write-wins: a fresh pointer always supersedes the buffered
      // one. Phase changes (lifting ↔ reordering) are infrequent enough
      // that it's safe to drop the previous buffered options too.
      pendingPreviewUpdateRef.current = { previewSessionId, pointer, options }
      if (previewUpdateRafRef.current !== null) return
      previewUpdateRafRef.current = window.requestAnimationFrame(flushPreviewUpdate)
    },
    [flushPreviewUpdate],
  )
  useEffect(() => {
    return () => {
      if (previewUpdateRafRef.current !== null) {
        window.cancelAnimationFrame(previewUpdateRafRef.current)
        previewUpdateRafRef.current = null
      }
      pendingPreviewUpdateRef.current = null
    }
  }, [])
  const [draggingTabId, setDraggingTabId] = useState<number | null>(null)
  const [tornOutTabId, setTornOutTabId] = useState<number | null>(null)
  /**
   * Currently in-strip reorder target, or null. Distinct from `tornOutTabId`:
   * - `reorderingTabId`: slot stays at full width, tab content is hidden,
   *   panel overlays at pointer X. Reorders trigger neighbour reflow.
   * - `tornOutTabId`: slot collapses to width 0, panel transitions to
   *   lifted preview state. Used during the tear-out lift + commit.
   * Exactly one of these is non-null while a drag is in flight.
   */
  const [reorderingTabId, setReorderingTabId] = useState<number | null>(null)
  const [draggingGroupId, setDraggingGroupId] = useState<string | null>(null)
  const [reorderingGroupId, setReorderingGroupId] = useState<string | null>(null)
  const [pinnedDropTargetActive, setPinnedDropTargetActive] = useState(false)
  const [pinnedDropPreviewIndex, setPinnedDropPreviewIndex] = useState<number | null>(null)
  const [unpinnedPreviewTabId, setUnpinnedPreviewTabId] = useState<number | null>(null)
  const [horizontalReorderPreviewState, setHorizontalReorderPreviewState] =
    useState<HorizontalReorderPreviewState | null>(null)
  const [dragSourceGroupPlaceholder, setDragSourceGroupPlaceholder] =
    useState<HorizontalSourceGroupPlaceholder | null>(null)
  /**
   * Cross-window tear-out hover state. When another window's tear-out is
   * hovering this window's tab bar, main fires `target-hover-enter`/update
   * and we open a phantom insertion-gap slot at `insertionIndex`. Cleared
   * on `target-hover-leave` or after the commit splice runs.
   */
  const [hoverInsertionState, setHoverInsertionState] = useState<{
    previewSessionId: string
    insertionIndex: number
    /** Slot size in CSS px — width for the horizontal strip. */
    slotSizePx: number
    group?: import('@shared/tabs/tab-tearout').TearOutGroupSnapshot
    tab: import('@shared/tabs/tab-tearout').TearOutTargetTabSnapshot
  } | null>(null)
  const activeSlotState = useMemo(
    () => ({ activeCellId, activeTabId }),
    [activeCellId, activeTabId],
  )
  const agentClaimedTabIds = useAgentClaimedTabIds()
  const agentClaimedGroupIds = useMemo(() => {
    const groupIds = new Set<string>()
    for (const group of tabGroups) {
      if (group.tabIds.some((tabId) => agentClaimedTabIds.has(tabId))) {
        groupIds.add(group.id)
      }
    }
    return groupIds
  }, [agentClaimedTabIds, tabGroups])
  const [horizontalLayoutContainerWidth, setHorizontalLayoutContainerWidth] = useState<number | null>(null)
  const handleHorizontalLayoutContainerWidthChange = useCallback((width: number) => {
    const roundedWidth = Math.round(width * 100) / 100
    setHorizontalLayoutContainerWidth((previous) => {
      if (previous !== null && Math.abs(previous - roundedWidth) < 0.5) return previous
      return roundedWidth
    })
  }, [])
  const tabById = useMemo(
    () => benchmarkTime('tabsBar.memo.tabById', () => new Map(tabs.map((tab) => [tab.tabId, tab])), {
      tabCount: tabs.length,
    }),
    [tabs],
  )
  const [editingTabTitle, setEditingTabTitle] = useState<TabTitleEditingState | null>(null)
  const activeEditingTabTitle =
    editingTabTitle && tabById.has(editingTabTitle.tabId)
      ? editingTabTitle
      : null
  const {
    applyGroupPreviewCandidate,
    commitPendingGroupDrop,
    pendingGroupDrop,
    pendingGroupDropRef,
    updatePendingGroupDrop,
  } = useHorizontalPendingGroupDrop({
    addTabToGroup,
    ungroupTab,
  })
  const pinningPreviewTabId = pinnedDropTargetActive ? draggingTabId : null
  const {
    allTabSlotEntries,
    groupedTabItemsWithPhantom,
    horizontalLayout,
    horizontalMotionContext,
    horizontalTabItems,
    pinnedTabSlotEntries,
    tabSlotEntries,
  } = useHorizontalLayoutState({
    activeCellId,
    activeTabId,
    containerWidth: horizontalLayoutContainerWidth,
    draggingGroupId,
    horizontalReorderPreviewState,
    hoverInsertionState,
    pendingGroupDrop,
    pinningPreviewTabId,
    pinnedPreviewTabId: unpinnedPreviewTabId,
    reorderingGroupId,
    reorderingTabId,
    sourceGroupPlaceholder: dragSourceGroupPlaceholder,
    tabGroups,
    tabs,
    tabSlots,
  })
  const allTabSlotEntriesRef = useRef<readonly HorizontalTabSlotEntry[]>(allTabSlotEntries)
  allTabSlotEntriesRef.current = allTabSlotEntries
  const tabSlotEntriesRef = useRef<readonly HorizontalTabSlotEntry[]>(tabSlotEntries)
  tabSlotEntriesRef.current = tabSlotEntries
  const horizontalTabItemElementCacheRef = useRef(new Map<number, HorizontalTabItemElementCacheEntry>())
  useEffect(() => {
    const liveTabIds = new Set<number>()
    for (const entry of allTabSlotEntries) {
      liveTabIds.add(entry.tab.tabId)
    }
    for (const tabId of horizontalTabItemElementCacheRef.current.keys()) {
      if (!liveTabIds.has(tabId)) {
        horizontalTabItemElementCacheRef.current.delete(tabId)
      }
    }
  }, [allTabSlotEntries])
  const pinnedTabGroups = useMemo(
    () => tabGroups.filter((group) => group.pinned),
    [tabGroups],
  )
  const visualPinnedTabGroups = useMemo(
    () => projectHorizontalTabGroupsForPreview(pinnedTabGroups, pendingGroupDrop),
    [pendingGroupDrop, pinnedTabGroups],
  )
  const horizontalPinnedGroupItems = useMemo<HorizontalGroupRenderItem[]>(() => benchmarkTime('tabsBar.memo.pinnedGroupItems', () => {
    if (visualPinnedTabGroups.length === 0) return []
    const pinnedGroupTabIds = new Set(visualPinnedTabGroups.flatMap((group) => group.tabIds))
    const pendingPinnedTargetTabId =
      pendingGroupDrop?.targetGroupId &&
      visualPinnedTabGroups.some((group) => group.id === pendingGroupDrop.targetGroupId)
        ? pendingGroupDrop.tabId
        : null
    const pinnedGroupEntries = allTabSlotEntries.filter((entry) =>
      entry.leaves.some((leaf) => pinnedGroupTabIds.has(leaf.tabId)) &&
      !entry.leaves.some((leaf) => leaf.tabId === pinningPreviewTabId) &&
      (
        !entry.tab.pinned ||
        entry.leaves.some((leaf) => leaf.tabId === pendingPinnedTargetTabId)
      ),
    )
    const items = buildGroupedTabRenderItems(
      pinnedGroupEntries,
      visualPinnedTabGroups,
      (entry) => entry.tab.tabId,
    ).filter((item): item is HorizontalGroupRenderItem => item.kind === 'group')
    const sourcePinnedPlaceholder =
      pendingGroupDrop &&
      dragSourceGroupPlaceholder?.group.pinned &&
      dragSourceGroupPlaceholder.group.id === pendingGroupDrop.sourceGroupId &&
      !items.some((item) => item.group.id === dragSourceGroupPlaceholder.group.id)
        ? dragSourceGroupPlaceholder
        : null
    if (!sourcePinnedPlaceholder) return items

    const placeholderItem: HorizontalGroupRenderItem = {
      kind: 'group',
      group: {
        ...sourcePinnedPlaceholder.group,
        collapsed: true,
        tabIds: [],
      },
      representativeTab: null,
      tabs: [],
    }
    const placeholderIndex = pinnedTabGroups.findIndex((group) => group.id === sourcePinnedPlaceholder.group.id)
    const next = [...items]
    next.splice(Math.max(0, placeholderIndex < 0 ? next.length : placeholderIndex), 0, placeholderItem)
    return next
  }, {
    pinnedGroupCount: visualPinnedTabGroups.length,
    slotCount: allTabSlotEntries.length,
  }), [allTabSlotEntries, dragSourceGroupPlaceholder, pendingGroupDrop, pinnedTabGroups, pinningPreviewTabId, visualPinnedTabGroups])
  const {
    computeGroupReorderTargetIndex,
    computeReorderTargetIndex,
    groupElementRefs,
    horizontalGroupSurfaceElementRefs,
    horizontalSlotElementRefs,
    readDraggedTabClientRect,
    readDraggedTabSlotScreenRect,
    readHorizontalGroupTabSlots,
    readPreparedHorizontalTabOrderIndex,
    readStableGroupRects,
    refreshPreparedHorizontalGeometry,
    setGroupElementRef,
    setGroupSurfaceElementRef,
    setTabElementRef,
    tabElementRefs,
    tabStripRef,
  } = useHorizontalDragGeometry({
    horizontalTabItems,
    hoverInsertionState,
    onLayoutContainerWidthChange: handleHorizontalLayoutContainerWidthChange,
    tabSlotEntries,
    tornOutTabId,
  })
  const horizontalLayoutSlotByKey = useMemo(
    () => new Map(horizontalLayout.slots.map((slot) => [slot.key, slot])),
    [horizontalLayout.slots],
  )

  const horizontalTabLayoutWidthById = useMemo(() => {
    const widths = new Map<number, number>()
    for (const slot of horizontalLayout.slots) {
      if (slot.kind === 'tab') {
        const tabId = slot.entry?.tab.tabId
        if (typeof tabId === 'number') widths.set(tabId, slot.layout.width)
        continue
      }
      if (slot.kind !== 'group' || !slot.groupLayout) continue
      for (const tabId of slot.groupLayout.visibleTabIds) {
        widths.set(tabId, slot.groupLayout.tabWidth)
      }
    }
    return widths
  }, [horizontalLayout.slots])
  const [horizontalDragGhost, setHorizontalDragGhost] = useState<HorizontalDragGhost | null>(null)
  const horizontalDragGhostStateRef = useRef<HorizontalDragGhost | null>(null)
  const horizontalDragGhostElementRef = useRef<HTMLDivElement | null>(null)
  const horizontalDragGhostGrabRatioRef = useRef(0.5)
  const horizontalDragGhostPointerClientXRef = useRef(0)
  const [horizontalGroupDragGhost, setHorizontalGroupDragGhost] = useState<HorizontalGroupDragGhost | null>(null)
  const horizontalGroupDragGhostElementRef = useRef<HTMLDivElement | null>(null)
  const horizontalGroupDragGhostStartClientXRef = useRef(0)
  const horizontalGroupDragGhostPointerClientXRef = useRef(0)
  const profileBadgeRef = useRef<HTMLDivElement | null>(null)
  const pinnedTabElementRefs = useRef(new Map<number, HTMLElement>())
  const [horizontalPinnedDragGhost, setHorizontalPinnedDragGhost] =
    useState<HorizontalPinnedDragGhost | null>(null)
  const horizontalPinnedDragGhostRef = useRef<HorizontalPinnedDragGhost | null>(null)
  const previousHorizontalPinnedRectsRef = useRef(new Map<number, HorizontalPinnedMotionRect>())
  const activeHorizontalPinnedAnimationsRef = useRef(new Map<number, Animation>())
  const [horizontalPinnedGroupCloseStates, setHorizontalPinnedGroupCloseStates] =
    useState<Record<string, HorizontalPinnedGroupCloseState>>({})
  const horizontalPinnedGroupCloseFrameIdsRef = useRef(new Map<string, number>())
  const horizontalPinnedGroupCloseTimeoutIdsRef = useRef(new Map<string, number>())

  useTabsBarRenderCauseDiagnostics({
    activeCellId,
    activeTabId,
    addTab,
    addTabToGroup,
    addTabToGroupRight,
    addTabToRight,
    allTabSlotEntries,
    beginTabGroupTearOutPreview,
    beginTabTearOutLift,
    beginTabTearOutPreview,
    cancelTabTearOutPreview,
    closeOtherTabs,
    closeTabsOutsideGroup,
    closeTabsToRight,
    closeTabsToRightOfGroup,
    commitTabGroupTearOut,
    commitTabTearOut,
    createGroupWithTab,
    deleteTabGroup,
    duplicateTab,
    draggingGroupId,
    draggingTabId,
    dragSourceGroupPlaceholder,
    editingTabGroupId,
    getFinderTargetState,
    groupedTabItemsWithPhantom,
    horizontalDragGhost,
    horizontalGroupDragGhost,
    horizontalLayout,
    horizontalLayoutContainerWidth,
    horizontalLayoutSlotByKey,
    horizontalMotionContext,
    horizontalPinnedDragGhost,
    horizontalPinnedGroupCloseStates,
    horizontalTabItems,
    horizontalTabLayoutWidthById,
    horizontalReorderPreviewState,
    hoverInsertionState,
    pendingGroupDrop,
    pinnedDropPreviewIndex,
    pinnedTabSlotEntries,
    pinnedDropTargetActive,
    popoverPreviewTabId,
    reorderingGroupId,
    reorderingTabId,
    reload,
    removeTab,
    renameTabGroup,
    reorderTab,
    reorderTabBlock,
    reorderTabGroup,
    restoreLastRecentlyClosedEntry,
    returnTabTearOutToDockedReplica,
    setActiveTab,
    setEditingTabGroupId,
    setPopoverPreviewTabId,
    setTabGroupPinned,
    setTabMuted,
    setTabPinned,
    splitTabWithTab,
    moveSplitTab,
    stopTabMediaCapture,
    tabById,
    tabHoverCard,
    tabHoverCardActions,
    tabGroups,
    tabs,
    tabSlotEntries,
    tabSlots,
    tornOutTabId,
    toggleTabGroupCollapsed,
    unpinnedPreviewTabId,
    ungroupTab,
    ungroupTabGroup,
    updateTabTearOutPreview,
  })

  useEffect(() => {
    const frameIds = horizontalPinnedGroupCloseFrameIdsRef.current
    const timeoutIds = horizontalPinnedGroupCloseTimeoutIdsRef.current
    return () => {
      for (const frameId of frameIds.values()) {
        window.cancelAnimationFrame(frameId)
      }
      frameIds.clear()
      for (const timeoutId of timeoutIds.values()) {
        window.clearTimeout(timeoutId)
      }
      timeoutIds.clear()
    }
  }, [])

  const setProfileBadgeElement = useCallback((element: HTMLDivElement | null) => {
    profileBadgeRef.current = element
  }, [])

  const setPinnedTabElementRef = useCallback((tabId: number, element: HTMLElement | null) => {
    if (element) {
      pinnedTabElementRefs.current.set(tabId, element)
    } else {
      pinnedTabElementRefs.current.delete(tabId)
    }
  }, [])

  const readPinnedDropZoneClientRect = useCallback((): DOMRect | null => {
    return profileBadgeRef.current?.getBoundingClientRect() ?? null
  }, [])

  const readPinnedDropInsertionIndex = useCallback(
    (
      pointer: { clientX: number },
      options: { draggedTabId?: number | null; sourcePinned?: boolean } = {},
    ): number | null => {
      const zoneRect = readPinnedDropZoneClientRect()
      if (!zoneRect) return null
      const draggedTabId = options.draggedTabId ?? null
      const pinnedEntries = pinnedTabSlotEntries.filter((entry) =>
        !(options.sourcePinned && entry.leaves.some((leaf) => leaf.tabId === draggedTabId)),
      )
      for (let index = 0; index < pinnedEntries.length; index += 1) {
        const tabId = pinnedEntries[index].tab.tabId
        const rect = pinnedTabElementRefs.current.get(tabId)?.getBoundingClientRect()
        if (!rect) continue
        if (pointer.clientX < rect.left + rect.width / 2) {
          return index
        }
      }
      return pinnedEntries.length
    },
    [pinnedTabSlotEntries, readPinnedDropZoneClientRect],
  )

  const readUnpinnedDropInsertionIndex = useCallback(
    (pointer: { clientX: number }, draggedTabId: number): number => {
      let insertionIndex = 0
      for (const entry of tabSlotEntries) {
        if (entry.leaves.some((leaf) => leaf.tabId === draggedTabId)) continue
        const rect = tabElementRefs.current.get(entry.tab.tabId)?.getBoundingClientRect()
        if (!rect) {
          insertionIndex += entry.leaves.length
          continue
        }
        if (pointer.clientX < rect.left + rect.width / 2) {
          return insertionIndex
        }
        insertionIndex += entry.leaves.length
      }
      return insertionIndex
    },
    [tabElementRefs, tabSlotEntries],
  )

  const horizontalPinnedAreaTabCountExcluding = useCallback(
    (tabIds: ReadonlySet<number> = new Set()) => {
      const pinnedGroupTabIds = new Set<number>()
      for (const group of tabGroups) {
        if (!group.pinned) continue
        for (const groupTabId of group.tabIds) {
          pinnedGroupTabIds.add(groupTabId)
        }
      }

      let count = 0
      for (const tab of tabs) {
        if (tabIds.has(tab.tabId)) continue
        if (tab.pinned || pinnedGroupTabIds.has(tab.tabId)) count += 1
      }
      return count
    },
    [tabGroups, tabs],
  )

  const reorderHorizontalUnpinnedBlock = useCallback(
    (tabIds: readonly number[], targetIndex: number) => {
      reorderTabBlock(tabIds, horizontalPinnedAreaTabCountExcluding(new Set(tabIds)) + targetIndex)
    },
    [horizontalPinnedAreaTabCountExcluding, reorderTabBlock],
  )

  const reorderHorizontalUnpinnedGroup = useCallback(
    (groupId: string, targetIndex: number) => {
      const group = tabGroups.find((candidate) => candidate.id === groupId)
      if (!group) {
        reorderTabGroup(groupId, horizontalPinnedAreaTabCountExcluding() + targetIndex)
        return
      }
      const visibleGroupTabIds = horizontalTabItems
        .find((item) => item.kind === 'group-run' && item.group.id === groupId)
        ?.tabs.flatMap((entry) => entry.leaves.map((leaf) => leaf.tabId))
      const committedTabIds = visibleGroupTabIds && visibleGroupTabIds.length > 0 ? visibleGroupTabIds : group.tabIds
      reorderHorizontalUnpinnedBlock(
        committedTabIds,
        targetIndex,
      )
    },
    [horizontalPinnedAreaTabCountExcluding, horizontalTabItems, reorderHorizontalUnpinnedBlock, reorderTabGroup, tabGroups],
  )

  const applyHorizontalDragGhostTransform = useCallback(() => {
    const ghost = horizontalDragGhostElementRef.current
    const state = horizontalDragGhostStateRef.current
    const strip = tabStripRef.current
    if (!ghost || !state || !strip) return

    const stripRect = strip.getBoundingClientRect()
    const liveSlotRect = tabElementRefs.current.get(state.tabId)?.getBoundingClientRect() ?? null
    const fallbackTargetSlotRect = new DOMRect(
      stripRect.left + state.left,
      stripRect.top + state.top,
      state.width,
      state.height,
    )
    const targetSlotRect = state.origin === 'tab-to-pinned'
      ? fallbackTargetSlotRect
      : liveSlotRect && liveSlotRect.width >= 4
        ? liveSlotRect
        : fallbackTargetSlotRect
    const frame = planHorizontalDragGhostFrame({
      grabRatio: horizontalDragGhostGrabRatioRef.current,
      pointerClientX: horizontalDragGhostPointerClientXRef.current,
      stripLeft: stripRect.left,
      stripTop: stripRect.top,
      targetSlotRect,
    })
    const liveGhostRect = state.origin !== 'tab'
      ? ghost.getBoundingClientRect()
      : null
    const visualWidth = liveGhostRect && liveGhostRect.width > 0
      ? liveGhostRect.width
      : frame.width
    const visualHeight = liveGhostRect && liveGhostRect.height > 0
      ? liveGhostRect.height
      : frame.height
    const centerAnimatedGhost = state.origin !== 'tab'
    const visualLeft = centerAnimatedGhost
      ? horizontalDragGhostPointerClientXRef.current -
        stripRect.left -
        visualWidth * horizontalDragGhostGrabRatioRef.current
      : frame.left
    const visualTop = centerAnimatedGhost
      ? frame.top + (frame.height - visualHeight) / 2
      : frame.top

    Object.assign(ghost.style, {
      height: `${roundToHundredth(frame.height)}px`,
      left: `${roundToHundredth(visualLeft)}px`,
      maxWidth: `${roundToHundredth(frame.width)}px`,
      top: `${roundToHundredth(visualTop)}px`,
      transform: 'translate3d(0, 0, 0)',
      width: `${roundToHundredth(frame.width)}px`,
    })
  }, [tabElementRefs, tabStripRef])

  const startHorizontalDragGhost = useCallback(
    (
      tabId: number,
      tabRect: DOMRect,
      pointerClientX: number,
      options: { origin?: HorizontalDragGhost['origin'] } = {},
    ) => {
      const strip = tabStripRef.current
      if (!strip) return
      const stripRect = strip.getBoundingClientRect()
      horizontalDragGhostGrabRatioRef.current =
        tabRect.width > 0
          ? Math.max(0, Math.min(1, (pointerClientX - tabRect.left) / tabRect.width))
          : 0.5
      horizontalDragGhostPointerClientXRef.current = pointerClientX
      const nextGhost = {
        height: tabRect.height,
        left: tabRect.left - stripRect.left,
        origin: options.origin ?? 'tab',
        tabId,
        top: tabRect.top - stripRect.top,
        width: tabRect.width,
      }
      horizontalDragGhostStateRef.current = nextGhost
      setHorizontalDragGhost(nextGhost)
      window.requestAnimationFrame(applyHorizontalDragGhostTransform)
    },
    [applyHorizontalDragGhostTransform, tabStripRef],
  )

  const startHorizontalPinnedToTabGhost = useCallback(
    (tabId: number, pinRect: DOMRect, pointerClientX: number) => {
      const pinnedGhost = horizontalPinnedDragGhostRef.current
      const originRect = pinnedGhost
        ? new DOMRect(pinnedGhost.left, pinnedGhost.top, pinnedGhost.width, pinnedGhost.height)
        : pinRect
      horizontalPinnedDragGhostRef.current = null
      setHorizontalPinnedDragGhost(null)
      startHorizontalDragGhost(tabId, originRect, pointerClientX, { origin: 'pinned' })
      horizontalDragGhostGrabRatioRef.current = 0.5
      window.requestAnimationFrame(() => {
        const current = horizontalDragGhostStateRef.current
        if (!current || current.tabId !== tabId) return
        const targetHeight = HORIZONTAL_PINNED_TO_TAB_GHOST_HEIGHT_PX
        const nextGhost = {
          ...current,
          height: targetHeight,
          top: current.top + (current.height - targetHeight) / 2,
          width: Math.max(current.width, HORIZONTAL_PINNED_TO_TAB_GHOST_WIDTH_PX),
        }
        horizontalDragGhostStateRef.current = nextGhost
        setHorizontalDragGhost(nextGhost)
        window.requestAnimationFrame(applyHorizontalDragGhostTransform)
      })
    },
    [applyHorizontalDragGhostTransform, startHorizontalDragGhost],
  )

  const updateHorizontalTabToPinnedGhost = useCallback(
    (tabId: number, event: PointerEvent | ReactPointerEvent<HTMLElement>) => {
      const strip = tabStripRef.current
      if (!strip) return
      if (horizontalDragGhostStateRef.current?.tabId !== tabId) {
        const originRect =
          horizontalDragGhostElementRef.current?.getBoundingClientRect() ??
          tabElementRefs.current.get(tabId)?.getBoundingClientRect()
        if (originRect) {
          startHorizontalDragGhost(tabId, originRect, event.clientX)
        }
      }
      const stripRect = strip.getBoundingClientRect()
      horizontalDragGhostGrabRatioRef.current = 0.5
      horizontalDragGhostPointerClientXRef.current = event.clientX
      const nextGhost: HorizontalDragGhost = {
        height: HORIZONTAL_PINNED_GHOST_HEIGHT_PX,
        left: event.clientX - stripRect.left - HORIZONTAL_PINNED_GHOST_WIDTH_PX / 2,
        origin: 'tab-to-pinned',
        tabId,
        top: event.clientY - stripRect.top - HORIZONTAL_PINNED_GHOST_HEIGHT_PX / 2,
        width: HORIZONTAL_PINNED_GHOST_WIDTH_PX,
      }
      horizontalDragGhostStateRef.current = nextGhost
      setHorizontalDragGhost(nextGhost)
      window.requestAnimationFrame(applyHorizontalDragGhostTransform)
    },
    [applyHorizontalDragGhostTransform, startHorizontalDragGhost, tabElementRefs, tabStripRef],
  )

  const restoreHorizontalTabDragGhost = useCallback(
    (tabId: number, event: PointerEvent | ReactPointerEvent<HTMLElement>) => {
      const current = horizontalDragGhostStateRef.current
      const strip = tabStripRef.current
      if (!current || current.tabId !== tabId || current.origin !== 'tab-to-pinned' || !strip) {
        return
      }
      const stripRect = strip.getBoundingClientRect()
      const targetRect =
        tabElementRefs.current.get(tabId)?.getBoundingClientRect() ??
        new DOMRect(
          stripRect.left + current.left,
          stripRect.top + current.top,
          HORIZONTAL_PINNED_TO_TAB_GHOST_WIDTH_PX,
          HORIZONTAL_PINNED_TO_TAB_GHOST_HEIGHT_PX,
        )
      horizontalDragGhostGrabRatioRef.current =
        targetRect.width > 0
          ? Math.max(0, Math.min(1, (event.clientX - targetRect.left) / targetRect.width))
          : 0.5
      horizontalDragGhostPointerClientXRef.current = event.clientX
      const nextGhost: HorizontalDragGhost = {
        height: targetRect.height,
        left: targetRect.left - stripRect.left,
        origin: 'tab',
        tabId,
        top: targetRect.top - stripRect.top,
        width: targetRect.width,
      }
      horizontalDragGhostStateRef.current = nextGhost
      setHorizontalDragGhost(nextGhost)
      window.requestAnimationFrame(applyHorizontalDragGhostTransform)
    },
    [applyHorizontalDragGhostTransform, tabElementRefs, tabStripRef],
  )

  const updateHorizontalDragGhostPointer = useCallback(
    (pointerClientX: number) => {
      horizontalDragGhostPointerClientXRef.current = pointerClientX
      applyHorizontalDragGhostTransform()
    },
    [applyHorizontalDragGhostTransform],
  )

  const clearHorizontalDragGhost = useCallback(() => {
    horizontalDragGhostElementRef.current = null
    horizontalDragGhostStateRef.current = null
    setHorizontalDragGhost(null)
  }, [])

  const updateHorizontalPinnedDragGhost = useCallback(
    (tabId: number, event: PointerEvent | ReactPointerEvent<HTMLElement>, rect?: DOMRect | null) => {
      const currentGhost = horizontalPinnedDragGhostRef.current
      const width = Math.max(1, Math.round(rect?.width ?? currentGhost?.width ?? 30))
      const height = Math.max(1, Math.round(rect?.height ?? currentGhost?.height ?? 28))
      const nextGhost = {
        height,
        left: Math.round(event.clientX - width / 2),
        tabId,
        top: Math.round(event.clientY - height / 2),
        width,
      }
      horizontalPinnedDragGhostRef.current = nextGhost
      setHorizontalPinnedDragGhost(nextGhost)
    },
    [],
  )

  const clearHorizontalPinnedDragGhost = useCallback(() => {
    horizontalPinnedDragGhostRef.current = null
    setHorizontalPinnedDragGhost(null)
  }, [])

  const applyHorizontalGroupDragGhostTransform = useCallback(() => {
    const ghost = horizontalGroupDragGhostElementRef.current
    if (!ghost) return
    const offsetX = horizontalGroupDragGhostPointerClientXRef.current - horizontalGroupDragGhostStartClientXRef.current
    ghost.style.transform = `translate3d(${roundToHundredth(offsetX)}px, 0, 0)`
  }, [])

  const startHorizontalGroupDragGhost = useCallback(
    (groupId: string, groupRect: DOMRect, pointerClientX: number) => {
      const strip = tabStripRef.current
      const groupElement = groupElementRefs.current.get(groupId)
      if (!strip || !groupElement) return
      const stripRect = strip.getBoundingClientRect()
      horizontalGroupDragGhostStartClientXRef.current = pointerClientX
      horizontalGroupDragGhostPointerClientXRef.current = pointerClientX
      setHorizontalGroupDragGhost({
        groupId,
        height: groupRect.height,
        left: groupRect.left - stripRect.left,
        top: groupRect.top - stripRect.top,
        width: groupRect.width,
      })
      window.requestAnimationFrame(applyHorizontalGroupDragGhostTransform)
    },
    [applyHorizontalGroupDragGhostTransform, groupElementRefs, tabStripRef],
  )

  const updateHorizontalGroupDragGhostPointer = useCallback(
    (pointerClientX: number) => {
      horizontalGroupDragGhostPointerClientXRef.current = pointerClientX
      applyHorizontalGroupDragGhostTransform()
    },
    [applyHorizontalGroupDragGhostTransform],
  )

  const clearHorizontalGroupDragGhost = useCallback(() => {
    horizontalGroupDragGhostElementRef.current = null
    setHorizontalGroupDragGhost(null)
  }, [])

  const settleHorizontalDragGhostToSlot = useCallback(
    async (tabId: number) => {
      const ghost = horizontalDragGhostElementRef.current
      const strip = tabStripRef.current
      if (!ghost || !strip) {
        setReorderingTabId(null)
        clearHorizontalDragGhost()
        return
      }

      const ghostRect = ghost.getBoundingClientRect()
      const stripRect = strip.getBoundingClientRect()
      ghost.style.left = `${roundToHundredth(ghostRect.left - stripRect.left)}px`
      ghost.style.top = `${roundToHundredth(ghostRect.top - stripRect.top)}px`
      ghost.style.width = `${roundToHundredth(ghostRect.width)}px`
      ghost.style.height = `${roundToHundredth(ghostRect.height)}px`
      ghost.style.maxWidth = `${roundToHundredth(ghostRect.width)}px`
      ghost.style.transform = 'translate3d(0, 0, 0)'
      ghost.style.transformOrigin = 'top left'

      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))

      const targetRect = tabElementRefs.current.get(tabId)?.getBoundingClientRect()
      if (!targetRect) {
        setReorderingTabId(null)
        clearHorizontalDragGhost()
        return
      }

      const deltaX = targetRect.left - ghostRect.left
      const deltaY = targetRect.top - ghostRect.top
      const scaleX = targetRect.width > 0 && ghostRect.width > 0 ? targetRect.width / ghostRect.width : 1
      const scaleY = targetRect.height > 0 && ghostRect.height > 0 ? targetRect.height / ghostRect.height : 1
      const animation = ghost.animate(
        [
          { transform: 'translate3d(0, 0, 0) scale(1, 1)' },
          {
            transform: `translate3d(${roundToHundredth(deltaX)}px, ${roundToHundredth(deltaY)}px, 0) scale(${scaleX}, ${scaleY})`,
          },
        ],
        {
          duration: 180,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'forwards',
        },
      )

      try {
        await animation.finished
      } catch {
        // Animation cancellation should still reveal the real tab.
      }
      setReorderingTabId(null)
      clearHorizontalDragGhost()
    },
    [clearHorizontalDragGhost, tabElementRefs, tabStripRef],
  )

  const settleHorizontalGroupDragGhostToSlot = useCallback(
    async (groupId: string) => {
      const ghost = horizontalGroupDragGhostElementRef.current
      const strip = tabStripRef.current
      if (!ghost || !strip) {
        setReorderingGroupId((current) => (current === groupId ? null : current))
        clearHorizontalGroupDragGhost()
        return
      }

      const ghostRect = ghost.getBoundingClientRect()
      const stripRect = strip.getBoundingClientRect()
      ghost.style.left = `${roundToHundredth(ghostRect.left - stripRect.left)}px`
      ghost.style.top = `${roundToHundredth(ghostRect.top - stripRect.top)}px`
      ghost.style.width = `${roundToHundredth(ghostRect.width)}px`
      ghost.style.height = `${roundToHundredth(ghostRect.height)}px`
      ghost.style.maxWidth = `${roundToHundredth(ghostRect.width)}px`
      ghost.style.transform = 'translate3d(0, 0, 0)'
      ghost.style.transformOrigin = 'top left'

      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))

      const targetRect = groupElementRefs.current.get(groupId)?.getBoundingClientRect()
      if (!targetRect) {
        setReorderingGroupId((current) => (current === groupId ? null : current))
        clearHorizontalGroupDragGhost()
        return
      }

      const deltaX = targetRect.left - ghostRect.left
      const deltaY = targetRect.top - ghostRect.top
      const scaleX = targetRect.width > 0 && ghostRect.width > 0 ? targetRect.width / ghostRect.width : 1
      const scaleY = targetRect.height > 0 && ghostRect.height > 0 ? targetRect.height / ghostRect.height : 1
      const animation = ghost.animate(
        [
          { transform: 'translate3d(0, 0, 0) scale(1, 1)' },
          {
            transform: `translate3d(${roundToHundredth(deltaX)}px, ${roundToHundredth(deltaY)}px, 0) scale(${scaleX}, ${scaleY})`,
          },
        ],
        {
          duration: 180,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'forwards',
        },
      )

      try {
        await animation.finished
      } catch {
        // Animation cancellation should still reveal the real group.
      }
      setReorderingGroupId((current) => (current === groupId ? null : current))
      clearHorizontalGroupDragGhost()
    },
    [clearHorizontalGroupDragGhost, groupElementRefs, tabStripRef],
  )
  const dragSessionRef = useRef<HorizontalTabDragSession | null>(null)
  const clearHorizontalReorderPreview = useCallback(() => {
    setHorizontalReorderPreviewState(null)
    const current = dragSessionRef.current
    if (current) current.lastTargetIndex = null
  }, [])

  const updateHorizontalReorderPreview = useCallback(
    (current: HorizontalTabDragSession, targetIndex: number) => {
      const nextTargetIndex = Math.max(0, targetIndex)
      if (current.lastTargetIndex === nextTargetIndex) return
      current.lastTargetIndex = nextTargetIndex
      setHorizontalReorderPreviewState({
        draggedTabIds: current.draggedTabIds,
        targetIndex: nextTargetIndex,
      })
      if (current.sourcePinned) {
        current.groupGeometryReady = false
      }
      window.browserShell.performTearOutHapticFeedback('alignment')
    },
    [],
  )

  const commitHorizontalReorderPreview = useCallback(
    (current: HorizontalTabDragSession): boolean => {
      const targetIndex = current.lastTargetIndex
      current.lastTargetIndex = null
      setHorizontalReorderPreviewState(null)
      if (targetIndex === null) return false
      reorderHorizontalUnpinnedBlock(current.draggedTabIds, targetIndex)
      return true
    },
    [reorderHorizontalUnpinnedBlock],
  )

  useLayoutEffect(() => {
    const session = dragSessionRef.current
    if (!session || !session.sourcePinned || unpinnedPreviewTabId !== session.tabId) return
    session.stableGroupRects = readStableGroupRects()
    session.groupGeometryReady = true
  }, [readStableGroupRects, tabSlotEntries, unpinnedPreviewTabId])

  type HorizontalGroupDragSession = {
    dragStage: 'pressed' | 'reordering' | 'lifting'
    groupId: string
    groupRect: DOMRect
    latestScreenPoint: { x: number; y: number }
    lastTargetIndex: number | null
    previewBeginInFlight: boolean
    previewSessionId: string | null
    pointerId: number
    startX: number
    startY: number
  }
  const groupDragSessionRef = useRef<HorizontalGroupDragSession | null>(null)

  /**
   * Refs for the cursor-following ghost. The outer phantom div sits in
   * the flex layout (so other tabs reflow around it when the insertion
   * index changes); the inner ghost has its `transform` rewritten on
   * every cursor update via direct DOM mutation, which slides the
   * visible drop preview smoothly under the cursor without triggering a
   * React re-render. Mirrors the source window's in-strip drag where
   * the native panel slides continuously while the slot reflow is
   * discrete.
   */
  const phantomSlotRef = useRef<HTMLDivElement | null>(null)
  const phantomGhostRef = useRef<HTMLDivElement | null>(null)
  const setPhantomSlotElementRef = useCallback((element: HTMLDivElement | null) => {
    phantomSlotRef.current = element
    if (element) {
      horizontalSlotElementRefs.current.set('phantom', element)
    } else {
      horizontalSlotElementRefs.current.delete('phantom')
    }
  }, [horizontalSlotElementRefs])
  const cursorScreenXRef = useRef<number | null>(null)
  /**
   * `true` while this window's outgoing tear-out is hovering another
   * same-profile window's tab bar. Set by `target-hover-state` IPC
   * fired by main on cross-window hover transitions. Used by
   * pointerEnd to commit (rather than cancel) when the cursor lands
   * over a target window's bar that happens to share a screen Y with
   * this window's own bar.
   */
  const sourceHoverActiveRef = useRef(false)

  const applyPhantomCursorTransform = useCallback(() => {
    const slot = phantomSlotRef.current
    const ghost = phantomGhostRef.current
    const cursorScreenX = cursorScreenXRef.current
    if (!slot || !ghost || cursorScreenX === null) return
    // Outer slot has no transform applied, so getBoundingClientRect
    // returns its natural flex-layout position. We center the inner
    // ghost on the cursor by computing the delta in client space.
    const slotRect = slot.getBoundingClientRect()
    const cursorClientX = cursorScreenX - window.screenX
    const slotCenterClientX = slotRect.left + slotRect.width / 2
    const offsetX = cursorClientX - slotCenterClientX
    ghost.style.transform = `translateX(${offsetX}px)`
  }, [])

  /**
   * Subscribe to cross-window tear-out hover events fired by main when
   * another same-profile window's tear-out cursor enters this strip.
   */
  useEffect(() => {
    const offEnter = window.browserShell.onTearOutTargetHoverEnter((event) => {
      cursorScreenXRef.current = event.cursorScreenX
      setHoverInsertionState({
        previewSessionId: event.previewSessionId,
        group: event.group,
        insertionIndex: event.insertionIndex,
        slotSizePx: event.slotSizePx,
        tab: event.tab,
      })
      // Run after layout commits so the slot ref is mounted.
      window.requestAnimationFrame(applyPhantomCursorTransform)
    })
    const offUpdate = window.browserShell.onTearOutTargetHoverUpdate((event) => {
      cursorScreenXRef.current = event.cursorScreenX
      // Apply transform immediately — direct DOM write, no React work.
      applyPhantomCursorTransform()
      // Only reconcile React state when the *layout* actually changes
      // (insertion-index or slot size). Cursor-only updates skip the
      // re-render entirely thanks to the ref-equality early return.
      setHoverInsertionState((prev) => {
        if (!prev || prev.previewSessionId !== event.previewSessionId) return prev
        if (
          prev.insertionIndex === event.insertionIndex &&
          prev.slotSizePx === event.slotSizePx
        ) {
          return prev
        }
        return { ...prev, insertionIndex: event.insertionIndex, slotSizePx: event.slotSizePx }
      })
    })
    const offLeave = window.browserShell.onTearOutTargetHoverLeave((event) => {
      cursorScreenXRef.current = null
      setHoverInsertionState((prev) => {
        if (!prev || prev.previewSessionId !== event.previewSessionId) return prev
        return null
      })
    })
    const offCommit = window.browserShell.onTearOutTargetCommit((event) => {
      // The actual adopt + insertion-index splice happens inside
      // `useContentViewRuntime` (it has the contentview ref and the
      // `reorderTab` order primitive). This handler exists so the
      // hover-gap slot does not visually flicker between leave and the
      // adopted tab landing in its place.
      cursorScreenXRef.current = null
      setHoverInsertionState((prev) => {
        if (prev && prev.previewSessionId === event.previewSessionId) return null
        return prev
      })
    })
    return () => {
      offEnter()
      offUpdate()
      offLeave()
      offCommit()
    }
  }, [applyPhantomCursorTransform])

  // Continuously re-apply the cursor transform while hovering. Cheap
  // (one DOM read + one style write per frame). The custom layout
  // controller can move the outer slot during reflow, so the inner
  // cursor-following ghost is corrected every frame while the user
  // pauses mid-animation. Also covers the post-mount frame where refs
  // become available after the React commit.
  useEffect(() => {
    if (!hoverInsertionState) return
    let rafId = window.requestAnimationFrame(function tick() {
      applyPhantomCursorTransform()
      rafId = window.requestAnimationFrame(tick)
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [hoverInsertionState, applyPhantomCursorTransform])

  useEffect(() => {
    if (!horizontalDragGhost) return
    let rafId = window.requestAnimationFrame(function tick() {
      applyHorizontalDragGhostTransform()
      rafId = window.requestAnimationFrame(tick)
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [horizontalDragGhost, applyHorizontalDragGhostTransform])

  useEffect(() => {
    if (!horizontalGroupDragGhost) return
    let rafId = window.requestAnimationFrame(function tick() {
      applyHorizontalGroupDragGhostTransform()
      rafId = window.requestAnimationFrame(tick)
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [horizontalGroupDragGhost, applyHorizontalGroupDragGhostTransform])

  const finishDragSession = useCallback(async () => {
    const current = dragSessionRef.current
    dragSessionRef.current = null
    setDraggingTabId(null)
    setTornOutTabId(null)
    setReorderingTabId(null)
    setDragSourceGroupPlaceholder(null)
    setPinnedDropPreviewIndex(null)
    setPinnedDropTargetActive(false)
    setUnpinnedPreviewTabId(null)
    clearHorizontalReorderPreview()
    clearHorizontalDragGhost()
    clearHorizontalPinnedDragGhost()
    updatePendingGroupDrop(null)
    if (!current?.previewSessionId) {
      // No tear-out happened. A plain click should not touch native tear-out state.
      return
    }
    await cancelTabTearOutPreview(current.previewSessionId)
  }, [
    cancelTabTearOutPreview,
    clearHorizontalReorderPreview,
    clearHorizontalDragGhost,
    clearHorizontalPinnedDragGhost,
    updatePendingGroupDrop,
  ])

  const finishGroupDragSession = useCallback(async () => {
    const current = groupDragSessionRef.current
    groupDragSessionRef.current = null
    setDraggingGroupId(null)
    setReorderingGroupId(null)
    clearHorizontalGroupDragGhost()
    sourceHoverActiveRef.current = false
    if (!current?.previewSessionId) {
      return
    }
    await cancelTabTearOutPreview(current.previewSessionId)
  }, [cancelTabTearOutPreview, clearHorizontalGroupDragGhost])

  useEffect(() => {
    return () => {
      void finishDragSession()
      void finishGroupDragSession()
    }
  }, [finishDragSession, finishGroupDragSession])

  const getHorizontalMotionTabId = useCallback(
    (entry: HorizontalTabSlotEntry) => entry.tab.tabId,
    [],
  )
  const getHorizontalMotionTabIds = useCallback(
    (entry: HorizontalTabSlotEntry) => entry.leaves.map((leaf) => leaf.tabId),
    [],
  )
  const horizontalMotionControllerInput = useMemo(
    () => ({
      context: horizontalMotionContext,
      getTabId: getHorizontalMotionTabId,
      getTabIds: getHorizontalMotionTabIds,
      groupSurfaceElementsRef: horizontalGroupSurfaceElementRefs,
      leadingItemsWithPhantom: horizontalPinnedGroupItems,
      layout: horizontalLayout,
      slotElementsRef: horizontalSlotElementRefs,
    }),
    [
      getHorizontalMotionTabId,
      getHorizontalMotionTabIds,
      horizontalGroupSurfaceElementRefs,
      horizontalLayout,
      horizontalMotionContext,
      horizontalPinnedGroupItems,
      horizontalSlotElementRefs,
    ],
  )
  useHorizontalMotionController(horizontalMotionControllerInput)

  const closeTabGroup = useCallback(
    (group: TabGroup) => {
      // Managed (project) groups are durable projections of conversation
      // membership. Closing one closes its member tabs only — the project
      // record, conversation history, and `conversation.projectId` are all
      // preserved, so reopening any project chat reconstitutes the group.
      if (group.managed) {
        for (const tabId of group.tabIds) {
          void removeTab(tabId)
        }
        return
      }
      if (!group.pinned) {
        deleteTabGroup(group.id)
        return
      }

      if (horizontalPinnedGroupCloseTimeoutIdsRef.current.has(group.id)) return
      const element = groupElementRefs.current.get(group.id)
      const width = element ? Math.max(1, roundToHundredth(element.getBoundingClientRect().width)) : 0
      if (width <= 1) {
        deleteTabGroup(group.id)
        return
      }

      setHorizontalPinnedGroupCloseStates((current) => ({
        ...current,
        [group.id]: { closing: false, width },
      }))

      const frameId = window.requestAnimationFrame(() => {
        horizontalPinnedGroupCloseFrameIdsRef.current.delete(group.id)
        setHorizontalPinnedGroupCloseStates((current) => {
          const closeState = current[group.id]
          if (!closeState) return current
          return {
            ...current,
            [group.id]: { ...closeState, closing: true },
          }
        })
      })
      horizontalPinnedGroupCloseFrameIdsRef.current.set(group.id, frameId)

      const timeoutId = window.setTimeout(() => {
        horizontalPinnedGroupCloseTimeoutIdsRef.current.delete(group.id)
        setHorizontalPinnedGroupCloseStates((current) => {
          if (!current[group.id]) return current
          const next = { ...current }
          delete next[group.id]
          return next
        })
        deleteTabGroup(group.id)
      }, HORIZONTAL_PINNED_GROUP_CLOSE_MOTION_DURATION_MS)
      horizontalPinnedGroupCloseTimeoutIdsRef.current.set(group.id, timeoutId)
    },
    [deleteTabGroup, groupElementRefs, removeTab],
  )

  const handleSelectTab = useCallback(
    (tabId: number, options?: BrowserTabSelectionOptions) => {
      void setActiveTab(tabId, { ...options, forceFocus: true })
    },
    [setActiveTab],
  )

  const handleCloseTab = useCallback(
    (tabId: number, event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation()
      event.preventDefault()
      void removeTab(tabId)
    },
    [removeTab],
  )

  const handleRenameTab = useCallback((tabId: number) => {
    const tab = tabById.get(tabId)
    if (!tab) return
    tabHoverCard.hide()
    setEditingTabTitle({
      tabId,
      value: getBrowserTabChromeTitle(tab),
    })
  }, [tabById, tabHoverCard])

  const handleCancelEditingTabTitle = useCallback((tabId: number) => {
    setEditingTabTitle((current) => current?.tabId === tabId ? null : current)
  }, [])

  const handleChangeEditingTabTitle = useCallback((tabId: number, value: string) => {
    setEditingTabTitle((current) =>
      current?.tabId === tabId
        ? { ...current, value }
        : current,
    )
  }, [])

  const handleCommitEditingTabTitle = useCallback((tabId: number, value: string) => {
    setTabTitleOverride(tabId, value)
    setEditingTabTitle((current) => current?.tabId === tabId ? null : current)
  }, [setTabTitleOverride])

  const tabTitleEditing = useMemo<TabTitleEditingController>(() => ({
    editing: activeEditingTabTitle,
    onCancel: handleCancelEditingTabTitle,
    onChange: handleChangeEditingTabTitle,
    onCommit: handleCommitEditingTabTitle,
  }), [
    activeEditingTabTitle,
    handleCancelEditingTabTitle,
    handleChangeEditingTabTitle,
    handleCommitEditingTabTitle,
  ])

  const handleGroupNameCommit = useCallback(
    (group: TabGroup, value: string) => {
        void renameTabGroup(group.id, value || group.name)
      setEditingTabGroupId(null)
    },
    [renameTabGroup, setEditingTabGroupId],
  )

  const groupContextMenuStateRef = useRef({ tabGroups, tabById })
  useLayoutEffect(() => {
    groupContextMenuStateRef.current = { tabGroups, tabById }
  }, [tabGroups, tabById])

  const contextMenuStateRef = useRef({
    addTab,
    addTabToGroup,
    addTabToGroupRight,
    addTabToRight,
    beginTabTearOutPreview,
    closeOtherTabs,
    closeTabGroup,
    closeTabsOutsideGroup,
    closeTabsToRight,
    closeTabsToRightOfGroup,
    commitTabTearOut,
    createGroupWithTab,
    createWorktreeFromProjectGroup,
    deleteWorktreeFromProjectGroup,
    duplicateTab,
    getWebContentsById,
    renameTab: handleRenameTab,
    getFinderTargetState,
    reload,
    removeTab,
    reorderTabBlock,
    restoreLastRecentlyClosedEntry,
    separateTabFromSplit,
    setActiveTab,
    setEditingTabGroupId,
    setTabGroupPinned,
    setTabMuted,
    setTabPinned,
    splitTabWithNewTab,
    splitTabWithTab,
    moveSplitTab,
    stopTabMediaCapture,
    tabHoverCard,
    tabHoverCardActions,
    tabGroups,
    tabSlots,
    tabs,
    toggleTabGroupCollapsed,
    ungroupTab,
    ungroupTabGroup,
  })
  contextMenuStateRef.current = {
    addTab,
    addTabToGroup,
    addTabToGroupRight,
    addTabToRight,
    beginTabTearOutPreview,
    closeOtherTabs,
    closeTabGroup,
    closeTabsOutsideGroup,
    closeTabsToRight,
    closeTabsToRightOfGroup,
    commitTabTearOut,
    createGroupWithTab,
    createWorktreeFromProjectGroup,
    deleteWorktreeFromProjectGroup,
    duplicateTab,
    getWebContentsById,
    renameTab: handleRenameTab,
    getFinderTargetState,
    reload,
    removeTab,
    reorderTabBlock,
    restoreLastRecentlyClosedEntry,
    separateTabFromSplit,
    setActiveTab,
    setEditingTabGroupId,
    setTabGroupPinned,
    setTabMuted,
    setTabPinned,
    splitTabWithNewTab,
    splitTabWithTab,
    moveSplitTab,
    stopTabMediaCapture,
    tabHoverCard,
    tabHoverCardActions,
    tabGroups,
    tabSlots,
    tabs,
    toggleTabGroupCollapsed,
    ungroupTab,
    ungroupTabGroup,
  }

  const handleShowTabContextMenu = useCallback(async (
    event: React.MouseEvent<HTMLElement>,
    tabId: number,
    group: TabGroup | null,
  ) => {
    event.preventDefault()
    event.stopPropagation()
    const state = contextMenuStateRef.current
    state.tabHoverCard.hide()
    const point = getScreenPointFromMouse(event)
    const sourceRect = getScreenRect(event.currentTarget.getBoundingClientRect())
    const actionAnchorRect = event.currentTarget.getBoundingClientRect()
    const tab = state.tabs.find((candidate) => candidate.tabId === tabId) ?? null
    const bookmarkHost = state.getWebContentsById(tabId) as HoverCardBookmarksHost | null
    const bookmarkFolders = await listBookmarkFoldersForTab(bookmarkHost)
    const result = await window.browserShell.showTabContextMenu(
      buildTabContextMenuShowRequest({
        tabId,
        tab,
        tabs: state.tabs,
        tabSlots: state.tabSlots,
        groups: state.tabGroups,
        bookmarkFolders,
        group,
        finderTargetState: state.getFinderTargetState(),
        screenX: point.x,
        screenY: point.y,
      }),
    )
    const tabSlot = state.tabSlots.find((slot) => slot.leaves.some((leaf) => leaf.tabId === tabId)) ?? null
    const focusedLeaf = tabSlot?.leaves.find((leaf) => leaf.tabId === tabId) ?? null
    const focusTargetTab = async () => {
      await state.setActiveTab(tabId, focusedLeaf ? { focusedCellId: focusedLeaf.id } : undefined)
    }
    const moveTab = async (direction: 'left' | 'right') => {
      if (tabSlot && tabSlot.leaves.length > 1) {
        await focusTargetTab()
        await state.moveSplitTab(tabId, direction)
        return
      }
      const index = state.tabs.findIndex((candidate) => candidate.tabId === tabId)
      if (index < 0) return
      state.reorderTabBlock([tabId], direction === 'left' ? index - 1 : index + 1)
    }
    const addSplit = async (direction: 'left' | 'right') => {
      await focusTargetTab()
      await state.splitTabWithNewTab(direction)
    }
    const runHoverCardAction = (buttonId: 'split') => {
      if (!tab) return
      state.tabHoverCardActions.getActionPayload(tab).onActionButton?.({
        action: 'click',
        anchorRect: actionAnchorRect,
        anchorCoordinateSpace: 'view',
        buttonId,
        splitMenuPlacement: 'below',
        tabId,
      })
    }
    if (result.action === 'new-tab') {
      void state.addTab()
    } else if (result.action === 'new-tab-to-right') {
      void state.addTabToRight(tabId)
    } else if (result.action === 'move-tab-left') {
      void moveTab('left')
    } else if (result.action === 'move-tab-right') {
      void moveTab('right')
    } else if (result.action === 'add-left-split') {
      void addSplit('left')
    } else if (result.action === 'add-right-split') {
      void addSplit('right')
    } else if (result.action === 'separate-tab-from-split') {
      void state.separateTabFromSplit(tabId)
    } else if (result.action === 'unsplit-tabs') {
      void state.separateTabFromSplit(tabId, { wholeSplit: true })
    } else if (result.action === 'reload-tab') {
      state.reload({ tabId })
    } else if (result.action === 'duplicate-tab') {
      void state.duplicateTab(tabId)
        } else if (result.action === 'open-as-split') {
      runHoverCardAction('split')
    } else if (result.action === 'rename-tab') {
      state.renameTab(tabId)
    } else if (result.action === 'bookmark-tab') {
      void runWithBookmarkPopoverAnchor(
        actionAnchorRect,
        (anchor) => openBookmarkEditorForTab(bookmarkHost, tab, anchor),
      )
    } else if (result.action === 'bookmark-tab-in-folder' && result.targetBookmarkFolderId) {
      void addBookmarkToFolder(bookmarkHost, tab, result.targetBookmarkFolderId)
    } else if (result.action === 'copy-tab-url') {
      const url = tab?.url?.trim()
      if (url) void navigator.clipboard.writeText(url)
    } else if (result.action === 'pin-tab') {
      state.setTabPinned(tabId, true)
    } else if (result.action === 'unpin-tab') {
      state.setTabPinned(tabId, false)
    } else if (result.action === 'mute-tab') {
      if (!result.handledInMain) state.setTabMuted(tabId, true)
    } else if (result.action === 'unmute-tab') {
      if (!result.handledInMain) state.setTabMuted(tabId, false)
    } else if (result.action === 'stop-media-capture') {
      state.stopTabMediaCapture({ tabId })
    } else if (result.action === 'close-tab') {
      void state.removeTab(tabId)
    } else if (result.action === 'close-other-tabs') {
      void state.closeOtherTabs(tabId)
    } else if (result.action === 'close-tabs-to-right') {
      void state.closeTabsToRight(tabId)
    } else if (result.action === 'reopen-closed-tab') {
      void state.restoreLastRecentlyClosedEntry()
    } else if (result.action === 'new-group-with-tab') {
      state.createGroupWithTab(tabId)
    } else if (result.action === 'add-tab-to-group' && result.targetGroupId) {
      state.addTabToGroup(tabId, result.targetGroupId)
    } else if (result.action === 'move-tab-to-space' && result.targetSpaceId) {
      await rendererTabContentRuntimeService.moveToSpace({ tabId }, result.targetSpaceId, point, sourceRect)
    } else if (result.action === 'move-tab-to-new-window') {
      void state.beginTabTearOutPreview(tabId, point, sourceRect, {
        alphaOverride: 0,
        initialPhase: 'lifting',
        orientation: 'horizontal',
      }).then((preview) => {
        if (preview) void state.commitTabTearOut(preview.previewSessionId, tabId)
      })
    } else if (result.action === 'new-tab-in-group' && group) {
      void state.addTabToGroupRight(group.id)
    } else if (result.action === 'create-worktree' && group) {
      state.createWorktreeFromProjectGroup(group)
    } else if (result.action === 'delete-worktree' && group) {
      state.deleteWorktreeFromProjectGroup(group)
    } else if (result.action === 'rename-group' && group && !group.managed) {
      state.setEditingTabGroupId(group.id)
    } else if (result.action === 'toggle-group-collapsed' && group) {
      state.toggleTabGroupCollapsed(group.id)
    } else if (result.action === 'pin-group' && group && !group.managed) {
      state.setTabGroupPinned(group.id, true)
    } else if (result.action === 'unpin-group' && group && !group.managed) {
      state.setTabGroupPinned(group.id, false)
    } else if (result.action === 'ungroup-tab' && !group?.managed) {
      state.ungroupTab(tabId)
    } else if (result.action === 'ungroup-group' && group && !group.managed) {
      state.ungroupTabGroup(group.id)
    } else if ((result.action === 'delete-group' || result.action === 'close-group') && group && !group.managed) {
      state.closeTabGroup(group)
    }
  }, [])

  const handleShowGroupContextMenu = useCallback(
    async (event: React.MouseEvent<HTMLElement>, group: TabGroup) => {
      event.preventDefault()
      event.stopPropagation()
      const state = contextMenuStateRef.current
      const point = getScreenPointFromMouse(event)
      const sourceRect = getScreenRect(event.currentTarget.getBoundingClientRect())
      const result = await window.browserShell.showTabContextMenu(
        buildGroupContextMenuShowRequest({
          group,
          finderTargetState: state.getFinderTargetState(),
          screenX: point.x,
          screenY: point.y,
        }),
      )
      if (result.action === 'new-tab-in-group') {
        void state.addTabToGroupRight(group.id)
      } else if (result.action === 'move-group-to-space' && result.targetSpaceId) {
        await rendererTabContentRuntimeService.moveToSpace({ groupId: group.id }, result.targetSpaceId, point, sourceRect)
      } else if (result.action === 'copy-group-links') {
        await copyTabGroupLinks(group.id, groupContextMenuStateRef.current)
      } else if (result.action === 'create-worktree') {
        state.createWorktreeFromProjectGroup(group)
      } else if (result.action === 'delete-worktree') {
        state.deleteWorktreeFromProjectGroup(group)
      } else if (result.action === 'rename-group' && !group.managed) {
        state.setEditingTabGroupId(group.id)
      } else if (result.action === 'toggle-group-collapsed') {
        state.toggleTabGroupCollapsed(group.id)
      } else if (result.action === 'pin-group' && !group.managed) {
        state.setTabGroupPinned(group.id, true)
      } else if (result.action === 'unpin-group' && !group.managed) {
        state.setTabGroupPinned(group.id, false)
      } else if (result.action === 'mute-group') {
        group.tabIds.forEach((id) => state.setTabMuted(id, true))
      } else if (result.action === 'unmute-group') {
        group.tabIds.forEach((id) => state.setTabMuted(id, false))
      } else if (result.action === 'stop-media-capture') {
        group.tabIds.forEach((id) => state.stopTabMediaCapture({ tabId: id }))
      } else if (result.action === 'close-other-tabs') {
        void state.closeTabsOutsideGroup(group.id)
      } else if (result.action === 'close-tabs-to-right') {
        void state.closeTabsToRightOfGroup(group.id)
      } else if (result.action === 'ungroup-group' && !group.managed) {
        state.ungroupTabGroup(group.id)
      } else if ((result.action === 'delete-group' || result.action === 'close-group') && !group.managed) {
        state.closeTabGroup(group)
      }
    },
    [],
  )

  const resetHorizontalDragBaseline = useCallback(
    (session: HorizontalTabDragSession, event: PointerEvent): DOMRect => {
      const currentRect = readDraggedTabClientRect(session.tabId)
      let liveRect = currentRect ?? session.tabRect
      const fallbackWidth = Math.max(1, session.tabRect.width || currentRect?.width || 1)
      if (
        currentRect &&
        tornOutTabId === session.tabId &&
        currentRect.width < Math.max(1, fallbackWidth / 2)
      ) {
        const grabOffsetX = Math.max(
          0,
          Math.min(fallbackWidth, session.startX - session.tabRect.left),
        )
        const left = event.clientX - grabOffsetX
        liveRect = new DOMRect(
          left,
          currentRect.top,
          fallbackWidth,
          currentRect.height || session.tabRect.height,
        )
      }
      session.tabRect = liveRect
      session.startX = event.clientX
      session.startY = event.clientY
      session.lastClientX = event.clientX
      session.stableGroupRects = readStableGroupRects()
      return liveRect
    },
    [readDraggedTabClientRect, readStableGroupRects, tornOutTabId],
  )

  const readDraggedGroupSlotScreenRect = useCallback(
    (groupId: string): { x: number; y: number; width: number; height: number } | null => {
      const element = groupElementRefs.current.get(groupId)
      if (!element) return null
      const rect = element.getBoundingClientRect()
      return getScreenRect(rect)
    },
    [groupElementRefs],
  )

  const createHorizontalDragPreviewSnapshot = useCallback(
    (
      tabId: number,
      rect: { height: number; width: number },
    ): Promise<string | undefined> => {
      const entry = allTabSlotEntries.find((candidate) => candidate.tab.tabId === tabId)
      if (!entry) return Promise.resolve(undefined)
      return createHorizontalTabPreviewDataUrl(entry, tabs, {
        activeCellId,
        activeTabId,
        height: rect.height,
        width: rect.width,
      })
    },
    [activeCellId, activeTabId, allTabSlotEntries, tabs],
  )

  const scheduleHorizontalHiddenReorderPreviewUpdate = useCallback(
    (current: HorizontalTabDragSession, screenPoint: { x: number; y: number }) => {
      if (!current.previewSessionId) return
      scheduleUpdatePreview(current.previewSessionId, screenPoint, {
        alphaOverride: 0,
        phase: 'reordering',
        tabRect: readDraggedTabSlotScreenRect(current.tabId) ?? undefined,
      })
    },
    [readDraggedTabSlotScreenRect, scheduleUpdatePreview],
  )

  const beginHorizontalHiddenReorderPreview = useCallback(
    (
      current: HorizontalTabDragSession,
      screenPoint: { x: number; y: number },
      tabRect: DOMRect,
    ) => {
      if (current.previewBeginInFlight || current.previewSessionId) return
      current.previewBeginInFlight = true
      const draggedTabId = current.tabId
      const initialRect = getScreenRect(tabRect)
      void createHorizontalDragPreviewSnapshot(draggedTabId, initialRect)
        .catch(() => undefined)
        .then((tabSnapshotDataUrl) => (
          beginTabTearOutPreview(draggedTabId, screenPoint, initialRect, {
            alphaOverride: 0,
            initialPhase: 'reordering',
            orientation: 'horizontal',
            tabSnapshotDataUrl,
          })
        ))
        .then((result) => {
          const latest = dragSessionRef.current
          if (!latest || latest.pointerId !== current.pointerId) {
            if (result?.previewSessionId) {
              void cancelTabTearOutPreview(result.previewSessionId, { mode: 'discard' })
            }
            return
          }
          latest.previewBeginInFlight = false
          if (!result) {
            if (latest.dragStage === 'lifting') {
              latest.dragStage = 'reordering'
              setTornOutTabId(null)
              setReorderingTabId(draggedTabId)
            }
            return
          }

          latest.previewSessionId = result.previewSessionId

          if (latest.dragStage === 'lifting') {
            setUnpinnedPreviewTabId(null)
            setReorderingTabId(null)
            setTornOutTabId(draggedTabId)
            clearHorizontalDragGhost()
            clearHorizontalPinnedDragGhost()
            void beginTabTearOutLift(result.previewSessionId).catch((error) => {
              console.error('[browser-shell] failed to begin tab tear-out lift', error)
            })
            scheduleUpdatePreview(result.previewSessionId, latest.latestScreenPoint, {
              alphaOverride: 1,
              phase: 'lifting',
            })
            return
          }

          if (latest.dragStage !== 'reordering') {
            void cancelTabTearOutPreview(result.previewSessionId, { mode: 'discard' })
            return
          }

          const replayRect = readDraggedTabSlotScreenRect(draggedTabId) ?? getScreenRect(latest.tabRect)
          void createHorizontalDragPreviewSnapshot(draggedTabId, replayRect)
            .catch(() => undefined)
            .then((tabSnapshotDataUrl) => {
              const activeSession = dragSessionRef.current
              if (!activeSession || activeSession.previewSessionId !== result.previewSessionId) return
              if (activeSession.dragStage !== 'reordering') return
              scheduleUpdatePreview(result.previewSessionId, activeSession.latestScreenPoint, {
                alphaOverride: 0,
                phase: 'reordering',
                tabRect: replayRect,
                tabSnapshotDataUrl,
              })
            })
        })
        .catch((error) => {
          const latest = dragSessionRef.current
          if (latest && latest.pointerId === current.pointerId) {
            latest.previewBeginInFlight = false
            if (latest.dragStage === 'lifting') {
              latest.dragStage = 'reordering'
              setTornOutTabId(null)
              setReorderingTabId(draggedTabId)
            }
          }
          console.error('[browser-shell] failed to begin tab tear-out preview', error)
        })
    },
    [
      beginTabTearOutLift,
      beginTabTearOutPreview,
      cancelTabTearOutPreview,
      clearHorizontalDragGhost,
      clearHorizontalPinnedDragGhost,
      createHorizontalDragPreviewSnapshot,
      readDraggedTabSlotScreenRect,
      scheduleUpdatePreview,
    ],
  )

  const beginHorizontalNativeLift = useCallback(
    (current: HorizontalTabDragSession, screenPoint: { x: number; y: number }) => {
      if (current.previewBeginInFlight || current.previewSessionId) return
      current.previewBeginInFlight = true
      const draggedTabId = current.tabId
      const currentSlotRect = readDraggedTabSlotScreenRect(draggedTabId) ?? getScreenRect(current.tabRect)
      void createHorizontalDragPreviewSnapshot(draggedTabId, currentSlotRect)
        .catch(() => undefined)
        .then((tabSnapshotDataUrl) => (
          beginTabTearOutPreview(draggedTabId, screenPoint, currentSlotRect, {
            initialPhase: 'lifting',
            orientation: 'horizontal',
            tabSnapshotDataUrl,
          })
        ))
        .then((result) => {
          const latest = dragSessionRef.current
          if (!latest || latest.pointerId !== current.pointerId) {
            if (result?.previewSessionId) {
              void cancelTabTearOutPreview(result.previewSessionId)
            }
            return
          }
          latest.previewBeginInFlight = false
          if (!result) {
            if (latest.dragStage === 'lifting') {
              latest.dragStage = 'reordering'
              setTornOutTabId(null)
              setReorderingTabId(draggedTabId)
            }
            return
          }
          if (latest.dragStage !== 'lifting') {
            void cancelTabTearOutPreview(result.previewSessionId, { mode: 'discard' })
            return
          }
          latest.previewSessionId = result.previewSessionId
          clearHorizontalDragGhost()
          clearHorizontalPinnedDragGhost()
          setReorderingTabId(null)
          setTornOutTabId(draggedTabId)
          void beginTabTearOutLift(result.previewSessionId).catch((error) => {
            console.error('[browser-shell] failed to begin tab tear-out lift', error)
          })
          if (
            latest.latestScreenPoint.x !== screenPoint.x ||
            latest.latestScreenPoint.y !== screenPoint.y
          ) {
            scheduleUpdatePreview(result.previewSessionId, latest.latestScreenPoint, { phase: 'lifting' })
          }
        })
        .catch((error) => {
          const latest = dragSessionRef.current
          if (latest && latest.pointerId === current.pointerId) {
            latest.previewBeginInFlight = false
            if (latest.dragStage === 'lifting') {
              latest.dragStage = 'reordering'
              setTornOutTabId(null)
              setReorderingTabId(draggedTabId)
            }
          }
          console.error('[browser-shell] failed to begin tab tear-out preview', error)
        })
    },
    [
      beginTabTearOutLift,
      beginTabTearOutPreview,
      cancelTabTearOutPreview,
      clearHorizontalDragGhost,
      clearHorizontalPinnedDragGhost,
      createHorizontalDragPreviewSnapshot,
      readDraggedTabSlotScreenRect,
      scheduleUpdatePreview,
    ],
  )

  const beginHorizontalGroupNativeLift = useCallback(
    (current: HorizontalGroupDragSession, group: TabGroup, screenPoint: { x: number; y: number }) => {
      if (current.previewBeginInFlight || current.previewSessionId) return
      current.previewBeginInFlight = true
      const draggedGroupId = current.groupId
      void beginTabGroupTearOutPreview(
        draggedGroupId,
        screenPoint,
        getScreenRect(current.groupRect),
        {
          initialPhase: 'lifting',
          orientation: 'horizontal',
          tabSnapshotDataUrl: createGroupPreviewDataUrl(group),
        },
      )
        .then((result) => {
          const latest = groupDragSessionRef.current
          if (!latest || latest.pointerId !== current.pointerId) {
            if (result?.previewSessionId) void cancelTabTearOutPreview(result.previewSessionId, { mode: 'discard' })
            setDraggingGroupId((groupId) => (groupId === draggedGroupId ? null : groupId))
            return
          }
          latest.previewBeginInFlight = false
          if (!result) {
            if (latest.dragStage === 'lifting') {
              latest.dragStage = 'reordering'
              setReorderingGroupId(draggedGroupId)
            }
            return
          }
          if (latest.dragStage !== 'lifting') {
            void cancelTabTearOutPreview(result.previewSessionId, { mode: 'discard' })
            return
          }
          latest.previewSessionId = result.previewSessionId
          setReorderingGroupId((groupId) => (groupId === draggedGroupId ? null : groupId))
          clearHorizontalGroupDragGhost()
          void beginTabTearOutLift(result.previewSessionId).catch((error) => {
            console.error('[browser-shell] failed to begin tab group tear-out lift', error)
          })
          if (
            latest.latestScreenPoint.x !== screenPoint.x ||
            latest.latestScreenPoint.y !== screenPoint.y
          ) {
            scheduleUpdatePreview(result.previewSessionId, latest.latestScreenPoint, { phase: 'lifting' })
          }
        })
        .catch((error) => {
          const latest = groupDragSessionRef.current
          if (latest && latest.pointerId === current.pointerId) {
            latest.previewBeginInFlight = false
            if (latest.dragStage === 'lifting') {
              latest.dragStage = 'reordering'
              setReorderingGroupId(draggedGroupId)
            }
          }
          console.error('[browser-shell] failed to begin tab group tear-out preview', error)
        })
    },
    [
      beginTabGroupTearOutPreview,
      beginTabTearOutLift,
      cancelTabTearOutPreview,
      clearHorizontalGroupDragGhost,
      scheduleUpdatePreview,
    ],
  )

  const handleTrackedPointerMove = useCallback(
    (event: PointerEvent) => {
      const groupDrag = groupDragSessionRef.current
      if (groupDrag && event.pointerId === groupDrag.pointerId) {
        const group = tabGroups.find((candidate) => candidate.id === groupDrag.groupId)
        if (!group) return
        const screenPoint = getScreenPointFromPointer(event)
        groupDrag.latestScreenPoint = screenPoint
        const leftTabBand =
          event.clientY < groupDrag.groupRect.top - TAB_TEAR_OUT_DISTANCE_PX ||
          event.clientY > groupDrag.groupRect.bottom + TAB_TEAR_OUT_DISTANCE_PX
        const mainAxisDelta = event.clientX - groupDrag.startX
        if (groupDrag.dragStage === 'lifting') {
          if (!leftTabBand) {
            groupDrag.dragStage = 'reordering'
            setReorderingGroupId(groupDrag.groupId)
            const liveRect = groupElementRefs.current.get(groupDrag.groupId)?.getBoundingClientRect() ?? groupDrag.groupRect
            if (!horizontalGroupDragGhost || horizontalGroupDragGhost.groupId !== groupDrag.groupId) {
              startHorizontalGroupDragGhost(groupDrag.groupId, liveRect, event.clientX)
            }
            updateHorizontalGroupDragGhostPointer(event.clientX)
            if (groupDrag.previewSessionId) {
              void returnTabTearOutToDockedReplica(groupDrag.previewSessionId, screenPoint, {
                alphaOverride: 0,
              })
              scheduleUpdatePreview(groupDrag.previewSessionId, screenPoint, {
                alphaOverride: 0,
                phase: 'reordering',
                tabRect: readDraggedGroupSlotScreenRect(groupDrag.groupId) ?? undefined,
              })
            }
            return
          }
          if (groupDrag.previewSessionId) {
            scheduleUpdatePreview(groupDrag.previewSessionId, screenPoint, { phase: 'lifting' })
          }
          return
        }

        if (groupDrag.dragStage === 'reordering') {
          updateHorizontalGroupDragGhostPointer(event.clientX)
          if (leftTabBand) {
            groupDrag.dragStage = 'lifting'
            if (groupDrag.previewSessionId) {
              setReorderingGroupId((groupId) => (groupId === groupDrag.groupId ? null : groupId))
              void beginTabTearOutLift(groupDrag.previewSessionId).catch((error) => {
                console.error('[browser-shell] failed to begin tab group tear-out lift', error)
              }).finally(() => {
                clearHorizontalGroupDragGhost()
              })
              scheduleUpdatePreview(groupDrag.previewSessionId, screenPoint, {
                alphaOverride: 1,
                phase: 'lifting',
              })
            } else {
              beginHorizontalGroupNativeLift(groupDrag, group, screenPoint)
            }
            return
          }

          const draggedBounds = {
            left: groupDrag.groupRect.left + mainAxisDelta,
            right: groupDrag.groupRect.right + mainAxisDelta,
          }
          const reorderDirection =
            event.movementX < 0 || (event.movementX === 0 && mainAxisDelta < 0) ? 'left' : 'right'
          const targetIndex = computeGroupReorderTargetIndex(draggedBounds, group, reorderDirection)
          if (groupDrag.lastTargetIndex !== targetIndex) {
            groupDrag.lastTargetIndex = targetIndex
            reorderHorizontalUnpinnedGroup(groupDrag.groupId, targetIndex)
            window.browserShell.performTearOutHapticFeedback('alignment')
          }
          if (groupDrag.previewSessionId) {
            scheduleUpdatePreview(groupDrag.previewSessionId, screenPoint, {
              alphaOverride: 0,
              phase: 'reordering',
              tabRect: readDraggedGroupSlotScreenRect(groupDrag.groupId) ?? undefined,
            })
          }
          return
        }

        if (groupDrag.previewBeginInFlight || groupDrag.dragStage !== 'pressed') {
          return
        }

        const intendsLift = leftTabBand
        const intendsReorder = !leftTabBand && Math.abs(mainAxisDelta) >= TAB_REORDER_DISTANCE_PX
        if (!intendsLift && !intendsReorder) {
          return
        }

        groupDrag.previewBeginInFlight = true
        const initialStage: 'reordering' | 'lifting' = intendsLift ? 'lifting' : 'reordering'
        groupDrag.dragStage = initialStage
        const draggedGroupId = groupDrag.groupId
        setDraggingGroupId(draggedGroupId)
        if (initialStage === 'reordering') {
          groupDrag.previewBeginInFlight = false
          setReorderingGroupId(draggedGroupId)
          startHorizontalGroupDragGhost(draggedGroupId, groupDrag.groupRect, event.clientX)
          return
        }

        void beginTabGroupTearOutPreview(
          draggedGroupId,
          screenPoint,
          getScreenRect(groupDrag.groupRect),
          {
            initialPhase: 'lifting',
            orientation: 'horizontal',
            tabSnapshotDataUrl: createGroupPreviewDataUrl(group),
          },
        )
          .then((result) => {
            const latest = groupDragSessionRef.current
            if (!latest || latest.pointerId !== groupDrag.pointerId) {
              if (result?.previewSessionId) void cancelTabTearOutPreview(result.previewSessionId, { mode: 'discard' })
              setDraggingGroupId((groupId) => (groupId === draggedGroupId ? null : groupId))
              return
            }
            latest.previewBeginInFlight = false
            if (!result) {
              setDraggingGroupId((groupId) => (groupId === draggedGroupId ? null : groupId))
              return
            }
            latest.previewSessionId = result.previewSessionId
            if (latest.dragStage === 'lifting') {
              void beginTabTearOutLift(result.previewSessionId).catch((error) => {
                console.error('[browser-shell] failed to begin tab group tear-out lift', error)
              })
            }
            if (
              latest.latestScreenPoint.x !== screenPoint.x ||
              latest.latestScreenPoint.y !== screenPoint.y
            ) {
              void updateTabTearOutPreview(result.previewSessionId, latest.latestScreenPoint, {
                phase: 'lifting',
              })
            }
          })
          .catch((error) => {
            const latest = groupDragSessionRef.current
            if (latest && latest.pointerId === groupDrag.pointerId) latest.previewBeginInFlight = false
            setDraggingGroupId((groupId) => (groupId === draggedGroupId ? null : groupId))
            console.error('[browser-shell] failed to begin tab group tear-out preview', error)
          })
        return
      }

      const current = dragSessionRef.current
      if (!current || event.pointerId !== current.pointerId) {
        return
      }

      const screenPoint = getScreenPointFromPointer(event)
      current.latestScreenPoint = screenPoint

      const movementX = event.clientX - current.lastClientX
      current.lastClientX = event.clientX
      const deltaX = event.clientX - current.startX
      const deltaY = event.clientY - current.startY
      const leftTabBand =
        event.clientY < current.tabRect.top - TAB_TEAR_OUT_DISTANCE_PX ||
        event.clientY > current.tabRect.bottom + TAB_TEAR_OUT_DISTANCE_PX
      const pointerInPinnedDropZone = isPointerInsideRect(event, readPinnedDropZoneClientRect())
      const pinnedDropActive =
        current.dragStage !== 'pressed' &&
        !leftTabBand &&
        pointerInPinnedDropZone

      if (
        current.dragStage === 'reordering' &&
        !current.previewSessionId &&
        (!current.sourcePinned || horizontalDragGhostStateRef.current?.tabId === current.tabId)
      ) {
        updateHorizontalDragGhostPointer(event.clientX)
      }

      if (!pinnedDropActive) {
        current.pinnedDropIndex = null
        setPinnedDropPreviewIndex(null)
        setPinnedDropTargetActive(false)
        if (current.dragStage === 'reordering' && !current.sourcePinned) {
          restoreHorizontalTabDragGhost(current.tabId, event)
        }
      }

      if (current.dragStage === 'reordering' && pinnedDropActive) {
        setUnpinnedPreviewTabId(null)
        clearHorizontalReorderPreview()
        if (current.sourcePinned) {
          clearHorizontalDragGhost()
          updateHorizontalPinnedDragGhost(current.tabId, event, current.tabRect)
        } else {
          updateHorizontalTabToPinnedGhost(current.tabId, event)
        }
        updatePendingGroupDrop(null)
        const pinnedDropIndex = readPinnedDropInsertionIndex(
          { clientX: event.clientX },
          { draggedTabId: current.tabId, sourcePinned: current.sourcePinned },
        )
        current.pinnedDropIndex = pinnedDropIndex
        setPinnedDropPreviewIndex(pinnedDropIndex)
        setPinnedDropTargetActive(true)
        if (current.previewSessionId) {
          scheduleUpdatePreview(current.previewSessionId, screenPoint, {
            alphaOverride: 0,
            phase: 'reordering',
          })
        }
        return
      }

      if (current.dragStage !== 'pressed' && (!current.sourcePinned || current.groupGeometryReady)) {
        const pinnedDragRect = current.sourcePinned
          ? horizontalDragGhostElementRef.current?.getBoundingClientRect() ??
            readDraggedTabClientRect(current.tabId)
          : null
        const draggedSpan = pinnedDragRect
          ? {
              centerY: pinnedDragRect.top + pinnedDragRect.height / 2,
              left: pinnedDragRect.left,
              right: pinnedDragRect.right,
            }
          : projectHorizontalDraggedRect(current.tabRect, deltaX, deltaY)
        const sourceGroupId = current.sourcePinned
          ? null
          : current.sourceGroupId
        const effectiveTargetGroupId = current.previewTargetGroupId
        const movementDirection =
          movementX < 0
            ? 'left'
            : movementX > 0
              ? 'right'
              : null
        if (movementDirection) {
          current.groupPreviewDirection = movementDirection
        }
        const groupPreviewDeltaX =
          current.sourcePinned && current.groupPreviewDirection
            ? current.groupPreviewDirection === 'left'
              ? -1
              : 1
            : deltaX
        const previewTargetGroupId = resolveHorizontalGroupPreviewTarget(draggedSpan, {
          deltaX: groupPreviewDeltaX,
          effectiveTargetGroupId,
          groups: tabGroups,
          lastExitedGroupId: current.lastExitedGroupId,
          stableGroupRects: current.stableGroupRects,
          startTabRect: current.tabRect,
        })
        const effectivePreviewTargetGroupId = previewTargetGroupId === undefined
          ? effectiveTargetGroupId
          : previewTargetGroupId
        const previewTargetGroup = effectivePreviewTargetGroupId
          ? tabGroups.find((group) => group.id === effectivePreviewTargetGroupId) ?? null
          : null
        if (previewTargetGroup?.pinned) {
          setUnpinnedPreviewTabId(null)
          clearHorizontalReorderPreview()
        }
        const reorderDirection =
          current.sourcePinned && current.groupPreviewDirection
            ? current.groupPreviewDirection
            : movementX < 0 || (movementX === 0 && deltaX < 0)
              ? 'left'
              : 'right'
        const previewGroupTabSlots = readHorizontalGroupTabSlots(previewTargetGroup)
        const previewTargetGroupTabIndex = resolveHorizontalGroupPreviewTabIndex({
          direction: reorderDirection,
          draggedBounds: {
            left: draggedSpan.left,
            right: draggedSpan.right,
          },
          draggedTabId: current.tabId,
          group: previewTargetGroup,
          groupRect: effectivePreviewTargetGroupId ? current.stableGroupRects.get(effectivePreviewTargetGroupId) ?? null : null,
          groupTabSlots: previewGroupTabSlots,
          startTabRect: current.tabRect,
          targetGroupId: effectivePreviewTargetGroupId,
        })
        const sourceGroupPlaceholderSide: HorizontalSourceGroupPlaceholderSide | null =
          !current.sourcePinned && effectivePreviewTargetGroupId === null && sourceGroupId
            ? deltaX < 0
              ? 'after-dragged-tab'
              : 'before-dragged-tab'
            : null
        if (
          applyGroupPreviewCandidate(
            current,
            effectivePreviewTargetGroupId,
            previewTargetGroupTabIndex,
            sourceGroupId,
            sourceGroupPlaceholderSide,
            effectiveTargetGroupId,
          )
        ) {
          clearHorizontalReorderPreview()
          scheduleHorizontalHiddenReorderPreviewUpdate(current, screenPoint)
          return
        }
        if (current.dragStage === 'reordering' && effectivePreviewTargetGroupId !== null) {
          clearHorizontalReorderPreview()
          scheduleHorizontalHiddenReorderPreviewUpdate(current, screenPoint)
          return
        }
      }

      if (current.dragStage === 'lifting' && !current.previewSessionId) {
        if (!leftTabBand) {
          const liveRect = resetHorizontalDragBaseline(current, event)
          current.dragStage = 'reordering'
          setTornOutTabId(null)
          setReorderingTabId(current.tabId)
          if (!horizontalDragGhost || horizontalDragGhost.tabId !== current.tabId) {
            if (current.sourcePinned) {
              current.groupGeometryReady = false
              setUnpinnedPreviewTabId(current.tabId)
              startHorizontalPinnedToTabGhost(current.tabId, liveRect, event.clientX)
            } else {
              startHorizontalDragGhost(current.tabId, liveRect, event.clientX)
            }
          }
          updateHorizontalDragGhostPointer(event.clientX)
        }
        return
      }

      // ----- Already lifting: standard tear-out follow behaviour -----
      if (current.dragStage === 'lifting' && current.previewSessionId) {
        // Re-entered the strip Y band: re-dock the lifted preview into the
        // docked replica so the user can resume in-strip reordering. The
        // gesture is fully reversible from here — leaving the band again
        // re-fires `beginLift` via the reordering branch below.
        if (!leftTabBand) {
          const liveRect = resetHorizontalDragBaseline(current, event)
          current.dragStage = 'reordering'
          setTornOutTabId(null)
          setReorderingTabId(current.tabId)
          if (!horizontalDragGhost || horizontalDragGhost.tabId !== current.tabId) {
            if (current.sourcePinned) {
              current.groupGeometryReady = false
              setUnpinnedPreviewTabId(current.tabId)
              startHorizontalPinnedToTabGhost(current.tabId, liveRect, event.clientX)
            } else {
              startHorizontalDragGhost(current.tabId, liveRect, event.clientX)
            }
          }
          updateHorizontalDragGhostPointer(event.clientX)
          void returnTabTearOutToDockedReplica(current.previewSessionId, screenPoint, {
            alphaOverride: 0,
          }).catch((error) => {
            console.error('[browser-shell] failed to return tab tear-out to docked replica', error)
          })
          scheduleUpdatePreview(current.previewSessionId, screenPoint, {
            alphaOverride: 0,
            phase: 'reordering',
            tabRect: getScreenRect(liveRect),
          })
          return
        }
        scheduleUpdatePreview(current.previewSessionId, screenPoint, { phase: 'lifting' })
        return
      }

      // ----- Reordering: in-strip drag, React ghost follows the cursor -----
      if (current.dragStage === 'reordering') {
        updateHorizontalDragGhostPointer(event.clientX)
        if (leftTabBand) {
          // Pointer left the Y band → escalate to full tear-out lift.
          current.dragStage = 'lifting'
          setUnpinnedPreviewTabId(null)
          clearHorizontalReorderPreview()
          if (current.previewSessionId) {
            setReorderingTabId(null)
            setTornOutTabId(current.tabId)
            void beginTabTearOutLift(current.previewSessionId).catch((error) => {
              console.error('[browser-shell] failed to begin tab tear-out lift', error)
            }).finally(() => {
              clearHorizontalDragGhost()
            })
            scheduleUpdatePreview(current.previewSessionId, screenPoint, {
              alphaOverride: 1,
              phase: 'lifting',
            })
          } else {
            beginHorizontalNativeLift(current, screenPoint)
          }
          return
        }
        if (current.sourcePinned) {
          if (current.previewTargetGroupId === null) {
            updatePendingGroupDrop(null)
          }
          if (unpinnedPreviewTabId !== current.tabId) {
            current.groupGeometryReady = false
          }
          setUnpinnedPreviewTabId(current.tabId)
          if (!horizontalDragGhostStateRef.current || horizontalDragGhostStateRef.current.tabId !== current.tabId) {
            startHorizontalPinnedToTabGhost(current.tabId, current.tabRect, event.clientX)
          }
          updateHorizontalDragGhostPointer(event.clientX)
        }
        if (current.sourceGroupPinned && current.previewTargetGroupId === null) {
          setUnpinnedPreviewTabId(current.tabId)
        }
        // Stay in-strip: slide the React ghost and preview neighbour swaps
        // when the dragged tab's active edge crosses their midpoints.
        // Native may be alive here, but with alpha 0; React remains the
        // visible owner while native drives the compact split-drop cards.
        const pinnedDragRect = current.sourcePinned
          ? horizontalDragGhostElementRef.current?.getBoundingClientRect() ??
            readDraggedTabClientRect(current.tabId)
          : null
        const draggedBounds = pinnedDragRect
          ? {
              left: pinnedDragRect.left,
              right: pinnedDragRect.right,
            }
          : {
              left: current.tabRect.left + deltaX,
              right: current.tabRect.right + deltaX,
            }
        const reorderDirection = movementX < 0 || (movementX === 0 && deltaX < 0) ? 'left' : 'right'
        const targetIndex = computeReorderTargetIndex(draggedBounds, current.tabId, reorderDirection)
        const currentIndex = current.lastTargetIndex ?? readPreparedHorizontalTabOrderIndex(current.tabId)
        if (currentIndex === null || targetIndex !== currentIndex) {
          // Soft tactile cue on every preview target change. `alignment` is
          // the lightest pattern NSHapticFeedbackManager exposes, so
          // a long sweep across many tabs feels like a series of
          // gentle ticks rather than the sharper tear-out / re-dock
          // pulses (which use `levelChange`).
          updateHorizontalReorderPreview(current, targetIndex)
        }
        const draggedSlotRect = readDraggedTabSlotScreenRect(current.tabId)
        if (current.previewSessionId) {
          scheduleUpdatePreview(current.previewSessionId, screenPoint, {
            alphaOverride: 0,
            phase: 'reordering',
            tabRect: draggedSlotRect ?? undefined,
          })
        }
        return
      }

      // ----- Pressed: awaiting threshold to enter reordering or lifting ----
      if (current.dragStage !== 'pressed' || current.previewBeginInFlight) {
        return
      }

      const intendsLift = leftTabBand
      const intendsReorder = !leftTabBand && Math.abs(deltaX) >= TAB_REORDER_DISTANCE_PX
      if (!intendsLift && !intendsReorder) {
        return
      }

      const initialStage: 'reordering' | 'lifting' = intendsLift ? 'lifting' : 'reordering'
      current.dragStage = initialStage
      const draggedTabId = current.tabId

      if (initialStage === 'lifting') {
        if (current.sourcePinned) setUnpinnedPreviewTabId(null)
        clearHorizontalReorderPreview()
        setTornOutTabId(draggedTabId)
        setDraggingTabId(draggedTabId)
        beginHorizontalNativeLift(current, screenPoint)
      } else {
        setReorderingTabId(draggedTabId)
        setDraggingTabId(draggedTabId)
        if (current.sourcePinned) {
          updateHorizontalPinnedDragGhost(draggedTabId, event, current.tabRect)
          const pinnedDropIndex = pointerInPinnedDropZone
            ? readPinnedDropInsertionIndex(
                { clientX: event.clientX },
                { draggedTabId: current.tabId, sourcePinned: true },
              )
            : null
          current.pinnedDropIndex = pinnedDropIndex
          if (pointerInPinnedDropZone) {
            setUnpinnedPreviewTabId(null)
            setPinnedDropPreviewIndex(pinnedDropIndex)
            setPinnedDropTargetActive(true)
            updatePendingGroupDrop(null)
            beginHorizontalHiddenReorderPreview(current, screenPoint, current.tabRect)
            return
          }
          current.groupGeometryReady = false
          setUnpinnedPreviewTabId(draggedTabId)
          startHorizontalPinnedToTabGhost(draggedTabId, current.tabRect, event.clientX)
        } else {
          startHorizontalDragGhost(draggedTabId, current.tabRect, event.clientX)
        }
        updateHorizontalDragGhostPointer(event.clientX)
        if (current.sourcePinned) {
          beginHorizontalHiddenReorderPreview(current, screenPoint, current.tabRect)
        }
      }
    },
    [
      beginTabGroupTearOutPreview,
      beginTabTearOutLift,
      beginHorizontalHiddenReorderPreview,
      beginHorizontalGroupNativeLift,
      beginHorizontalNativeLift,
      cancelTabTearOutPreview,
      clearHorizontalDragGhost,
      clearHorizontalGroupDragGhost,
      clearHorizontalReorderPreview,
      computeGroupReorderTargetIndex,
      computeReorderTargetIndex,
      horizontalDragGhost,
      horizontalGroupDragGhost,
      applyGroupPreviewCandidate,
      groupElementRefs,
      readDraggedGroupSlotScreenRect,
      readDraggedTabClientRect,
      readDraggedTabSlotScreenRect,
      readHorizontalGroupTabSlots,
      readPreparedHorizontalTabOrderIndex,
      readPinnedDropInsertionIndex,
      readPinnedDropZoneClientRect,
      resetHorizontalDragBaseline,
      reorderHorizontalUnpinnedGroup,
      restoreHorizontalTabDragGhost,
      returnTabTearOutToDockedReplica,
      scheduleUpdatePreview,
      scheduleHorizontalHiddenReorderPreviewUpdate,
      startHorizontalDragGhost,
      startHorizontalPinnedToTabGhost,
      startHorizontalGroupDragGhost,
      tabGroups,
      unpinnedPreviewTabId,
      updateHorizontalReorderPreview,
      updateHorizontalPinnedDragGhost,
      updateHorizontalTabToPinnedGhost,
      updatePendingGroupDrop,
      updateTabTearOutPreview,
      updateHorizontalDragGhostPointer,
      updateHorizontalGroupDragGhostPointer,
    ],
  )

  const handleTrackedPointerEnd = useCallback(
    async (event: PointerEvent) => {
      const groupDrag = groupDragSessionRef.current
      if (groupDrag && event.pointerId === groupDrag.pointerId) {
        const stageAtRelease = groupDrag.dragStage
        groupDragSessionRef.current = null
        setDraggingGroupId(null)
        if (groupDrag.previewSessionId) {
          const previewSessionId = groupDrag.previewSessionId
          const releasedOutsideTabBand =
            event.clientY < groupDrag.groupRect.top - TAB_TEAR_OUT_DISTANCE_PX ||
            event.clientY > groupDrag.groupRect.bottom + TAB_TEAR_OUT_DISTANCE_PX
          const crossWindowHoverActive = sourceHoverActiveRef.current
          sourceHoverActiveRef.current = false
          if (groupDrag.dragStage === 'lifting' && (releasedOutsideTabBand || crossWindowHoverActive)) {
            setReorderingGroupId((groupId) => (groupId === groupDrag.groupId ? null : groupId))
            clearHorizontalGroupDragGhost()
            void commitTabGroupTearOut(previewSessionId, groupDrag.groupId).catch((error) => {
              console.error('[browser-shell] failed to commit tab group tear-out', error)
              void cancelTabTearOutPreview(previewSessionId)
            })
          } else if (groupDrag.dragStage === 'reordering') {
            void cancelTabTearOutPreview(previewSessionId, { mode: 'discard' })
            await settleHorizontalGroupDragGhostToSlot(groupDrag.groupId)
          } else {
            setReorderingGroupId((groupId) => (groupId === groupDrag.groupId ? null : groupId))
            clearHorizontalGroupDragGhost()
            void cancelTabTearOutPreview(previewSessionId)
          }
        } else {
          sourceHoverActiveRef.current = false
          if (stageAtRelease === 'reordering') {
            await settleHorizontalGroupDragGhostToSlot(groupDrag.groupId)
          } else {
            setReorderingGroupId((groupId) => (groupId === groupDrag.groupId ? null : groupId))
            clearHorizontalGroupDragGhost()
          }
        }
        return
      }

      const current = dragSessionRef.current
      if (!current || event.pointerId !== current.pointerId) {
        return
      }
      const stageAtRelease = current.dragStage
      const releasedOutsideTabBand =
        event.clientY < current.tabRect.top - TAB_TEAR_OUT_DISTANCE_PX ||
        event.clientY > current.tabRect.bottom + TAB_TEAR_OUT_DISTANCE_PX
      const releasedInPinnedDropZone = isPointerInsideRect(event, readPinnedDropZoneClientRect())
      const releasedPinnedDropIndex = releasedInPinnedDropZone
        ? readPinnedDropInsertionIndex(
            { clientX: event.clientX },
            { draggedTabId: current.tabId, sourcePinned: current.sourcePinned },
          )
        : null
      const finalPinnedDropIndex = current.pinnedDropIndex ?? releasedPinnedDropIndex
      const shouldPinTab =
        !current.sourcePinned &&
        stageAtRelease !== 'pressed' &&
        releasedInPinnedDropZone
      const shouldReorderPinnedTab =
        shouldCommitPinnedTabReorderOnRelease({
          finalPinnedDropIndex,
          releasedInPinnedDropZone,
          sourcePinned: current.sourcePinned,
          stageAtRelease,
        })
      const shouldUnpinTab =
        current.sourcePinned &&
        stageAtRelease !== 'pressed' &&
        !releasedInPinnedDropZone &&
        !releasedOutsideTabBand
      const unpinnedDropIndex = shouldUnpinTab
        ? current.lastTargetIndex ?? readUnpinnedDropInsertionIndex({ clientX: event.clientX }, current.tabId)
        : null
      const releasedPendingGroupDrop =
        pendingGroupDropRef.current?.tabId === current.tabId
          ? pendingGroupDropRef.current
          : null
      const shouldCommitHorizontalPreviewOnRelease =
        !releasedPendingGroupDrop || releasedPendingGroupDrop.targetGroupId === null
      const shouldCommitReleasedGroupDrop =
        shouldUnpinTab && releasedPendingGroupDrop !== null && releasedPendingGroupDrop.targetGroupId !== null
      dragSessionRef.current = null
      setDraggingTabId(null)
      setDragSourceGroupPlaceholder(null)
      setUnpinnedPreviewTabId(null)
      setHorizontalReorderPreviewState(null)

      if (shouldPinTab || shouldReorderPinnedTab || shouldUnpinTab) {
        if (!shouldCommitReleasedGroupDrop) {
          updatePendingGroupDrop(null)
        }
        const pinnedDropOrder =
          shouldPinTab || shouldReorderPinnedTab
            ? buildHorizontalPinnedDropOrder(
                pinnedTabSlotEntries,
                current.draggedTabIds,
                finalPinnedDropIndex ?? Number.MAX_SAFE_INTEGER,
              )
            : undefined
        const managedPin = isMainOwnedWindow()
        const targetGroup = managedPin && shouldCommitReleasedGroupDrop && releasedPendingGroupDrop?.targetGroupId
          ? { groupId: releasedPendingGroupDrop.targetGroupId,
              ...(releasedPendingGroupDrop.targetGroupTabIndex == null ? {} : { tabIndex: releasedPendingGroupDrop.targetGroupTabIndex }) }
          : undefined
        if (targetGroup) updatePendingGroupDrop(null)
        const accepted = await setTabPinned(current.tabId, shouldPinTab || shouldReorderPinnedTab, {
          index: shouldPinTab || shouldReorderPinnedTab ? finalPinnedDropIndex : managedPin ? unpinnedDropIndex : null,
          order: pinnedDropOrder,
          ...(targetGroup ? { targetGroup } : {}),
        })
        // Main owns pin + final placement/group membership as one commit.
        // Never race its asynchronous acknowledgement with a renderer repair.
        if (!managedPin && accepted !== false && shouldCommitReleasedGroupDrop) {
          commitPendingGroupDrop(current.tabId)
        } else if (!managedPin && accepted !== false && shouldUnpinTab && unpinnedDropIndex !== null) {
          reorderHorizontalUnpinnedBlock(current.draggedTabIds, unpinnedDropIndex)
        }
        setPinnedDropPreviewIndex(null)
        setPinnedDropTargetActive(false)
        setTornOutTabId(null)
        setReorderingTabId(null)
        sourceHoverActiveRef.current = false
        if (current.previewSessionId) {
          void cancelTabTearOutPreview(current.previewSessionId, { mode: 'discard' })
        }
        if (shouldUnpinTab) {
          await settleHorizontalDragGhostToSlot(current.tabId)
        } else {
          clearHorizontalDragGhost()
        }
        clearHorizontalPinnedDragGhost()
        return
      }

      // Pressed (or no preview yet): just a click. No native session was created.
      if (!current.previewSessionId) {
        if (stageAtRelease === 'reordering') {
          commitPendingGroupDrop(current.tabId)
          if (shouldCommitHorizontalPreviewOnRelease) {
            commitHorizontalReorderPreview(current)
          } else {
            setHorizontalReorderPreviewState(null)
          }
          setTornOutTabId(null)
          sourceHoverActiveRef.current = false
          await settleHorizontalDragGhostToSlot(current.tabId)
          return
        } else {
          updatePendingGroupDrop(null)
        }
        setTornOutTabId(null)
        setReorderingTabId(null)
        clearHorizontalDragGhost()
        clearHorizontalPinnedDragGhost()
        sourceHoverActiveRef.current = false
        return
      }

      // Cross-window hover override: if main has us hovering another
      // same-profile window's bar at release time, treat it as a commit
      // regardless of source-band geometry. Without this, releasing
      // over a target window whose bar shares the source's screen Y
      // is mis-classified as "back into my own strip" and cancels.
      const crossWindowHoverActive = sourceHoverActiveRef.current
      const shouldCommit = crossWindowHoverActive || releasedOutsideTabBand

      // Lifting + (released outside band OR hovering a cross-window
      // target) → commit the tear-out. New-window when no cross-window
      // hover, transfer-into-existing-window when hovering one.
      const previewSessionId = current.previewSessionId
      // Reset the source-hover flag now that the gesture is ending.
      sourceHoverActiveRef.current = false
      if (stageAtRelease === 'lifting' && shouldCommit) {
        updatePendingGroupDrop(null)
        const splitDropDirection = crossWindowHoverActive
          ? null
          : await window.browserShell.getTabTearOutSplitIntent({ previewSessionId })
        setReorderingTabId(null)
        clearHorizontalDragGhost()
        clearHorizontalPinnedDragGhost()
        if (splitDropDirection) {
          const targetClientPoint = { x: event.clientX, y: event.clientY }
          void (async () => {
            try {
              await cancelTabTearOutPreview(previewSessionId, { mode: 'discard' })
              await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
              await splitTabWithTab(current.tabId, splitDropDirection, {
                createNewTabForSameSplitDrop: true,
                createNewTabOnSelfDrop: true,
                targetClientPoint,
              })
            } finally {
              setTornOutTabId(null)
            }
          })().catch((error) => {
            console.error('[browser-shell] failed to split tab from tear-out drop', error)
          })
          return
        }
        // Clear the renderer's torn marker synchronously for real tear-outs so
        // a post-commit render cannot collapse the inner tabs container width.
        // Split drops keep it until the split layout lands, avoiding a one-frame
        // singleton tab reappear.
        setTornOutTabId(null)
        void commitTabTearOut(previewSessionId, current.tabId).catch((error) => {
          console.error('[browser-shell] failed to commit tab tear-out', error)
          void cancelTabTearOutPreview(previewSessionId)
        })
        return
      }

      // Reordering has already landed the React tab in its final slot.
      // Discard the native preview in-place instead of playing the normal
      // snapback, which otherwise looks like a ghost tab flying away.
      if (stageAtRelease === 'reordering') {
        commitPendingGroupDrop(current.tabId)
        if (shouldCommitHorizontalPreviewOnRelease) {
          commitHorizontalReorderPreview(current)
        } else {
          setHorizontalReorderPreviewState(null)
        }
        setTornOutTabId(null)
        void cancelTabTearOutPreview(previewSessionId, { mode: 'discard' })
        await settleHorizontalDragGhostToSlot(current.tabId)
        clearHorizontalPinnedDragGhost()
        return
      }

      // All remaining release paths cancel the preview:
      // - Lifting release inside band (cancelled tear-out)
      // - Pressed-with-session escape (race window)
      // Slot collapse / overlay is reverted now so the cancel snapback
      // animates into the visible tab strip.
      setTornOutTabId(null)
      setReorderingTabId(null)
      clearHorizontalDragGhost()
      clearHorizontalPinnedDragGhost()
      updatePendingGroupDrop(null)
      void cancelTabTearOutPreview(previewSessionId)
    },
    [
      cancelTabTearOutPreview,
      clearHorizontalDragGhost,
      clearHorizontalPinnedDragGhost,
      clearHorizontalGroupDragGhost,
      commitHorizontalReorderPreview,
      commitPendingGroupDrop,
      commitTabGroupTearOut,
      commitTabTearOut,
      pendingGroupDropRef,
      pinnedTabSlotEntries,
      readPinnedDropInsertionIndex,
      readPinnedDropZoneClientRect,
      readUnpinnedDropInsertionIndex,
      reorderHorizontalUnpinnedBlock,
      setTabPinned,
      settleHorizontalGroupDragGhostToSlot,
      settleHorizontalDragGhostToSlot,
      splitTabWithTab,
      updatePendingGroupDrop,
    ],
  )

  useHorizontalPointerGestureController({
    dragSessionRef,
    groupDragSessionRef,
    onPointerEnd: handleTrackedPointerEnd,
    onPointerMove: handleTrackedPointerMove,
    sourceHoverActiveRef,
  })

  const isTabDragInProgress = draggingTabId !== null
  const isHorizontalDragInProgress =
    draggingTabId !== null ||
    draggingGroupId !== null ||
    reorderingTabId !== null ||
    reorderingGroupId !== null ||
    horizontalDragGhost !== null ||
    horizontalGroupDragGhost !== null ||
    horizontalPinnedDragGhost !== null
  const horizontalPinnedFaviconSignature = useMemo(
    () => benchmarkTime('tabsBar.memo.pinnedFaviconSignature', () => pinnedTabSlotEntries
      .flatMap((entry) => {
        if (entry.kind === 'split') return []
        const favicon = entry.tab.favicons[0] || ''
        return favicon ? [favicon] : []
      })
      .join('\n'), {
        pinnedSlotCount: pinnedTabSlotEntries.length,
      }),
    [pinnedTabSlotEntries],
  )
  const [
    horizontalPinnedFaviconBorderColorsByFavicon,
    setHorizontalPinnedFaviconBorderColorsByFavicon,
  ] = useState(() => new Map<string, PinnedFaviconBorderColors>())

  useEffect(() => {
    if (!horizontalPinnedFaviconSignature) return

    let cancelled = false
    const favicons = horizontalPinnedFaviconSignature.split('\n').filter(Boolean)

    for (const favicon of favicons) {
      if (horizontalPinnedFaviconBorderColorsByFavicon.has(favicon)) continue
      void getPinnedFaviconBorderColors(favicon).then((colors) => {
        if (cancelled || !colors) return
        setHorizontalPinnedFaviconBorderColorsByFavicon((current) => {
          if (current.has(favicon)) return current
          const next = new Map(current)
          next.set(favicon, colors)
          return next
        })
      })
    }

    return () => {
      cancelled = true
    }
  }, [horizontalPinnedFaviconBorderColorsByFavicon, horizontalPinnedFaviconSignature])

  const pinnedDragSourceTabId = useMemo(
    () =>
      draggingTabId !== null && pinnedTabSlotEntries.some((entry) =>
        entry.leaves.some((leaf) => leaf.tabId === draggingTabId),
      )
        ? draggingTabId
        : null,
    [draggingTabId, pinnedTabSlotEntries],
  )
  const visiblePinnedTabSlotEntries = useMemo(
    () => benchmarkTime('tabsBar.memo.visiblePinnedEntries', () => pinnedDragSourceTabId === null
      ? pinnedTabSlotEntries
      : pinnedTabSlotEntries.filter((entry) =>
          !entry.leaves.some((leaf) => leaf.tabId === pinnedDragSourceTabId),
        ), {
        pinnedSlotCount: pinnedTabSlotEntries.length,
        pinnedDragSourceTabId,
      }),
    [pinnedDragSourceTabId, pinnedTabSlotEntries],
  )
  const pinnedPlaceholderIndex =
    pinnedDropPreviewIndex === null
      ? -1
      : Math.max(0, Math.min(visiblePinnedTabSlotEntries.length, pinnedDropPreviewIndex))
  const horizontalPinnedItems: Array<HorizontalTabSlotEntry | null> = useMemo(
    () => benchmarkTime('tabsBar.memo.horizontalPinnedItems', () => pinnedDropPreviewIndex === null
      ? visiblePinnedTabSlotEntries
      : [
          ...visiblePinnedTabSlotEntries.slice(0, pinnedPlaceholderIndex),
          null,
          ...visiblePinnedTabSlotEntries.slice(pinnedPlaceholderIndex),
        ], {
        pinnedDropPreviewIndex,
        pinnedSlotCount: visiblePinnedTabSlotEntries.length,
      }),
    [pinnedDropPreviewIndex, pinnedPlaceholderIndex, visiblePinnedTabSlotEntries],
  )
  const horizontalPinnedLayoutSignature = useMemo(
    () => horizontalPinnedItems
      .map((entry) => entry?.slotId ?? `horizontal-pinned-placeholder:${pinnedPlaceholderIndex}`)
      .join('|'),
    [horizontalPinnedItems, pinnedPlaceholderIndex],
  )

  useLayoutEffect(() => {
    const previousRects = previousHorizontalPinnedRectsRef.current
    const nextRects = new Map<number, HorizontalPinnedMotionRect>()

    for (const [tabId, element] of pinnedTabElementRefs.current) {
      if (!element.isConnected) continue
      const rect = element.getBoundingClientRect()
      const nextRect = {
        height: rect.height,
        left: rect.left,
        top: rect.top,
        width: rect.width,
      }
      nextRects.set(tabId, nextRect)
      const previousRect = previousRects.get(tabId)
      if (!previousRect) continue

      const deltaX = previousRect.left - nextRect.left
      const deltaY = previousRect.top - nextRect.top
      const scaleX = nextRect.width > 0 ? previousRect.width / nextRect.width : 1
      const scaleY = nextRect.height > 0 ? previousRect.height / nextRect.height : 1
      if (
        Math.abs(deltaX) < 0.5 &&
        Math.abs(deltaY) < 0.5 &&
        Math.abs(scaleX - 1) < 0.01 &&
        Math.abs(scaleY - 1) < 0.01
      ) {
        continue
      }

      activeHorizontalPinnedAnimationsRef.current.get(tabId)?.cancel()
      element.style.setProperty('transform-origin', 'top left')
      element.style.setProperty('will-change', 'transform')
      const animation = element.animate(
        [
          {
            transform: `translate3d(${roundToHundredth(deltaX)}px, ${roundToHundredth(deltaY)}px, 0) scale(${scaleX}, ${scaleY})`,
          },
          {
            transform: 'translate3d(0, 0, 0) scale(1, 1)',
          },
        ],
        {
          duration: HORIZONTAL_PINNED_REORDER_MOTION_DURATION_MS,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'none',
        },
      )
      activeHorizontalPinnedAnimationsRef.current.set(tabId, animation)
      void animation.finished
        .catch(() => {})
        .then(() => {
          if (activeHorizontalPinnedAnimationsRef.current.get(tabId) !== animation) return
          activeHorizontalPinnedAnimationsRef.current.delete(tabId)
          element.style.removeProperty('transform-origin')
          element.style.removeProperty('will-change')
        })
    }

    previousHorizontalPinnedRectsRef.current = nextRects
  }, [horizontalPinnedLayoutSignature])

  useLayoutEffect(() => {
    const activeAnimations = activeHorizontalPinnedAnimationsRef.current
    return () => {
      for (const animation of activeAnimations.values()) {
        animation.cancel()
      }
      activeAnimations.clear()
    }
  }, [])

  const renderPinnedTabItem = (entry: HorizontalTabSlotEntry) => {
    const tab = entry.tab
    const tabTitle = getBrowserTabChromeTitle(tab)
    const isSplitGroup = entry.kind === 'split'
    const favicon = isSplitGroup ? '' : tab.favicons[0] || ''
    const faviconSrc = getRenderableFaviconSrc(favicon)
    const isRadiusFavicon = isRadiusInternalPageFavicon(faviconSrc)
    const hoverPreviewItems = buildTabHoverCardPreviewItems(
      isSplitGroup ? entry.leaves.map((leaf) => tabById.get(leaf.tabId)) : [tab],
      { includeDefaultRows: isSplitGroup },
    )
    const isActiveSlot = isTabSlotEntryActive(entry.leaves, activeSlotState)
    const isAgentClaimed = entry.leaves.some((leaf) => agentClaimedTabIds.has(leaf.tabId))
    const isReordering = reorderingTabId === tab.tabId
    const isTornOut = tornOutTabId === tab.tabId
    const isVisuallyHovered =
      !isTabDragInProgress &&
      popoverPreviewTabId === tab.tabId
    const faviconBorderColors = favicon
      ? horizontalPinnedFaviconBorderColorsByFavicon.get(favicon)
      : undefined
    const activePinnedStyle: HorizontalPinnedFaviconBorderStyle | undefined =
      isActiveSlot && faviconBorderColors
        ? {
            '--tabs-sidebar-pinned-active-border-bottom': faviconBorderColors.bottom,
            '--tabs-sidebar-pinned-active-border-left': faviconBorderColors.left,
            '--tabs-sidebar-pinned-active-border-right': faviconBorderColors.right,
            '--tabs-sidebar-pinned-active-border-top': faviconBorderColors.top,
          }
        : undefined

    return (
      <button
        key={entry.slotId}
        ref={(element) => setPinnedTabElementRef(tab.tabId, element)}
        type="button"
        className="horizontal-pinned-tab"
        data-active={isActiveSlot ? 'true' : 'false'}
        data-agent-claimed={isAgentClaimed ? 'true' : undefined}
        data-favicon-border={isActiveSlot && faviconBorderColors ? 'true' : 'false'}
        data-hovered={isVisuallyHovered ? 'true' : 'false'}
        data-reordering={isReordering ? 'true' : 'false'}
        data-torn-out={isTornOut ? 'true' : 'false'}
        style={activePinnedStyle}
        aria-label={tabTitle}
        onMouseEnter={(event) => {
          if (dragSessionRef.current) return
          const hoverCardActionPayload = tabHoverCardActions.getActionPayload(tab)
          tabHoverCard.requestShow(event.currentTarget, {
            tabId: tab.tabId,
            title: tabTitle,
            url: tab.url || '',
            displayHost: isSplitGroup ? undefined : getTabHoverCardDisplayHost(tab),
            favicon: tab.favicons[0],
            items: hoverPreviewItems,
            ...hoverCardActionPayload,
            showBookmarkAction: isSplitGroup
              ? false
              : hoverCardActionPayload.showBookmarkAction,
          })
        }}
        onMouseLeave={() => {
          tabHoverCard.scheduleHide()
        }}
        onClick={() => handleSelectTab(tab.tabId)}
        onContextMenu={(event) => handleShowTabContextMenu(event, tab.tabId, null)}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.stopPropagation()
          tabHoverCard.hide()
          const tabRect = event.currentTarget.getBoundingClientRect()
          handleSelectTab(tab.tabId)
          dragSessionRef.current = {
            candidateTarget: null,
            dragStage: 'pressed',
            draggedTabIds: entry.leaves.map((leaf) => leaf.tabId),
            groupGeometryReady: false,
            groupPreviewDirection: null,
            latestScreenPoint: getScreenPointFromPointer(event),
            lastClientX: event.clientX,
            lastExitedGroupId: null,
            lastTargetIndex: null,
            pinnedDropIndex: null,
            pointerId: event.pointerId,
            previewBeginInFlight: false,
            previewSessionId: null,
            previewTargetGroupId: null,
            sourceGroupId: null,
            sourceGroupPinned: false,
            sourcePinned: true,
            stableGroupRects: readStableGroupRects(),
            startX: event.clientX,
            startY: event.clientY,
            tabId: tab.tabId,
            tabRect,
          }
          refreshPreparedHorizontalGeometry()
          setDragSourceGroupPlaceholder(null)
        }}
      >
        <span
          className="horizontal-pinned-tab__favicon"
          data-has-image={faviconSrc ? 'true' : 'false'}
          data-chat-app-favicon={isChatAppFavicon(faviconSrc || '') || undefined}
          data-icon={isSplitGroup ? 'split' : undefined}
          data-radius-internal-favicon={isRadiusFavicon ? 'true' : undefined}
        >
          {isSplitGroup ? (
            <SplitTabIcon />
          ) : faviconSrc ? (
            <img
              src={faviconSrc}
              alt=""
              draggable={false}
              onDragStart={preventHorizontalFaviconDrag}
            />
          ) : (
            <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor">
              <circle cx="5" cy="5" r="4" opacity="0.34" />
            </svg>
          )}
        </span>
      </button>
    )
  }

  const horizontalPinnedTabs = benchmarkTime('tabsBar.render.pinnedTabsJsx', () => (
    horizontalPinnedItems.length > 0 ? (
      <>
        {horizontalPinnedItems.map((entry) =>
          entry
            ? renderPinnedTabItem(entry)
            : (
                <span
                  key="horizontal-pinned-placeholder"
                  className="horizontal-pinned-tab horizontal-pinned-tab--placeholder"
                  aria-hidden="true"
                />
              ),
        )}
      </>
    ) : null
  ), {
    itemCount: horizontalPinnedItems.length,
  })

  const renderHorizontalPinnedDragGhost = () => {
    if (!horizontalPinnedDragGhost) return null
    const entry = allTabSlotEntries.find((candidate) =>
      candidate.leaves.some((leaf) => leaf.tabId === horizontalPinnedDragGhost.tabId),
    )
    if (!entry) return null
    const tab = entry.tab
    const isSplitGroup = entry.kind === 'split'
    const favicon = isSplitGroup ? '' : tab.favicons[0] || ''
    const faviconSrc = getRenderableFaviconSrc(favicon)
    const isRadiusFavicon = isRadiusInternalPageFavicon(faviconSrc)
    const isActiveSlot = isTabSlotEntryActive(entry.leaves, activeSlotState)
    const faviconBorderColors = favicon
      ? horizontalPinnedFaviconBorderColorsByFavicon.get(favicon)
      : undefined
    const activePinnedStyle: HorizontalPinnedFaviconBorderStyle | undefined =
      isActiveSlot && faviconBorderColors
        ? {
            '--tabs-sidebar-pinned-active-border-bottom': faviconBorderColors.bottom,
            '--tabs-sidebar-pinned-active-border-left': faviconBorderColors.left,
            '--tabs-sidebar-pinned-active-border-right': faviconBorderColors.right,
            '--tabs-sidebar-pinned-active-border-top': faviconBorderColors.top,
          }
        : undefined

    return (
      <div
        className="horizontal-pinned-drag-ghost"
        aria-hidden="true"
        style={{
          height: `${horizontalPinnedDragGhost.height}px`,
          left: `${horizontalPinnedDragGhost.left}px`,
          top: `${horizontalPinnedDragGhost.top}px`,
          width: `${horizontalPinnedDragGhost.width}px`,
        }}
      >
        <div
          className="horizontal-pinned-tab"
          data-active={isActiveSlot ? 'true' : 'false'}
          data-favicon-border={isActiveSlot && faviconBorderColors ? 'true' : 'false'}
          data-hovered="false"
          data-reordering="false"
          data-torn-out="false"
          style={activePinnedStyle}
        >
          <span
            className="horizontal-pinned-tab__favicon"
            data-has-image={faviconSrc ? 'true' : 'false'}
            data-chat-app-favicon={isChatAppFavicon(faviconSrc || '') || undefined}
            data-icon={isSplitGroup ? 'split' : undefined}
            data-radius-internal-favicon={isRadiusFavicon ? 'true' : undefined}
          >
            {isSplitGroup ? (
              <SplitTabIcon />
            ) : faviconSrc ? (
              <img
                src={faviconSrc}
                alt=""
                draggable={false}
                onDragStart={preventHorizontalFaviconDrag}
              />
            ) : (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor">
                <circle cx="5" cy="5" r="4" opacity="0.34" />
              </svg>
            )}
          </span>
        </div>
      </div>
    )
  }

  const renderTabItem = useCallback((
    entry: HorizontalTabSlotEntry,
    tabGroup: TabGroup | null,
  ): ReactNode => {
    const tabId = entry.tab.tabId
    const activeLeafId = horizontalTabActiveSignature(entry, activeSlotState)
    const splitChildSignature = splitChildTabSignature(entry, tabById)
    const isAgentClaimed = entry.leaves.some((leaf) => agentClaimedTabIds.has(leaf.tabId))
    const layoutWidth = horizontalTabLayoutWidthById.get(tabId)
    const cached = horizontalTabItemElementCacheRef.current.get(tabId)
    if (
      cached &&
      cached.activeLeafId === activeLeafId &&
      cached.allTabSlotEntriesRef === allTabSlotEntriesRef &&
      cached.dragSessionRef === dragSessionRef &&
      cached.entry === entry &&
      cached.handleCloseTab === handleCloseTab &&
      cached.handleRenameTab === handleRenameTab &&
      cached.handleSelectTab === handleSelectTab &&
      cached.handleShowTabContextMenu === handleShowTabContextMenu &&
      cached.isAgentClaimed === isAgentClaimed &&
      cached.isDraggingTab === (draggingTabId === tabId) &&
      cached.isPopoverPreviewTab === (popoverPreviewTabId === tabId) &&
      cached.isReorderingTab === (reorderingTabId === tabId) &&
      cached.isTabDragInProgress === isTabDragInProgress &&
      cached.isTornOutTab === (tornOutTabId === tabId) &&
      cached.layoutWidth === layoutWidth &&
      cached.readStableGroupRects === readStableGroupRects &&
      cached.refreshPreparedHorizontalGeometry === refreshPreparedHorizontalGeometry &&
      cached.setDragSourceGroupPlaceholder === setDragSourceGroupPlaceholder &&
      cached.setTabElementRef === setTabElementRef &&
      cached.tabElementRefs === tabElementRefs &&
      cached.tabGroup === tabGroup &&
      cached.tabGroups === tabGroups &&
      cached.tabHoverCard === tabHoverCard &&
      cached.tabHoverCardActions === tabHoverCardActions &&
      cached.tabTitleEditing === tabTitleEditing &&
      cached.tabSlotEntriesRef === tabSlotEntriesRef &&
      cached.splitChildSignature === splitChildSignature
    ) {
      recordBenchmarkEvent('tabsBar.tabItemElementCache.hit', { tabId })
      return cached.node
    }

    const missReason = firstHorizontalTabItemCacheMissReason({
      activeLeafId,
      cached,
      dragSessionRef,
      draggingTabId,
      entry,
      handleCloseTab,
      handleRenameTab,
      handleSelectTab,
      handleShowTabContextMenu,
      isAgentClaimed,
      isTabDragInProgress,
      layoutWidth,
      popoverPreviewTabId,
      readStableGroupRects,
      reorderingTabId,
      refreshPreparedHorizontalGeometry,
      setDragSourceGroupPlaceholder,
      setTabElementRef,
      splitChildSignature,
      tabElementRefs,
      tabGroup,
      tabGroups,
      tabHoverCard,
      tabHoverCardActions,
      tabTitleEditing,
      tabId,
      tornOutTabId,
    })
    recordBenchmarkEvent('tabsBar.tabItemElementCache.miss', { reason: missReason, tabId })
    recordBenchmarkEvent(`tabsBar.tabItemElementCache.miss.${missReason}`, { tabId })
    const node = (
      <HorizontalTabItem
        key={tabId}
        activeSlotState={activeSlotState}
        allTabSlotEntriesRef={allTabSlotEntriesRef}
        dragSessionRef={dragSessionRef}
        draggingTabId={draggingTabId}
        entry={entry}
        handleCloseTab={handleCloseTab}
        handleRenameTab={handleRenameTab}
        handleSelectTab={handleSelectTab}
        handleShowTabContextMenu={handleShowTabContextMenu}
        isAgentClaimed={isAgentClaimed}
        isTabDragInProgress={isTabDragInProgress}
        layoutWidth={horizontalTabLayoutWidthById.get(entry.tab.tabId)}
        popoverPreviewTabId={popoverPreviewTabId}
        readStableGroupRects={readStableGroupRects}
        refreshPreparedHorizontalGeometry={refreshPreparedHorizontalGeometry}
        reorderingTabId={reorderingTabId}
        setDragSourceGroupPlaceholder={setDragSourceGroupPlaceholder}
        setTabElementRef={setTabElementRef}
        tabById={tabById}
        tabElementRefs={tabElementRefs}
        tabGroup={tabGroup}
        tabGroups={tabGroups}
        tabHoverCard={tabHoverCard}
        tabHoverCardActions={tabHoverCardActions}
        tabTitleEditing={tabTitleEditing}
        tabSlotEntriesRef={tabSlotEntriesRef}
        tornOutTabId={tornOutTabId}
      />
    )
    horizontalTabItemElementCacheRef.current.set(tabId, {
      activeLeafId,
      allTabSlotEntriesRef,
      dragSessionRef,
      entry,
      handleCloseTab,
      handleRenameTab,
      handleSelectTab,
      handleShowTabContextMenu,
      isAgentClaimed,
      isDraggingTab: draggingTabId === tabId,
      isPopoverPreviewTab: popoverPreviewTabId === tabId,
      isReorderingTab: reorderingTabId === tabId,
      isTabDragInProgress,
      isTornOutTab: tornOutTabId === tabId,
      layoutWidth,
      node,
      readStableGroupRects,
      refreshPreparedHorizontalGeometry,
      setDragSourceGroupPlaceholder,
      setTabElementRef,
      tabElementRefs,
      tabGroup,
      tabGroups,
      tabHoverCard,
      tabHoverCardActions,
      tabTitleEditing,
      tabSlotEntriesRef,
      splitChildSignature,
    })
    return node
  }, [
    activeSlotState,
    agentClaimedTabIds,
    allTabSlotEntriesRef,
    draggingTabId,
    handleCloseTab,
    handleRenameTab,
    handleSelectTab,
    handleShowTabContextMenu,
    horizontalTabLayoutWidthById,
    isTabDragInProgress,
    popoverPreviewTabId,
    readStableGroupRects,
    refreshPreparedHorizontalGeometry,
    setTabElementRef,
    tabById,
    tabElementRefs,
    tabGroups,
    tabHoverCard,
    tabHoverCardActions,
    tabTitleEditing,
    tabSlotEntriesRef,
    tornOutTabId,
    reorderingTabId,
  ])

  const renderHorizontalDragGhost = () => {
    if (!horizontalDragGhost) return null
    const entry = allTabSlotEntries.find((candidate) => candidate.tab.tabId === horizontalDragGhost.tabId)
    if (!entry) return null
    const tab = entry.tab
    const tabTitle = getBrowserTabChromeTitle(tab)
    const slotLeaves = entry.leaves
    const isSplitGroup = entry.kind === 'split'
    const favicon = tab.favicons[0] || ''
    const faviconSrc = getRenderableFaviconSrc(favicon)
    const isRadiusFavicon = isRadiusInternalPageFavicon(faviconSrc)
    const isActiveSlot = isTabSlotEntryActive(slotLeaves, activeSlotState)
    return (
      <div
        ref={horizontalDragGhostElementRef}
        className="tab horizontal-tab-drag-ghost"
        data-active={isActiveSlot}
        data-dragging="true"
        data-drag-origin={horizontalDragGhost.origin}
        data-hovered={isActiveSlot ? 'false' : 'true'}
        data-width-mode="auto"
        aria-hidden="true"
        style={{
          position: 'absolute',
          left: `${horizontalDragGhost.left}px`,
          top: `${horizontalDragGhost.top}px`,
          width: `${horizontalDragGhost.width}px`,
          height: `${horizontalDragGhost.height}px`,
          maxWidth: `${horizontalDragGhost.width}px`,
          minWidth: 0,
          pointerEvents: 'none',
          transform: 'translate3d(0, 0, 0)',
          willChange: 'transform',
          zIndex: 1000,
        } as CSSProperties}
      >
        {isActiveSlot && (
          <>
            <div className="tab-flare tab-flare-left">
              <svg viewBox="0 0 22 22" preserveAspectRatio="none">
                <path d="M22 22 L22 0 C22 20 20 22 0 22 Z" />
              </svg>
            </div>
            <div className="tab-flare tab-flare-right">
              <svg viewBox="0 0 22 22" preserveAspectRatio="none">
                <path d="M0 22 L0 0 C0 20 2 22 22 22 Z" />
              </svg>
            </div>
            <div
              className="tab-active-bg"
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                bottom: -4,
                borderRadius: '10px 10px 0 0',
                zIndex: -1,
              }}
            />
          </>
        )}
        <div className="horizontal-tab-drag-ghost__content">
          {isSplitGroup ? (
            <div className="tab-split-group">
              {slotLeaves.map((leaf) => {
                const childTab = tabs.find((candidate) => candidate.tabId === leaf.tabId)
                const childTitle = getBrowserTabChromeTitle(childTab)
                const childFavicon = childTab?.favicons[0] || ''
                const childFaviconSrc = getRenderableFaviconSrc(childFavicon)
                const childIsRadiusFavicon = isRadiusInternalPageFavicon(childFaviconSrc)
                const childActive = isTabSlotLeafActive(leaf, activeSlotState)
                return (
                  <div
                    key={leaf.id}
                    className="tab-split-segment"
                    data-active={childActive ? 'true' : 'false'}
                  >
                    <div className="tab-split-focus" aria-label={`Focus split tab ${childTitle}`}>
                      <span
                        className="tab-split-favicon"
                        data-has-image={childFaviconSrc ? 'true' : 'false'}
                        data-chat-app-favicon={isChatAppFavicon(childFaviconSrc || '') || undefined}
                        data-radius-internal-favicon={childIsRadiusFavicon ? 'true' : undefined}
                      >
                        {childFaviconSrc ? (
                          <img src={childFaviconSrc} alt="" />
                        ) : (
                          <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor">
                            <circle cx="5" cy="5" r="4" opacity="0.3" />
                          </svg>
                        )}
                      </span>
                      <BrowserChromeTitleText
                        animateFromNewChat={shouldAnimateBrowserTabChromeTitle(childTab)}
                        animationIdentity={getBrowserTabChromeTitleAnimationIdentity(childTab)}
                        className="tab-split-title"
                        diffStats={getBrowserTabChromeDiffStats(childTab)}
                        title={childTitle}
                      />
                      <TabAudioIndicator
                        audible={childTab?.audible === true}
                        muted={childTab?.muted === true}
                        className="tab-audio-indicator"
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="horizontal-tab-drag-ghost__single">
              <div
                className="tab-favicon"
                data-has-image={faviconSrc ? 'true' : 'false'}
                data-chat-app-favicon={isChatAppFavicon(faviconSrc || '') || undefined}
                data-radius-internal-favicon={isRadiusFavicon ? 'true' : undefined}
              >
                {faviconSrc ? (
                  <img
                    src={faviconSrc}
                    alt=""
                    style={{ width: 18, height: 18, objectFit: 'cover', borderRadius: 3 }}
                  />
                ) : (
                  <svg width="12" height="12" viewBox="0 0 10 10" fill="currentColor">
                    <circle cx="5" cy="5" r="4" opacity="0.3" />
                  </svg>
                )}
              </div>
              <BrowserChromeTitleText
                animateFromNewChat={shouldAnimateBrowserTabChromeTitle(tab)}
                animationIdentity={getBrowserTabChromeTitleAnimationIdentity(tab)}
                className="tab-title"
                diffStats={getBrowserTabChromeDiffStats(tab)}
                title={tabTitle}
              />
            </div>
          )}
        </div>
      </div>
    )
  }

  const renderHorizontalGroupDragGhost = () => {
    if (!horizontalGroupDragGhost) return null
    const item = horizontalTabItems.find(
      (candidate): candidate is Extract<typeof horizontalTabItems[number], { kind: 'group-run' }> =>
        candidate.kind === 'group-run' && candidate.group.id === horizontalGroupDragGhost.groupId,
    )
    if (!item) return null
    const selectedCollapsedGroupTabs = item.group.collapsed
      ? item.tabs.filter((entry) => isTabSlotEntryActive(entry.leaves, activeSlotState))
      : []
    const selectedCollapsedGroupTabIds = new Set(
      selectedCollapsedGroupTabs.map((entry) => entry.tab.tabId),
    )
    const visibleGroupTabs = item.group.collapsed
      ? selectedCollapsedGroupTabs
      : item.tabs
    const groupPreviewEntries = item.group.collapsed
      ? item.tabs.filter((entry) => !selectedCollapsedGroupTabIds.has(entry.tab.tabId))
      : item.tabs
    const groupOverflowCount = groupPreviewEntries.length > 4 ? groupPreviewEntries.length - 3 : 0
    const groupPreviewTabs = groupPreviewEntries.slice(0, 4).map((entry) => entry.tab)
    const showOverflow = groupOverflowCount > 0
    const previewTabs = showOverflow ? groupPreviewTabs.slice(0, 3) : groupPreviewTabs
    const groupPreviewCount = previewTabs.length + (showOverflow ? 1 : 0)
    const groupIsActive = item.tabs.some((entry) =>
      isTabSlotEntryActive(entry.leaves, activeSlotState),
    )
    const groupIsAgentClaimed = agentClaimedGroupIds.has(item.group.id)

    const renderGhostTab = (entry: HorizontalTabSlotEntry) => {
      const tab = entry.tab
      const tabTitle = getBrowserTabChromeTitle(tab)
      const favicon = tab.favicons[0] || ''
      const faviconSrc = getRenderableFaviconSrc(favicon)
      const isRadiusFavicon = isRadiusInternalPageFavicon(faviconSrc)
      const isActiveSlot = isTabSlotEntryActive(entry.leaves, activeSlotState)
      return (
        <div
          key={tab.tabId}
          className="tab"
          data-active={isActiveSlot}
          data-dragging="false"
          data-hovered="false"
          data-in-group="true"
          data-torn-out="false"
          data-reordering="false"
          data-width-mode="auto"
        >
          {isActiveSlot && (
            <>
              <div className="tab-flare tab-flare-left">
                <svg viewBox="0 0 22 22" preserveAspectRatio="none">
                  <path d="M22 22 L22 0 C22 20 20 22 0 22 Z" />
                </svg>
              </div>
              <div className="tab-flare tab-flare-right">
                <svg viewBox="0 0 22 22" preserveAspectRatio="none">
                  <path d="M0 22 L0 0 C0 20 2 22 22 22 Z" />
                </svg>
              </div>
              <div
                className="tab-active-bg"
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  right: 0,
                  bottom: -4,
                  borderRadius: '10px 10px 0 0',
                  zIndex: -1,
                }}
              />
            </>
          )}
          <div
            style={{
              position: 'relative',
              zIndex: 1,
              width: '100%',
              height: '100%',
              minWidth: 0,
              display: 'flex',
              alignItems: 'center',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', width: '100%', minWidth: 0 }}>
              <div
                className="tab-favicon"
                data-has-image={faviconSrc ? 'true' : 'false'}
                data-chat-app-favicon={isChatAppFavicon(faviconSrc || '') || undefined}
                data-radius-internal-favicon={isRadiusFavicon ? 'true' : undefined}
              >
                {faviconSrc ? (
                  <img
                    src={faviconSrc}
                    alt=""
                    style={{ width: 18, height: 18, objectFit: 'cover', borderRadius: 3 }}
                  />
                ) : (
                  <svg width="12" height="12" viewBox="0 0 10 10" fill="currentColor">
                    <circle cx="5" cy="5" r="4" opacity="0.3" />
                  </svg>
                )}
              </div>
              <BrowserChromeTitleText
                animateFromNewChat={shouldAnimateBrowserTabChromeTitle(tab)}
                animationIdentity={getBrowserTabChromeTitleAnimationIdentity(tab)}
                className="tab-title"
                diffStats={getBrowserTabChromeDiffStats(tab)}
                title={tabTitle}
              />
            </div>
          </div>
        </div>
      )
    }

    return (
      <div
        ref={horizontalGroupDragGhostElementRef}
        className="tab-group-run"
        data-active={groupIsActive ? 'true' : 'false'}
        data-agent-claimed={groupIsAgentClaimed ? 'true' : undefined}
        data-collapsed={item.group.collapsed ? 'true' : 'false'}
        data-collapsed-active-visible={selectedCollapsedGroupTabs.length > 0 ? 'true' : 'false'}
        data-dragging="true"
        data-reordering="false"
        aria-hidden="true"
        style={{
          position: 'absolute',
          '--tabs-horizontal-group-visible-tabs': String(Math.max(1, visibleGroupTabs.length)),
          left: `${horizontalGroupDragGhost.left}px`,
          top: `${horizontalGroupDragGhost.top}px`,
          flexBasis: `${horizontalGroupDragGhost.width}px`,
          flexGrow: 0,
          flexShrink: 0,
          width: `${horizontalGroupDragGhost.width}px`,
          height: `${horizontalGroupDragGhost.height}px`,
          maxWidth: `${horizontalGroupDragGhost.width}px`,
          minWidth: 0,
          WebkitAppRegion: 'no-drag',
          pointerEvents: 'none',
          transform: 'translate3d(0, 0, 0)',
          willChange: 'transform',
          zIndex: 1000,
        } as CSSProperties}
      >
        <div
          aria-hidden="true"
          className="tab-group-run__surface"
          style={{ width: `${horizontalGroupDragGhost.width}px` }}
        />
        <button
          type="button"
          className="tab-group-run__label"
          tabIndex={-1}
        >
          <span className="tab-group-run__name">{item.group.name}</span>
          {item.group.collapsed && groupPreviewCount > 0 ? (
            <span
              className="tab-group-run__favicon-preview"
              data-count={Math.min(groupPreviewCount, 4)}
              data-overflow={showOverflow ? 'true' : 'false'}
              aria-hidden="true"
            >
              {previewTabs.map((tab) => {
                const groupFavicon = tab.favicons[0] || ''
                const groupFaviconSrc = getRenderableFaviconSrc(groupFavicon)
                const groupIsRadiusFavicon = isRadiusInternalPageFavicon(groupFaviconSrc)
                return (
                  <span
                    key={tab.tabId}
                    className="tab-group-run__favicon-chip"
                    data-has-image={groupFaviconSrc ? 'true' : 'false'}
                    data-radius-internal-favicon={groupIsRadiusFavicon ? 'true' : undefined}
                  >
                    {groupFaviconSrc ? (
                      <img src={groupFaviconSrc} alt="" />
                    ) : (
                      <svg width="9" height="9" viewBox="0 0 10 10" fill="currentColor">
                        <circle cx="5" cy="5" r="4" opacity="0.45" />
                      </svg>
                    )}
                  </span>
                )
              })}
              {showOverflow ? (
                <span
                  key="overflow"
                  className="tab-group-run__favicon-chip tab-group-run__favicon-overflow"
                  data-has-image="false"
                >
                  {groupOverflowCount}
                </span>
              ) : null}
            </span>
          ) : null}
        </button>
        <div className="tab-group-run__tabs">
          {visibleGroupTabs.map((entry) => renderGhostTab(entry))}
        </div>
        <button
          type="button"
          className="tab-group-run__close"
          data-visible={visibleGroupTabs.length > 0 ? 'true' : 'false'}
          tabIndex={-1}
          aria-hidden="true"
        >
          <svg width="14" height="14" viewBox="0 0 8 8" fill="currentColor">
            <path d="M4.7 4l2.15-2.15a.5.5 0 0 0-.7-.7L4 3.29 1.85 1.15a.5.5 0 1 0-.7.7L3.29 4 1.15 6.15a.5.5 0 0 0 .7.7L4 4.71l2.15 2.14a.5.5 0 0 0 .7-.7L4.71 4z" />
          </svg>
        </button>
      </div>
    )
  }

  const renderHorizontalGroupRun = useCallback((
    item: HorizontalGroupRenderItem,
    options: { pinned?: boolean } = {},
  ): ReactNode => {
    const pinned = options.pinned === true
    const isProjectGroup = item.group.kind === 'project-chat'
    const hasProjectMetadata = typeof item.group.projectId === 'string' && item.group.projectId.length > 0
    const isEditing = editingTabGroupId === item.group.id && !item.group.managed
    const selectedCollapsedGroupTabs = item.group.collapsed
      ? item.tabs.filter((entry) => isTabSlotEntryActive(entry.leaves, activeSlotState))
      : []
    const selectedCollapsedGroupTabIds = new Set(
      selectedCollapsedGroupTabs.map((entry) => entry.tab.tabId),
    )
    const visibleGroupTabs = (item.group.collapsed
      ? selectedCollapsedGroupTabs
      : item.tabs).filter((entry) => entry.tab.tabId !== tornOutTabId)
    const groupIsActive = item.tabs.some((entry) =>
      isTabSlotEntryActive(entry.leaves, activeSlotState),
    )
    const groupPreviewEntries = item.group.collapsed
      ? item.tabs.filter((entry) => !selectedCollapsedGroupTabIds.has(entry.tab.tabId))
      : item.tabs
    const groupOverflowCount = groupPreviewEntries.length > 4 ? groupPreviewEntries.length - 3 : 0
    const groupPreviewTabs = groupPreviewEntries.slice(0, 4).map((entry) => entry.tab)
    const showOverflow = groupOverflowCount > 0
    const previewTabs = showOverflow ? groupPreviewTabs.slice(0, 3) : groupPreviewTabs
    const groupPreviewCount = previewTabs.length + (showOverflow ? 1 : 0)
    const groupVisibleTabFlexCount =
      visibleGroupTabs.length === 0 && item.tabs.length === 0
        ? 0
        : Math.max(1, visibleGroupTabs.length)
    const isDraggingGroup = draggingGroupId === item.group.id
    const isReorderingGroup = reorderingGroupId === item.group.id
    const closeState = pinned ? horizontalPinnedGroupCloseStates[item.group.id] : undefined
    const closeWidth = closeState ? `${roundToHundredth(closeState.width)}px` : undefined
    const isCloseAnimating = closeState !== undefined
    const groupIsAgentClaimed = agentClaimedGroupIds.has(item.group.id)
    const layoutSlot = pinned ? undefined : horizontalLayoutSlotByKey.get(`group:${item.group.id}`)
    const groupLayout = layoutSlot?.kind === 'group' ? layoutSlot.groupLayout : undefined
    const layoutWidthPx =
      layoutSlot?.kind === 'group'
        ? `${roundToHundredth(layoutSlot.layout.width)}px`
        : undefined
    const effectiveWidthPx = closeState
      ? closeState.closing ? '0px' : closeWidth
      : layoutWidthPx

    return (
      <div
        key={item.group.id}
        ref={(element) => setGroupElementRef(item.group.id, element)}
        className="tab-group-run"
        data-active={groupIsActive ? 'true' : 'false'}
        data-agent-claimed={groupIsAgentClaimed ? 'true' : undefined}
        data-collapsed={item.group.collapsed ? 'true' : 'false'}
        data-collapsed-active-visible={selectedCollapsedGroupTabs.length > 0 ? 'true' : 'false'}
        data-close-animating={isCloseAnimating ? 'true' : 'false'}
        data-closing={closeState?.closing ? 'true' : 'false'}
        data-dragging={isDraggingGroup ? 'true' : 'false'}
        data-pinned={pinned ? 'true' : 'false'}
        data-reordering={isReorderingGroup ? 'true' : 'false'}
        style={{
          position: 'relative',
          flexBasis: effectiveWidthPx,
          flexGrow: effectiveWidthPx ? 0 : undefined,
          flexShrink: effectiveWidthPx ? 0 : undefined,
          width: effectiveWidthPx,
          maxWidth: effectiveWidthPx,
          opacity: closeState?.closing || isReorderingGroup ? 0 : 1,
          overflow: closeState ? 'hidden' : undefined,
          transform: closeState?.closing ? 'translateX(-8px) scaleX(0.98)' : undefined,
          '--tabs-horizontal-group-label-width': groupLayout
            ? `${roundToHundredth(groupLayout.labelWidth)}px`
            : undefined,
          '--tabs-horizontal-group-tab-width': groupLayout
            ? `${roundToHundredth(groupLayout.tabWidth)}px`
            : undefined,
          '--tabs-horizontal-group-visible-tabs': String(groupVisibleTabFlexCount),
          minWidth: 0,
          pointerEvents: isCloseAnimating || isReorderingGroup ? 'none' : undefined,
          WebkitAppRegion: 'no-drag',
        } as CSSProperties}
        onContextMenu={(event) => handleShowGroupContextMenu(event, item.group)}
        onPointerDown={(event) => {
          if (pinned) return
          if (event.button !== 0) return
          const target = event.target as HTMLElement
          if (target.closest('input, .tab, .tab-group-run__toggle, .tab-group-run__close')) return
          const groupRect = event.currentTarget.getBoundingClientRect()
          groupDragSessionRef.current = {
            dragStage: 'pressed',
            groupId: item.group.id,
            groupRect,
            latestScreenPoint: getScreenPointFromPointer(event),
            lastTargetIndex: null,
            previewBeginInFlight: false,
            previewSessionId: null,
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
          }
        }}
      >
        <div
          aria-hidden="true"
          className="tab-group-run__surface"
          ref={(element) => setGroupSurfaceElementRef(item.group.id, element)}
        />
        <button
          type="button"
          className="tab-group-run__label"
          onClick={() => toggleTabGroupCollapsed(item.group.id)}
          aria-label={item.group.collapsed ? 'Expand tab group' : 'Collapse tab group'}
        >
          {isEditing ? (
            <TabGroupNameInlineEditor
              ariaLabel="Rename tab group"
              className="tab-group-run__input"
              defaultValue={item.group.name}
              onCancel={() => setEditingTabGroupId(null)}
              onCommit={(value) => handleGroupNameCommit(item.group, value)}
            />
          ) : (
            <span className="tab-group-run__name">
              {item.group.name}
            </span>
          )}
          {item.group.collapsed && isProjectGroup ? (
            <span className="tab-group-run__folder-icon" aria-hidden="true">
              <WorkspaceIcon
                size={14}
                strokeWidth={1.9}
                workspace={{ workspaceKind: item.group.workspaceKind }}
              />
            </span>
          ) : item.group.collapsed && groupPreviewCount > 0 ? (
            <span
              className="tab-group-run__favicon-preview"
              data-count={Math.min(groupPreviewCount, 4)}
              data-overflow={showOverflow ? 'true' : 'false'}
              aria-hidden="true"
            >
              {previewTabs.map((tab) => {
                const groupFavicon = tab.favicons[0] || ''
                const groupFaviconSrc = getRenderableFaviconSrc(groupFavicon)
                const groupIsRadiusFavicon = isRadiusInternalPageFavicon(groupFaviconSrc)
                return (
                  <span
                    key={tab.tabId}
                    className="tab-group-run__favicon-chip"
                    data-has-image={groupFaviconSrc ? 'true' : 'false'}
                    data-radius-internal-favicon={groupIsRadiusFavicon ? 'true' : undefined}
                  >
                    {groupFaviconSrc ? (
                      <img src={groupFaviconSrc} alt="" />
                    ) : (
                      <svg width="9" height="9" viewBox="0 0 10 10" fill="currentColor">
                        <circle cx="5" cy="5" r="4" opacity="0.45" />
                      </svg>
                    )}
                  </span>
                )
              })}
              {showOverflow ? (
                <span
                  key="overflow"
                  className="tab-group-run__favicon-chip tab-group-run__favicon-overflow"
                  data-has-image="false"
                >
                  {groupOverflowCount}
                </span>
              ) : null}
            </span>
          ) : null}
        </button>
        <div className="tab-group-run__tabs">
          {visibleGroupTabs.length === 0
            ? null
            : visibleGroupTabs.map((entry) => renderTabItem(entry, item.group))}
        </div>
        <button
          type="button"
          className="tab-group-run__close"
          data-visible={visibleGroupTabs.length > 0 ? 'true' : 'false'}
          onPointerDown={(event) => {
            event.stopPropagation()
          }}
          onClick={(event) => {
            event.stopPropagation()
            if (hasProjectMetadata) {
              void addTabToGroupRight(item.group.id).then((tabId) => {
                if (tabId !== null) {
                  void setActiveTab(tabId)
                }
              })
            } else {
              closeTabGroup(item.group)
            }
          }}
          aria-label={hasProjectMetadata ? 'New tab in project group' : 'Close tab group'}
        >
          {hasProjectMetadata ? (
            <SquarePen size={15} strokeWidth={2.2} />
          ) : (
            <X size={14} strokeWidth={2.4} />
          )}
        </button>
      </div>
    )
  }, [
    addTabToGroupRight,
    activeSlotState,
    agentClaimedGroupIds,
    closeTabGroup,
    draggingGroupId,
    editingTabGroupId,
    handleGroupNameCommit,
    handleShowGroupContextMenu,
    horizontalLayoutSlotByKey,
    horizontalPinnedGroupCloseStates,
    renderTabItem,
    reorderingGroupId,
    setEditingTabGroupId,
    setActiveTab,
    setGroupElementRef,
    setGroupSurfaceElementRef,
    toggleTabGroupCollapsed,
    tornOutTabId,
  ])

  const horizontalSlotChildren = useMemo(() => benchmarkTime('tabsBar.render.slotChildrenJsx', () => (
    <>
      {horizontalPinnedGroupItems.map((item) => renderHorizontalGroupRun(item, { pinned: true }))}
      {horizontalPinnedGroupItems.length > 0 ? (
        <span
          key="horizontal-pinned-groups-divider"
          className="horizontal-pinned-groups-divider"
          aria-hidden="true"
        />
      ) : null}
      {groupedTabItemsWithPhantom.map((item) => {
        if (item.kind === 'phantom') {
          // Cross-window hover phantom. Two-layer structure:
          //   • Outer (`phantomSlotRef`): sits in the flex
          //     layout reserving exactly one tab-width of
          //     space at `insertionIndex`. The horizontal
          //     motion controller animates sibling reflow when
          //     the cursor crosses a slot midpoint.
          //   • Inner (`phantomGhostRef`): the visible inactive
          //     tab (favicon + title, no flare). Its CSS
          //     `transform` is rewritten via direct DOM
          //     mutation on every cursor-update IPC so it
          //     slides smoothly under the cursor between
          //     midpoint crossings — matches the source
          //     window's continuous in-strip-reorder cursor
          //     follow without any React re-renders.
          const phantomFavicon = hoverInsertionState?.group ? '' : hoverInsertionState?.tab.favicon || ''
          const phantomFaviconSrc = getRenderableFaviconSrc(phantomFavicon)
          const phantomIsRadiusFavicon = isRadiusInternalPageFavicon(phantomFaviconSrc)
          const phantomTitle = hoverInsertionState?.group
            ? `${hoverInsertionState.group.name} (${hoverInsertionState.group.tabs.length})`
            : hoverInsertionState?.tab.title || ''
          return (
            <div
              key="tearout-hover-phantom"
              ref={setPhantomSlotElementRef}
              data-tearout-hover-phantom="true"
              style={{
                position: 'relative',
                '--tabs-horizontal-phantom-width': `${hoverInsertionState?.slotSizePx ?? 0}px`,
                height: '100%',
                pointerEvents: 'none',
              } as CSSProperties}
            >
              <div
                ref={phantomGhostRef}
                className="tab"
                data-active="false"
                data-hovered="false"
                style={{
                  position: 'absolute',
                  inset: 0,
                  width: '100%',
                  height: '100%',
                  // Transform is mutated directly per-frame via
                  // applyPhantomCursorTransform (rAF loop). No
                  // CSS transition because we're already
                  // updating at the display rate; any
                  // interpolation here would just add lag.
                  transform: 'translateX(0)',
                  willChange: 'transform',
                  pointerEvents: 'none',
                }}
              >
                <div className="tab-flare tab-flare-left">
                  <svg viewBox="0 0 22 22" preserveAspectRatio="none">
                    <path d="M22 22 L22 0 C22 20 20 22 0 22 Z" />
                  </svg>
                </div>
                <div className="tab-flare tab-flare-right">
                  <svg viewBox="0 0 22 22" preserveAspectRatio="none">
                    <path d="M0 22 L0 0 C0 20 2 22 22 22 Z" />
                  </svg>
                </div>
                <div
                  style={{
                    width: '100%',
                    height: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '0 6px',
                    minWidth: 0,
                  }}
                >
                  <div
                    className="tab-favicon"
                    data-has-image={phantomFaviconSrc ? 'true' : 'false'}
                    data-chat-app-favicon={isChatAppFavicon(phantomFaviconSrc || '') || undefined}
                    data-radius-internal-favicon={phantomIsRadiusFavicon ? 'true' : undefined}
                  >
                    {phantomFaviconSrc ? (
                      <img
                        src={phantomFaviconSrc}
                        alt=""
                        style={{ width: 18, height: 18, objectFit: 'cover', borderRadius: 3 }}
                      />
                    ) : (
                      <svg width="12" height="12" viewBox="0 0 10 10" fill="currentColor">
                        <circle cx="5" cy="5" r="4" opacity="0.3" />
                      </svg>
                    )}
                  </div>
                  <BrowserChromeTitleText className="tab-title" title={phantomTitle} />
                </div>
              </div>
            </div>
          )
        }
        if (item.kind === 'group') {
          return renderHorizontalGroupRun(item)
        }
        if (item.group) {
          return null
        }
        return renderTabItem(item.entry, null)
      })}
    </>
  ), {
    pinnedGroupCount: horizontalPinnedGroupItems.length,
    slotItemCount: groupedTabItemsWithPhantom.length,
  }), [
    groupedTabItemsWithPhantom,
    horizontalPinnedGroupItems,
    hoverInsertionState,
    renderHorizontalGroupRun,
    renderTabItem,
    setPhantomSlotElementRef,
  ])

  const content = (
    <div
      style={{
        display: 'flex',
        width: '100%',
        overflow: 'visible',
        position: 'relative',
        top: '1px',
        flex: 1,
        minWidth: 0,
        gap: '2px',
        alignItems: 'center',
        WebkitAppRegion: 'drag',
      } as CSSProperties}
      onMouseLeave={() => {
        tabHoverCard.scheduleHide()
      }}
    >
      <TabsBarBenchmarkProfiler id="PinnedArea">
        <ProfileSwitcherButton
          dropTargetActive={pinnedDropTargetActive}
          pillRef={setProfileBadgeElement}
          tabDragging={isHorizontalDragInProgress}
        >
          {horizontalPinnedTabs}
        </ProfileSwitcherButton>
        {renderHorizontalPinnedDragGhost()}
      </TabsBarBenchmarkProfiler>
      <div
        ref={tabStripRef}
        className="window-tabs-list"
        data-tab-dragging={isHorizontalDragInProgress ? 'true' : 'false'}
        style={{
          display: 'flex',
          gap: 'var(--tabs-horizontal-add-button-gap)',
          flex: '0 1 100%',
          minWidth: 0,
          overflow: 'visible',
          paddingLeft: '2px',
          position: 'relative',
        }}
      >
          <TabsBarBenchmarkProfiler id="Slots">
            <div
              className="tabs-bar__slots"
              style={{
                display: 'flex',
                gap: 'var(--tabs-horizontal-gap)',
                minWidth: 0,
                overflow: 'visible',
                margin: 0,
                padding: 0,
                listStyle: 'none',
              }}
            >
              {horizontalSlotChildren}
            </div>
          </TabsBarBenchmarkProfiler>
          {renderHorizontalDragGhost()}
          {renderHorizontalGroupDragGhost()}
          <Tooltip title="New tab" shortcutId="tabs.new">
            <button
              type="button"
              className="tab-add"
              aria-label="New tab"
              onClick={() => {
                void addTab()
              }}
              style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
            >
              +
            </button>
          </Tooltip>
      </div>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          flex: '0 0 auto',
          gap: '2px',
          // Right edge of the chevron lines up with the right edge of
          // the browser content inset. `.window-content` has a 6px
          // right pad; we drop our own right pad to 0 so the chevron's
          // outer edge sits flush with that inset boundary instead of
          // floating 6px inside it.
          paddingRight: '0px',
        }}
      >
        <TabsBarBenchmarkProfiler id="RightControls">
          <BrowserUpdateButton variant="pill" />
          <DownloadsTrigger />
          <TabSearchButton
            tabs={tabs}
            activeTabId={activeTabId}
            onAddTab={addTab}
            onRestoreRecentlyClosedEntry={restoreRecentlyClosedEntry}
            onSelectTab={setActiveTab}
            onPopoverPreviewTab={setPopoverPreviewTabId}
          />
        </TabsBarBenchmarkProfiler>
      </div>
    </div>
  )
  recordBenchmarkDuration('tabsBar.render.beforeReturn', renderStartedAtMs, {
    tabCount: tabs.length,
    slotItemCount: groupedTabItemsWithPhantom.length,
    pinnedItemCount: horizontalPinnedItems.length,
  })
  return content
})
