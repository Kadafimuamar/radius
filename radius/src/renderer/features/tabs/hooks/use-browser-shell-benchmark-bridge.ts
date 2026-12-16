import * as React from 'react'
import { isMainOwnedWindow } from '@renderer/browser-runtime/window-session'

import { rendererExtensionActionToolbarService } from '@renderer/features/browser-extensions/services/renderer-extension-action-toolbar-service'
import { rendererChatConversationService } from '@renderer/features/chat/host/renderer-chat-conversation-service'
import { rendererChatHostStore } from '@renderer/features/chat/host/renderer-chat-host-store'
import { rendererPwaToolbarService } from '@renderer/features/pwa/renderer-pwa-toolbar-service'
import { isProjectFolderTabGroup } from '@renderer/features/tabs/groups/tab-groups'
import type { BrowserTabRuntime } from '@renderer/features/tabs/hooks/use-browser-tab-runtime'
import { applyBenchmarkPermissionPolicy } from '@renderer/features/tabs/lib/benchmark-permission-policy'
import { benchmarkSleep } from '@renderer/features/tabs/lib/benchmark-sleep'
import {
  beginBenchmarkInteractionTrace,
  clearBenchmarkDiagnostics,
  endBenchmarkInteractionTrace,
  getBenchmarkDiagnostics,
  recordBenchmarkDuration,
  recordBenchmarkEvent,
} from '@renderer/features/tabs/lib/benchmark-diagnostics'
import { flattenLeaves, type TabSlotsState } from '@renderer/features/tabs/lib/tab-slots'
import { projectToWorkspaceTabDescriptor } from '@renderer/features/tabs/lib/workspace-tab-descriptor'
import { workspaceModelParityMismatches } from '@renderer/features/tabs/workspace/workspace-model-parity'
import type { BrowserTab } from '@renderer/features/tabs/runtime/browser-tab-model'
import { rendererProjectTabBindingService } from '@renderer/features/tabs/runtime/project-tab-binding-service'
import { rendererProjectCommandService } from '@renderer/features/tabs/runtime/renderer-project-command-service'
import { setTerminalTabCommandRunning } from '@renderer/features/terminal/terminal-tab-command-store'

const BENCHMARK_TAB_LOAD_POLL_MS = 250
const BENCHMARK_DEFAULT_TAB_LOAD_TIMEOUT_MS = 45_000

type ContentViewRuntime = BrowserTabRuntime

type AttachProjectToBrowserTabAndGroup =
  typeof rendererProjectCommandService.attachProjectToBrowserTabAndGroup

interface UseBrowserShellBenchmarkBridgeOptions {
  enabled?: boolean
  currentProfileId?: string
  attachProjectToBrowserTabAndGroup?: AttachProjectToBrowserTabAndGroup
  detachProjectFromBrowserTabAndGroup?: (browserTabId: number) => void
  addTabToGroupRightFromUi?: (groupId: string) => Promise<number | null>
}

function benchmarkRuntimeSnapshot(runtime: ContentViewRuntime) {
  return runtime.nativeBrowserShellTabsSource.getSnapshot()
}

function benchmarkRuntimeTabs(runtime: ContentViewRuntime): BrowserTab[] {
  return [...benchmarkRuntimeSnapshot(runtime).tabs]
}

function benchmarkTabSnapshots(runtime: ContentViewRuntime): BrowserShellBenchmarkTabSnapshot[] {
  const activeTabId = benchmarkRuntimeSnapshot(runtime).activeTabId
  return benchmarkRuntimeTabs(runtime).map((tab) => ({
    tabId: tab.tabId,
    url: tab.url,
    title: tab.title,
    active: tab.tabId === activeTabId,
    loading: tab.loading,
  }))
}

function benchmarkSurfaceDiagnostics(
  wc: ReturnType<ContentViewRuntime['getWebContentsById']>,
): BrowserShellBenchmarkSurfaceDiagnostics | null {
  const diagnosticsGetter = (
    wc as
      | { getBrowserSurfaceDiagnostics?: () => BrowserShellBenchmarkSurfaceDiagnostics | null }
      | null
      | undefined
  )?.getBrowserSurfaceDiagnostics
  if (typeof diagnosticsGetter !== 'function') return null
  try {
    return diagnosticsGetter.call(wc) ?? null
  } catch {
    return null
  }
}

function benchmarkLifecycleSnapshots(runtime: ContentViewRuntime): BrowserShellBenchmarkLifecycleSnapshot[] {
  const activeTabId = benchmarkRuntimeSnapshot(runtime).activeTabId
  return benchmarkRuntimeTabs(runtime).map((tab) => {
    const wc = runtime.getWebContentsById(tab.tabId)
    const surfaceDiagnostics = benchmarkSurfaceDiagnostics(wc)
    return {
      tabId: tab.tabId,
      url: wc?.url || tab.url,
      title: wc?.title || tab.title,
      active: tab.tabId === activeTabId,
      loading: Boolean(wc?.loading ?? tab.loading),
      frozen: Boolean(wc?.frozen),
      discarded: Boolean(wc?.discarded),
      autoDiscardable: wc?.autoDiscardable !== false,
      boundToViewport: Boolean(wc?.boundToViewport),
      viewportVisible: Boolean(wc?.viewportVisible),
      pageVisible: Boolean(wc?.pageVisible),
      guestFocused: Boolean(surfaceDiagnostics?.guestFocused),
      lifecycleVisibility: String(wc?.lifecycleVisibility ?? 'hidden'),
      audible: Boolean(wc?.audible),
      muted: Boolean(wc?.muted),
      surfaceDiagnostics,
    }
  })
}

function benchmarkSplitLayout(runtime: ContentViewRuntime): TabSlotsState {
  try {
    const nativeLayout = window.webContents?.getCurrentWindowSnapshot?.().layout
    if (nativeLayout && Array.isArray(nativeLayout.slots)) {
      return nativeLayout as TabSlotsState
    }
  } catch {
    // Fall back to the renderer projection when the native snapshot is unavailable.
  }
  return benchmarkRuntimeSnapshot(runtime).splitLayout
}

function benchmarkActiveSplitLeaves(
  runtime: ContentViewRuntime,
  preferredTabIds: readonly number[] = [],
): BrowserShellBenchmarkSplitLeafSnapshot[] {
  const splitLayout = benchmarkSplitLayout(runtime)
  const preferredIds = preferredTabIds
    .map((tabId) => Number(tabId))
    .filter((tabId) => Number.isFinite(tabId) && tabId > 0)
  const preferredSlot = preferredIds.length > 0
    ? splitLayout.slots.find((slot) => {
        const leafIds = new Set(flattenLeaves(slot.root).map((leaf) => leaf.tabId))
        return preferredIds.every((tabId) => leafIds.has(tabId))
      }) ?? null
    : null
  const activeTabId = benchmarkRuntimeSnapshot(runtime).activeTabId
  const activeTabSlot = activeTabId !== null
    ? splitLayout.slots.find((slot) => flattenLeaves(slot.root).some((leaf) => leaf.tabId === activeTabId)) ?? null
    : null
  const activeSlot =
    preferredSlot ??
    splitLayout.slots.find((slot) => slot.id === splitLayout.activeSlotId) ??
    activeTabSlot ??
    splitLayout.slots[0] ??
    null
  return activeSlot
    ? flattenLeaves(activeSlot.root).map((leaf) => ({
        cellId: leaf.id,
        tabId: leaf.tabId,
      }))
    : []
}

async function benchmarkCollectPageDiagnostics(
  runtime: ContentViewRuntime,
  request: BrowserShellBenchmarkPageDiagnosticsRequest,
): Promise<BrowserShellBenchmarkPageDiagnosticsResult[]> {
  const script = typeof request.script === 'string' ? request.script : ''
  if (!script.trim()) return []

  const limit = Number.isFinite(request.limit)
    ? Math.max(1, Math.min(20, Number(request.limit)))
    : 8
  const pageTimeoutMs = Number.isFinite(request.pageTimeoutMs)
    ? Math.max(250, Math.min(5000, Number(request.pageTimeoutMs)))
    : 1500
  const pageVisibleOnly = request.pageVisibleOnly !== false
  const snapshots = benchmarkLifecycleSnapshots(runtime)
  const results: BrowserShellBenchmarkPageDiagnosticsResult[] = []

  for (const snapshot of snapshots) {
    if (results.length >= limit) break
    if (pageVisibleOnly && !snapshot.pageVisible) continue
    const wc = runtime.getWebContentsById(snapshot.tabId) as
      | (ReturnType<ContentViewRuntime['getWebContentsById']> & {
          executeJavaScript?: (code: string) => Promise<unknown>
        })
      | null
      | undefined
    const result: BrowserShellBenchmarkPageDiagnosticsResult = {
      tabId: snapshot.tabId,
      url: snapshot.url,
      title: snapshot.title,
      active: snapshot.active,
      pageVisible: snapshot.pageVisible,
      guestFocused: snapshot.guestFocused,
      lifecycleVisibility: snapshot.lifecycleVisibility,
      diagnostics: null,
    }

    if (!wc || typeof wc.executeJavaScript !== 'function') {
      result.error = 'executeJavaScript unavailable'
      results.push(result)
      continue
    }

    try {
      result.diagnostics = await Promise.race([
        wc.executeJavaScript(script),
        new Promise<never>((_, reject) => {
          window.setTimeout(() => {
            reject(new Error(`page diagnostics timed out after ${pageTimeoutMs}ms`))
          }, pageTimeoutMs)
        }),
      ])
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error)
    }
    results.push(result)
  }

  return results
}

async function waitForBenchmarkTabLoad(
  runtime: ContentViewRuntime,
  tabId: number,
  timeoutMs: number,
  expectedUrl?: string,
): Promise<BrowserShellBenchmarkTabLoadResult> {
  const startedAt = window.performance.now()
  while (window.performance.now() - startedAt < timeoutMs) {
    const wc = runtime.getWebContentsById(tabId)
    if (!wc) {
      return {
        tabId,
        status: 'missing',
        url: '',
        title: '',
        loading: false,
        elapsedMs: Math.round(window.performance.now() - startedAt),
      }
    }
    const reachedExpectedUrl = !expectedUrl || wc.url === expectedUrl
    if (reachedExpectedUrl && !wc.loading) {
      return {
        tabId,
        status: 'settled',
        url: wc.url || '',
        title: wc.title || '',
        loading: false,
        elapsedMs: Math.round(window.performance.now() - startedAt),
      }
    }
    await benchmarkSleep(BENCHMARK_TAB_LOAD_POLL_MS)
  }

  const wc = runtime.getWebContentsById(tabId)
  return {
    tabId,
    status: 'timeout',
    url: wc?.url || '',
    title: wc?.title || '',
    loading: Boolean(wc?.loading),
    elapsedMs: Math.round(window.performance.now() - startedAt),
  }
}

export function useBrowserShellBenchmarkBridge(
  runtime: ContentViewRuntime,
  {
    enabled = window.browserShell.isTestBridgeEnabled,
    currentProfileId,
    attachProjectToBrowserTabAndGroup = rendererProjectCommandService.attachProjectToBrowserTabAndGroup,
    detachProjectFromBrowserTabAndGroup,
    addTabToGroupRightFromUi,
  }: UseBrowserShellBenchmarkBridgeOptions = {},
): void {
  const defaultDetachProjectFromBrowserTabAndGroup = React.useCallback((browserTabId: number) => {
    if (isMainOwnedWindow()) return rendererChatConversationService.detachProjectFromBrowserTab(browserTabId)
    const projectGroup = benchmarkRuntimeSnapshot(runtime).tabGroups.find((group) => (
      isProjectFolderTabGroup(group) && group.tabIds.includes(browserTabId)
    )) ?? null
    rendererChatConversationService.detachProjectFromBrowserTab(browserTabId)
    if (projectGroup) runtime.ungroupTab(browserTabId)
    return true
  }, [runtime])
  const defaultAddTabToGroupRightFromUi = React.useCallback(async (groupId: string) => {
    const group = benchmarkRuntimeSnapshot(runtime).tabGroups.find((candidate) => (
      candidate.id === groupId
    ))
    if (group?.projectId) {
      const project = rendererChatHostStore.getSnapshot().projectsById[group.projectId]
      if (project) {
        const workspace = projectToWorkspaceTabDescriptor(project)
        return runtime.addTabToGroupRight(groupId, undefined, {
          tabExtras: {
            projectPath: workspace.rootPath,
            projectLabel: workspace.label,
            persistenceRootPath: workspace.rootPath,
            workspaceKind: workspace.kind,
            workspaceId: workspace.workspaceId,
            sourceProjectPath: workspace.sourceProjectPath,
          },
          onTabCreated: (tabId) => {
            rendererProjectTabBindingService.attach(tabId, workspace)
          },
        })
      }
    }
    return runtime.addTabToGroupRight(groupId)
  }, [runtime])
  const defaultSeedChatConversation = React.useCallback((request: {
    browserTabId: number
    conversationId: string
    label?: string
  }) => {
    rendererChatConversationService.createConversationWithId({
      ...request,
      profileId: currentProfileId,
    })
    return true
  }, [currentProfileId])
  const runtimeRef = React.useRef(runtime)
  const attachProjectToBrowserTabAndGroupRef = React.useRef(attachProjectToBrowserTabAndGroup)
  const detachProjectFromBrowserTabAndGroupRef = React.useRef(
    detachProjectFromBrowserTabAndGroup ?? defaultDetachProjectFromBrowserTabAndGroup,
  )
  const addTabToGroupRightFromUiRef = React.useRef(
    addTabToGroupRightFromUi ?? defaultAddTabToGroupRightFromUi,
  )
  const seedChatConversationRef = React.useRef(defaultSeedChatConversation)
  runtimeRef.current = runtime
  attachProjectToBrowserTabAndGroupRef.current = attachProjectToBrowserTabAndGroup
  detachProjectFromBrowserTabAndGroupRef.current =
    detachProjectFromBrowserTabAndGroup ?? defaultDetachProjectFromBrowserTabAndGroup
  addTabToGroupRightFromUiRef.current =
    addTabToGroupRightFromUi ?? defaultAddTabToGroupRightFromUi
  seedChatConversationRef.current = defaultSeedChatConversation

  React.useEffect(() => {
    if (!enabled) return undefined

    const bridge: BrowserShellBenchmarkBridge = {
      snapshot: () => benchmarkTabSnapshots(runtimeRef.current),

      extensionActionToolbarSnapshot: (tabId) => (
        rendererExtensionActionToolbarService.getSnapshotForTab(tabId)
      ),

      pwaToolbarSnapshot: (tabId) => (
        rendererPwaToolbarService.getSnapshotForTab(tabId)
      ),

      seedChatConversation: (request) => seedChatConversationRef.current(request),

      setChatFaviconStatus: (conversationId, status) => {
        rendererChatConversationService.setConversationFaviconStatus(conversationId, status)
      },

      setTerminalCommandRunning: (browserTabId, running) => {
        setTerminalTabCommandRunning(browserTabId, running)
      },

      openTabSet: async (request) => {
        const runtime = runtimeRef.current
        const sourceSnapshot = benchmarkRuntimeSnapshot(runtime)
        const activeUrl = request.activeUrl?.trim()
        const timeoutMs = Number.isFinite(request.timeoutMs)
          ? Math.max(1, Number(request.timeoutMs))
          : BENCHMARK_DEFAULT_TAB_LOAD_TIMEOUT_MS
        const backgroundUrls = Array.isArray(request.backgroundUrls)
          ? request.backgroundUrls.map((url) => url.trim()).filter(Boolean)
          : []
        const forceNewActive = request.forceNewActive === true
        const permissionPolicy = request.permissionPolicy ?? 'default'

        const permissionAnchorTab = sourceSnapshot.tabs.find((tab) => tab.active)
          ?? sourceSnapshot.tabs[0]
        const permissionAnchorWebContents = permissionAnchorTab
          ? runtime.getWebContentsById(permissionAnchorTab.tabId)
          : null
        const permissionPolicyResult = await applyBenchmarkPermissionPolicy(
          permissionAnchorWebContents,
          permissionPolicy,
        )

        let activeTabId = sourceSnapshot.activeTabId
          ?? sourceSnapshot.tabs.find((tab) => tab.active)?.tabId
          ?? null
        if (activeUrl) {
          if (forceNewActive || activeTabId === null) {
            activeTabId = await runtime.createTab(activeUrl, true)
          } else {
            await runtime.loadAddress(activeUrl, { tabId: activeTabId })
          }
        }

        const backgroundTabIds: number[] = []
        for (const url of backgroundUrls) {
          const tabId = await runtime.createTab(url, false)
          if (tabId !== null) backgroundTabIds.push(tabId)
          await benchmarkSleep(50)
        }

        const loadTargets = [
          ...(activeTabId === null ? [] : [{ tabId: activeTabId, expectedUrl: activeUrl }]),
          ...backgroundTabIds.map((tabId, index) => ({
            tabId,
            expectedUrl: backgroundUrls[index],
          })),
        ]
        const loadResults = await Promise.all(
          loadTargets.map(({ tabId, expectedUrl }) => (
            waitForBenchmarkTabLoad(runtime, tabId, timeoutMs, expectedUrl)
          )),
        )
        if (activeTabId !== null) {
          await runtime.switchTab(activeTabId)
        }

        return {
          activeTabId,
          backgroundTabIds,
          loadResults,
          permissionPolicy: permissionPolicyResult,
          snapshot: benchmarkTabSnapshots(runtime),
        }
      },

      openBlankTabs: async (count) => {
        const requestedCount = Math.max(0, Math.floor(Number(count) || 0))
        const initialTabCount = benchmarkTabSnapshots(runtimeRef.current).length
        await Promise.all(Array.from({ length: requestedCount }, () => (
          window.browserShell.runBrowserShortcut('tabs.new', { source: 'keyboard' })
        )))
        const expectedTabCount = initialTabCount + requestedCount
        const cardinalityDeadlineMs = window.performance.now() + 15_000
        while (
          benchmarkTabSnapshots(runtimeRef.current).length < expectedTabCount &&
          window.performance.now() < cardinalityDeadlineMs
        ) {
          await benchmarkSleep(16)
        }
        return benchmarkTabSnapshots(runtimeRef.current)
      },

      runShortcut: async (id, count = 1) => {
        const requestedCount = Math.max(0, Math.floor(Number(count) || 0))
        const initialTabCount = benchmarkTabSnapshots(runtimeRef.current).length
        const startedAtMs = window.performance.now()
        recordBenchmarkEvent('shortcut.batch.begin', {
          count: requestedCount,
          id,
        })
        const pending: Array<Promise<boolean>> = []
        for (let index = 0; index < requestedCount; index += 1) {
          pending.push(window.browserShell.runBrowserShortcut(id, { source: 'keyboard' }))
        }
        await Promise.all(pending)
        recordBenchmarkDuration('shortcut.batch.ipcResolved', startedAtMs, {
          count: requestedCount,
          id,
        })
        if (id === 'tabs.new' && requestedCount > 0) {
          const expectedTabCount = initialTabCount + requestedCount
          const cardinalityDeadlineMs = window.performance.now() + 15_000
          while (
            benchmarkTabSnapshots(runtimeRef.current).length < expectedTabCount &&
            window.performance.now() < cardinalityDeadlineMs
          ) {
            await benchmarkSleep(16)
          }
          recordBenchmarkDuration('shortcut.batch.cardinalitySettled', startedAtMs, {
            actualTabCount: benchmarkTabSnapshots(runtimeRef.current).length,
            expectedTabCount,
            id,
          })
        }
        await benchmarkSleep(40)
        recordBenchmarkDuration('shortcut.batch.afterSettle', startedAtMs, {
          count: requestedCount,
          id,
        })
        return benchmarkTabSnapshots(runtimeRef.current)
      },

      focusTab: async (tabId, options) => {
        await runtimeRef.current.switchTab(tabId, {
          forceFocus: options?.forceFocus,
          focusedCellId: options?.focusedCellId,
        })
        await benchmarkSleep(Math.max(0, Number(options?.settleMs ?? 40)))
        return benchmarkTabSnapshots(runtimeRef.current)
      },

      nativeWindowDiagnosticsForTest: async () => {
        const runtime = runtimeRef.current
        const activeTabId = benchmarkRuntimeSnapshot(runtime).activeTabId
        const activeTab = benchmarkRuntimeTabs(runtime).find(
          (tab) => tab.tabId === activeTabId,
        ) ?? benchmarkRuntimeTabs(runtime)[0] ?? null
        const geometry = activeTab
          ? (await window.browserShell.getNativeBrowserShellViewportDiagnosticsForTest(
              activeTab.webContentsId,
            ))?.geometry ?? null
          : null
        const nativeSnapshot = window.webContents.getCurrentWindowSnapshot()
        return {
          windowId: activeTab?.browserWindowId ?? null,
          screenX: window.screenX,
          screenY: window.screenY,
          outerWidth: window.outerWidth,
          outerHeight: window.outerHeight,
          nativeRevision: nativeSnapshot.revision,
          nativeLayoutRevision: nativeSnapshot.layoutRevision,
          geometry,
        }
      },

      openBrowserWindowForTest: () => window.browserShell.openBrowserWindowForTest(),

      beginTabTearOutForTest: async (tabId) => {
        const runtime = runtimeRef.current
        const tabs = benchmarkRuntimeTabs(runtime)
        const tab = tabs.find(
          (candidate) => candidate.tabId === tabId,
        )
        if (!tab) return null
        const geometryTab = tabs.find(
          (candidate) => candidate.tabId === benchmarkRuntimeSnapshot(runtime).activeTabId,
        ) ?? tabs[0] ?? null
        if (!geometryTab) return null
        const diagnostics = await window.browserShell
          .getNativeBrowserShellViewportDiagnosticsForTest(geometryTab.webContentsId)
        const geometry = diagnostics?.geometry
        const slot = geometry?.tearOutTargetLayout?.slots.find(
          (candidate) => candidate.tabIds.includes(tabId),
        )
        if (!slot) return null
        const tabRect = {
          x: window.screenX + slot.rect.x,
          y: window.screenY + slot.rect.y,
          width: slot.rect.width,
          height: slot.rect.height,
        }
        const sourcePoint = {
          x: tabRect.x + tabRect.width / 2,
          y: tabRect.y + tabRect.height / 2,
        }
        const response = await runtime.beginTabTearOutPreview(
          tabId,
          sourcePoint,
          tabRect,
          { initialPhase: 'lifting', orientation: 'vertical' },
        )
        if (!response) return null
        await runtime.beginTabTearOutLift(response.previewSessionId)
        return {
          previewSessionId: response.previewSessionId,
          sourcePoint,
          tabRect,
        }
      },

      updateTabTearOutForTest: async (previewSessionId, pointer) => {
        await runtimeRef.current.updateTabTearOutPreview(
          previewSessionId,
          pointer,
          { phase: 'lifting' },
        )
      },

      commitTabTearOutForTest: async (previewSessionId, tabId) => {
        await runtimeRef.current.commitTabTearOut(previewSessionId, tabId)
      },

      cancelTabTearOutForTest: async (previewSessionId) => {
        await runtimeRef.current.cancelTabTearOutPreview(previewSessionId)
      },

      tabGroups: () => benchmarkRuntimeSnapshot(runtimeRef.current).tabGroups.map((group) => ({
        ...group,
        tabIds: [...group.tabIds],
      })),

      workspaceModelParity: () => {
        const runtime = runtimeRef.current
        const snapshot = runtime.workspaceModel.getSnapshot()
        const latest = runtime.workspaceModel.getLatest()
        const sourceSnapshot = benchmarkRuntimeSnapshot(runtime)
        const renderedIds = sourceSnapshot.tabs.map((tab) => tab.tabId)
        const mismatches = workspaceModelParityMismatches(snapshot, {
          orderedTabIds: renderedIds,
          activeTabId: sourceSnapshot.activeTabId,
          groups: sourceSnapshot.tabGroups,
          splits: sourceSnapshot.splitLayout,
        })
        return {
          mismatches,
          workspaceRevision: snapshot.workspaceRevision,
          pendingWorkspaceRevision: latest.workspaceRevision,
          pendingNativeRevision: latest.nativeRevision,
          publicationDeferred: runtime.workspaceModel.isCoherentPublishDeferred(),
          publicationScheduled: runtime.workspaceModel.isCoherentPublishScheduled(),
          nativeRevision: snapshot.nativeRevision,
          nativeLayoutRevision: snapshot.nativeLayoutRevision,
          modelIds: [...snapshot.orderedTabIds],
          modelDisplayIds: [...snapshot.displayTabIds],
          renderedIds,
          modelActive: snapshot.activeTabId,
          renderedActive: sourceSnapshot.activeTabId,
          modelGroupCount: snapshot.groups.length,
          renderedGroupCount: sourceSnapshot.tabGroups.length,
          modelGroups: snapshot.groups.map((group) => ({
            id: group.id,
            pinned: group.pinned === true,
            tabIds: [...group.tabIds],
          })),
          pendingGroups: latest.groups.map((group) => ({
            id: group.id,
            pinned: group.pinned === true,
            tabIds: [...group.tabIds],
          })),
          renderedGroups: sourceSnapshot.tabGroups.map((group) => ({
            id: group.id,
            pinned: group.pinned === true,
            tabIds: [...group.tabIds],
          })),
          modelSplitTabIds: snapshot.splits.slots.flatMap((slot) => flattenLeaves(slot.root).map((leaf) => leaf.tabId)),
          pendingSplitTabIds: latest.splits.slots.flatMap((slot) => flattenLeaves(slot.root).map((leaf) => leaf.tabId)),
          renderedSplitTabIds: sourceSnapshot.splitLayout.slots.flatMap((slot) => flattenLeaves(slot.root).map((leaf) => leaf.tabId)),
        }
      },

      duplicateTab: tabId => runtimeRef.current.duplicateTab(tabId),
      addTab: url => runtimeRef.current.addTab(url),
      addTabToRight: tabId => runtimeRef.current.addTabToRight(tabId),

      createGroupWithTab: (tabId, options) => (
        runtimeRef.current.createGroupWithTab(tabId, options)
      ),
      openWorkspaceTab: async request => {
        const now = Date.now()
        const result = await rendererProjectCommandService.openWorkspaceTab({
          id: request.workspaceId ?? request.projectPath,
          kind: request.workspaceKind ?? 'project', rootPath: request.projectPath,
          label: request.projectLabel, sourceProjectPath: request.sourceProjectPath,
          createdAt: now, updatedAt: now, lastUsedAt: now,
        }, {
          ...(request.groupIds ? { projectGroupPlacement: { groupIds: request.groupIds } } : {}),
          ...(request.activate === undefined ? {} : { activate: request.activate }),
        })
        return result ? { ...result, snapshot: benchmarkTabSnapshots(runtimeRef.current) } : null
      },

      addTabToGroup: (tabId, groupId, tabIndex, options) =>
        runtimeRef.current.addTabToGroup(tabId, groupId, tabIndex, options),

      addTabToGroupRight: async (groupId) => {
        const tabId = await runtimeRef.current.addTabToGroupRight(groupId)
        await benchmarkSleep(80)
        return tabId
      },

      addTabToGroupRightFromUi: async (groupId) => {
        const tabId = await addTabToGroupRightFromUiRef.current(groupId)
        await benchmarkSleep(80)
        return tabId
      },

      moveTabToSidebarSlot: async (tabIds, targetOrderIndex, targetGroup, options) => {
        const result = await runtimeRef.current.moveTabToSidebarSlot(
          tabIds,
          targetOrderIndex,
          targetGroup,
          options,
        )
        await benchmarkSleep(80)
        return result
      },

      ungroupTab: async (tabId) => {
        runtimeRef.current.ungroupTab(tabId)
        await benchmarkSleep(80)
      },

      setTabPinned: async (tabId, pinned, options) => { await runtimeRef.current.setTabPinned(tabId, pinned, options) },
      setTabMuted: async (tabId, muted) => runtimeRef.current.setTabMuted(tabId, muted),
      loadAddress: (url, options) => runtimeRef.current.nativeBrowserShellTabsSource.getSnapshot().loadAddress(url, options),

      reorderTabGroup: async (groupId, newIndex) => {
        runtimeRef.current.reorderTabGroup(groupId, newIndex)
        await benchmarkSleep(80)
      },

      attachProjectToNewtab: async (request) => {
        await runtimeRef.current.switchTab(request.browserTabId)
        await attachProjectToBrowserTabAndGroupRef.current(
          request.browserTabId,
          request.projectPath,
          request.projectLabel,
          {
            workspaceKind: request.workspaceKind,
            workspaceId: request.workspaceId,
            sourceProjectPath: request.sourceProjectPath,
          },
        )
        await benchmarkSleep(40)
        return benchmarkTabSnapshots(runtimeRef.current)
      },

      detachProjectFromNewtab: async (browserTabId) => {
        await detachProjectFromBrowserTabAndGroupRef.current(browserTabId)
        await benchmarkSleep(40)
        return benchmarkTabSnapshots(runtimeRef.current)
      },

      splitActiveWithTabs: async (tabIds) => {
        const anchorTabId = benchmarkRuntimeSnapshot(runtimeRef.current).activeTabId
        for (const tabId of tabIds) {
          await runtimeRef.current.splitTabWithTab(tabId, 'right')
          await benchmarkSleep(80)
        }
        return {
          leaves: benchmarkActiveSplitLeaves(
            runtimeRef.current,
            [
              ...(anchorTabId === null ? [] : [anchorTabId]),
              ...tabIds,
            ],
          ),
          snapshot: benchmarkTabSnapshots(runtimeRef.current),
        }
      },

      splitActiveWithNewTabs: async (count) => {
        const anchorTabId = benchmarkRuntimeSnapshot(runtimeRef.current).activeTabId
        const createdTabIds: number[] = []
        const requestedCount = Math.max(0, Math.floor(Number(count) || 0))
        for (let index = 0; index < requestedCount; index += 1) {
          const tabId = await runtimeRef.current.splitTabWithNewTab('right')
          if (tabId !== null) createdTabIds.push(tabId)
          await benchmarkSleep(80)
        }
        return {
          leaves: benchmarkActiveSplitLeaves(
            runtimeRef.current,
            [
              ...(anchorTabId === null ? [] : [anchorTabId]),
              ...createdTabIds,
            ],
          ),
          snapshot: benchmarkTabSnapshots(runtimeRef.current),
        }
      },

      focusSplitCell: async (cellId) => {
        await runtimeRef.current.focusSplitCell(cellId)
        await benchmarkSleep(40)
        return {
          leaves: benchmarkActiveSplitLeaves(runtimeRef.current),
          snapshot: benchmarkTabSnapshots(runtimeRef.current),
        }
      },

      closeTabs: async (tabIds) => {
        for (const tabId of tabIds) {
          await runtimeRef.current.closeTab(tabId)
        }
        return benchmarkTabSnapshots(runtimeRef.current)
      },

      closeTabBatch: (tabIds, expectedRevision) => runtimeRef.current.closeTabs(tabIds, {
        causeLabel: 'benchmark.close-batch', ...(expectedRevision === undefined ? {} : { expectedRevision }),
      }),
      closeOtherTabs: (tabId) => runtimeRef.current.closeOtherTabs(tabId),
      closeTabsToRight: (tabId) => runtimeRef.current.closeTabsToRight(tabId),
      closeSplitCell: (cellId) => runtimeRef.current.closeSplitCell(cellId),

      closeActiveTabs: async (count) => {
        const requestedCount = Math.max(0, Math.floor(Number(count) || 0))
        for (let index = 0; index < requestedCount; index += 1) {
          await runtimeRef.current.closeActiveTab()
        }
        return benchmarkTabSnapshots(runtimeRef.current)
      },

      probeNewTabFocus: async (typingText = 'radius-focus-probe') => {
        const beforeTabCount = benchmarkTabSnapshots(runtimeRef.current).length
        const startedAtMs = window.performance.now()
        const shortcut = window.browserShell.runBrowserShortcut('tabs.new', { source: 'keyboard' })
        const immediateTyping = new Promise<{ attempted: boolean; value: string }>((resolve) => {
          window.requestAnimationFrame(() => {
            const input = document.querySelector<HTMLInputElement>('input[aria-label="Address bar"]')
            if (!input || document.activeElement !== input) {
              resolve({ attempted: false, value: input?.value ?? '' })
              return
            }
            const nextValue = `${input.value}${typingText}`
            const valueSetter = Object.getOwnPropertyDescriptor(
              HTMLInputElement.prototype,
              'value',
            )?.set
            valueSetter?.call(input, nextValue)
            input.dispatchEvent(new InputEvent('input', {
              bubbles: true,
              data: typingText,
              inputType: 'insertText',
            }))
            resolve({ attempted: true, value: nextValue })
          })
        })
        const [, immediate] = await Promise.all([shortcut, immediateTyping])
        const focusDeadlineMs = window.performance.now() + 2_000
        let input = document.querySelector<HTMLInputElement>('input[aria-label="Address bar"]')
        while (
          (!input || document.activeElement !== input) &&
          window.performance.now() < focusDeadlineMs
        ) {
          await benchmarkSleep(16)
          input = document.querySelector<HTMLInputElement>('input[aria-label="Address bar"]')
        }
        const snapshot = benchmarkTabSnapshots(runtimeRef.current)
        const typedValue = input?.value ?? immediate.value
        return {
          beforeTabCount,
          afterTabCount: snapshot.length,
          activeTabId: snapshot.find((tab) => tab.active)?.tabId ?? null,
          focusedAddressBar: Boolean(input && document.activeElement === input),
          immediateTypingAttempted: immediate.attempted,
          immediateTypingPreserved: immediate.attempted && typedValue.includes(typingText),
          typedValue,
          elapsedMs: window.performance.now() - startedAtMs,
        }
      },

      stressCloseActiveTabs: async (count) => {
        const requestedCount = Math.max(0, Math.floor(Number(count) || 0))
        const steps: BrowserShellBenchmarkCloseStressStep[] = []
        for (let index = 0; index < requestedCount; index += 1) {
          const before = benchmarkTabSnapshots(runtimeRef.current)
          const closedTabId = before.find((tab) => tab.active)?.tabId ?? null
          const expectedTabCount = before.length <= 1 ? 1 : before.length - 1
          const startedAtMs = window.performance.now()
          await window.browserShell.runBrowserShortcut('tabs.close', { source: 'keyboard' })
          const settleDeadlineMs = window.performance.now() + 5_000
          let after = benchmarkTabSnapshots(runtimeRef.current)
          let acknowledgedSuccessorTabId: number | null = null
          while (window.performance.now() < settleDeadlineMs) {
            const events = getBenchmarkDiagnostics().events.filter(
              (event) => event.atMs >= startedAtMs,
            )
            const successorEvent = [...events].reverse().find(
              (event) => event.name === 'closeActiveTab.nativeSuccessor',
            )
            const acknowledgedSuccessor = Number(successorEvent?.detail?.acknowledgedSuccessorTabId)
            acknowledgedSuccessorTabId = Number.isInteger(acknowledgedSuccessor) && acknowledgedSuccessor > 0
              ? acknowledgedSuccessor
              : null
            const activeTabId = after.find((tab) => tab.active)?.tabId ?? null
            const cardinalitySettled = after.length === expectedTabCount
            const closedTabSettled = closedTabId === null || !after.some((tab) => tab.tabId === closedTabId)
            const successorSettled = before.length <= 1
              ? activeTabId !== null && activeTabId !== closedTabId
              : acknowledgedSuccessorTabId !== null && activeTabId === acknowledgedSuccessorTabId
            if (cardinalitySettled && closedTabSettled && successorSettled) break
            await benchmarkSleep(16)
            after = benchmarkTabSnapshots(runtimeRef.current)
          }
          const events = getBenchmarkDiagnostics().events.filter(
            (event) => event.atMs >= startedAtMs,
          )
          if (acknowledgedSuccessorTabId === null) {
            const successorEvent = [...events].reverse().find(
              (event) => event.name === 'closeActiveTab.nativeSuccessor',
            )
            const acknowledgedSuccessor = Number(successorEvent?.detail?.acknowledgedSuccessorTabId)
            acknowledgedSuccessorTabId = Number.isInteger(acknowledgedSuccessor) && acknowledgedSuccessor > 0
              ? acknowledgedSuccessor
              : null
          }
          const activeTabId = after.find((tab) => tab.active)?.tabId ?? null
          const exactCardinality = after.length === expectedTabCount
          const closedTabAbsent = closedTabId === null || !after.some((tab) => tab.tabId === closedTabId)
          const successorMatches = before.length <= 1
            ? activeTabId !== null && activeTabId !== closedTabId
            : acknowledgedSuccessorTabId !== null && activeTabId === acknowledgedSuccessorTabId
          steps.push({
            index,
            elapsedMs: window.performance.now() - startedAtMs,
            beforeTabCount: before.length,
            afterTabCount: after.length,
            closedTabId,
            activeTabId,
            acknowledgedSuccessorTabId,
            exactCardinality,
            closedTabAbsent,
            successorMatches,
          })
        }
        return {
          requestedCount,
          completedCount: steps.length,
          correctnessFailures: steps.filter((step) => (
            !step.exactCardinality || !step.closedTabAbsent || !step.successorMatches
          )).length,
          steps,
          snapshot: benchmarkTabSnapshots(runtimeRef.current),
        }
      },

      lifecycleSnapshot: () => benchmarkLifecycleSnapshots(runtimeRef.current),

      collectPageDiagnostics: async (request) =>
        benchmarkCollectPageDiagnostics(runtimeRef.current, request),

      setBackgroundTabsFrozen: async (frozen) => {
        const runtime = runtimeRef.current
        const sourceSnapshot = benchmarkRuntimeSnapshot(runtime)
        const activeTabId = sourceSnapshot.activeTabId
        let total = 0
        let changed = 0
        let succeeded = 0
        let failed = 0
        for (const tab of sourceSnapshot.tabs) {
          if (tab.tabId === activeTabId) continue
          const wc = runtime.getWebContentsById(tab.tabId)
          if (!wc || typeof wc.setFrozen !== 'function') continue
          total += 1
          if (wc.frozen === frozen) {
            succeeded += 1
            continue
          }
          try {
            if (wc.setFrozen(frozen)) {
              changed += 1
              succeeded += 1
            } else {
              failed += 1
            }
          } catch {
            failed += 1
          }
        }
        await benchmarkSleep(80)
        return {
          requestedFrozen: Boolean(frozen),
          activeTabId,
          total,
          changed,
          succeeded,
          failed,
          snapshot: benchmarkLifecycleSnapshots(runtimeRef.current),
        }
      },

      beginInteractionTrace: (label = 'manual', detail) =>
        beginBenchmarkInteractionTrace(label, detail),

      endInteractionTrace: (traceId, detail) => {
        endBenchmarkInteractionTrace(traceId, detail)
        return getBenchmarkDiagnostics()
      },

      setProfilerEnabled: (enabled) => {
        window.__browserShellBenchmarkProfilerEnabled = Boolean(enabled)
        recordBenchmarkEvent('benchmark.profiler.setEnabled', {
          enabled: Boolean(enabled),
        })
        return window.__browserShellBenchmarkProfilerEnabled === true
      },

      clearDiagnostics: () => {
        clearBenchmarkDiagnostics()
      },

      diagnostics: () => getBenchmarkDiagnostics(),
    }

    window.__browserShellBenchmark = bridge
    return () => {
      if (window.__browserShellBenchmark === bridge) {
        delete window.__browserShellBenchmark
      }
    }
  }, [enabled, runtime])
}
