import { newChatRuntimeDefaultsFromSettings } from '@renderer/features/chat/runtime/browser-shell-runtime-selection'
import type { RendererAgentAuthStatusSnapshot } from '@renderer/features/chat/host/renderer-agent-auth-status-store'
import { normalizeChatPageContextSeed } from '@shared/chat/chat-page-context'
import { parseRadiusCoreSurfaceUrl } from '@shared/radius-core-surfaces'
import type {
  NativeBrowserShellTabsSource,
  NativeBrowserShellTabsSourceSnapshot,
} from '@renderer/features/native-shell/native-browser-shell-tabs-source'
import type { SettingsPreferencesSnapshot } from '@renderer/features/settings/state/settings-preferences-store'
import type { SkillsStoreSnapshot } from '@renderer/features/skills/state/skills-store'
import type { NewtabHostWebContents } from '@renderer/features/tabs/internal-pages/newtab-host-bridge-helpers'
import type { NewtabReadyRequest } from '@renderer/features/tabs/internal-pages/newtab-events'
import type {
  ArchivedProject,
  RecentProject,
} from '@renderer/features/tabs/state/recent-projects-store'
import type {
  BrowserShellTabExtras,
  BrowserShellTabExtrasState,
} from '@renderer/features/tabs/state/tab-extras-store'
import { browserShellTabExtrasFromMetadata } from '@renderer/features/tabs/state/tab-extras-store'
import type {
  NewtabGlobalSnapshot,
  NewtabTabSnapshot,
} from '@shared/internal-pages/contracts/chat'

type NativeTab = NativeBrowserShellTabsSourceSnapshot['tabs'][number]
type NewtabSnapshotSource = Pick<NativeBrowserShellTabsSource, 'getSnapshot' | 'subscribe'>

interface RendererNewtabSnapshotStateSource<T> {
  getSnapshot: () => T
  subscribe: (listener: () => void) => () => void
}

interface RendererNewtabSnapshotTimers {
  clearTimeout: (handle: unknown) => void
  setTimeout: (callback: () => void, delayMs: number) => unknown
}

interface NewtabSnapshotTarget {
  browserTabId: number
  webContents: NewtabHostWebContents
  url: string
}

interface NewtabSnapshotRecord extends NewtabSnapshotTarget {
  globalRevision: number
  globalRetryHandles: unknown[]
  tabRetryHandles: unknown[]
  tabSignature: string
  tabSnapshot: NewtabTabSnapshot
}

interface GlobalSnapshotCache {
  agentAuthStatuses: RendererAgentAuthStatusSnapshot['statuses']
  archivedProjects: readonly ArchivedProject[]
  declaredChatDefaults: SettingsPreferencesSnapshot['declaredChatDefaults']
  chatLastUsedRuntime: SettingsPreferencesSnapshot['chatLastUsedRuntime']
  enterDuringTurn: SettingsPreferencesSnapshot['enterDuringTurn']
  agentHarnessModelCatalogs: SettingsPreferencesSnapshot['agentHarnessModelCatalogs']
  agentHarnessRuntimeCatalogs: SettingsPreferencesSnapshot['agentHarnessRuntimeCatalogs']
  recentProjects: readonly RecentProject[]
  revision: number
  skills: SkillsStoreSnapshot['skills']
  snapshot: NewtabGlobalSnapshot
}

export interface RendererNewtabSnapshotDependencies {
  agentAuth: RendererNewtabSnapshotStateSource<RendererAgentAuthStatusSnapshot>
  archivedProjects: RendererNewtabSnapshotStateSource<readonly ArchivedProject[]>
  available: () => boolean
  encodeGroupId: (groupId: string) => string
  postGlobal: (webContents: NewtabHostWebContents, snapshot: NewtabGlobalSnapshot) => void
  postTab: (webContents: NewtabHostWebContents, snapshot: NewtabTabSnapshot) => void
  recentProjects: RendererNewtabSnapshotStateSource<readonly RecentProject[]>
  resolveInitialRuntimeSelection: (
    declaredChatDefaults: SettingsPreferencesSnapshot['declaredChatDefaults'],
    options: {
      agentExecutionMode: 'project'
      agentAuthStatuses: RendererAgentAuthStatusSnapshot['statuses']
    },
  ) => NewtabGlobalSnapshot['defaultRuntimeSelection']
  settings: RendererNewtabSnapshotStateSource<SettingsPreferencesSnapshot>
  skills: RendererNewtabSnapshotStateSource<SkillsStoreSnapshot>
  subscribeReady: (listener: (request: NewtabReadyRequest) => void) => () => void
  tabExtras: RendererNewtabSnapshotStateSource<BrowserShellTabExtrasState>
  timers: RendererNewtabSnapshotTimers
}

const PUSH_RETRY_DELAYS_MS = [100, 500, 1_500] as const

function isSnapshotPageUrl(url: string): boolean {
  const surface = parseRadiusCoreSurfaceUrl(url)?.surfaceName
  return surface === 'chat' || surface === 'newtab'
}

function projectRecentProject(entry: RecentProject) {
  return {
    path: entry.path,
    name: entry.name,
    lastOpened: entry.lastOpened,
    ...(entry.kind ? { kind: entry.kind } : {}),
    ...(entry.branch !== undefined ? { branch: entry.branch } : {}),
    ...(entry.workspaceId ? { workspaceId: entry.workspaceId } : {}),
    ...(entry.sourceProjectPath ? { sourceProjectPath: entry.sourceProjectPath } : {}),
    ...(entry.setupStatus ? { setupStatus: entry.setupStatus } : {}),
    ...(entry.worktreeOrigin ? { worktreeOrigin: entry.worktreeOrigin } : {}),
  }
}

function projectArchivedProject(entry: ArchivedProject) {
  return {
    ...projectRecentProject(entry),
    archivedAt: entry.archivedAt,
  }
}

export function buildNewtabGlobalSnapshot(
  dependencies: Pick<
    RendererNewtabSnapshotDependencies,
    'resolveInitialRuntimeSelection'
  >,
  input: {
    agentAuthStatuses: RendererAgentAuthStatusSnapshot['statuses']
    archivedProjects: readonly ArchivedProject[]
    recentProjects: readonly RecentProject[]
    settings: SettingsPreferencesSnapshot
    skills: SkillsStoreSnapshot['skills']
  },
): NewtabGlobalSnapshot {
  const { settings } = input
  return {
    skills: [...input.skills],
    recentProjects: input.recentProjects.map(projectRecentProject),
    archivedProjects: input.archivedProjects.map(projectArchivedProject),
    defaultRuntimeSelection: dependencies.resolveInitialRuntimeSelection(
      // What a chat outside any project starts on: the declared default under the last pick.
      newChatRuntimeDefaultsFromSettings(settings),
      {
        agentExecutionMode: 'project',
        agentAuthStatuses: input.agentAuthStatuses,
      },
    ),
    ...(settings.declaredChatDefaults?.permissions
      ? { permissions: settings.declaredChatDefaults.permissions }
      : {}),
    enterDuringTurn: settings.enterDuringTurn,
    agentHarnessRuntimeCatalogs: settings.agentHarnessRuntimeCatalogs,
    agentHarnessModelCatalogs: settings.agentHarnessModelCatalogs,
    ...(input.agentAuthStatuses
      ? { agentAuthStatuses: input.agentAuthStatuses }
      : {}),
  }
}

export function buildNewtabTabSnapshot(
  browserTabId: number,
  extras: BrowserShellTabExtras | null,
  workspaceGroupId: string | null,
  encodeGroupId: (groupId: string) => string,
): NewtabTabSnapshot {
  const chatPageContext = normalizeChatPageContextSeed(extras?.chatPageContext)
  return {
    browserTabId,
    ...(chatPageContext ? { chatPageContext } : {}),
    automationGroupId: workspaceGroupId ? encodeGroupId(workspaceGroupId) : null,
    projectAttachment: {
      projectPath: extras?.projectPath ?? null,
      projectLabel: extras?.projectLabel ?? null,
      workspaceKind: extras?.workspaceKind ?? null,
      workspaceId: extras?.workspaceId ?? null,
      sourceProjectPath: extras?.sourceProjectPath ?? null,
      worktreeStatus: extras?.worktreeStatus ?? null,
      worktreeError: extras?.worktreeError ?? null,
      worktreeRetrying: extras?.worktreeRetrying ?? false,
    },
  }
}

function tabSnapshotSignature(snapshot: NewtabTabSnapshot): string {
  const attachment = snapshot.projectAttachment
  return JSON.stringify([
    snapshot.browserTabId,
    snapshot.automationGroupId ?? null,
    snapshot.chatPageContext ?? null,
    attachment.projectPath,
    attachment.projectLabel,
    attachment.workspaceKind ?? null,
    attachment.workspaceId ?? null,
    attachment.sourceProjectPath ?? null,
    attachment.worktreeStatus ?? null,
    attachment.worktreeError ?? null,
    attachment.worktreeRetrying ?? false,
  ])
}

/**
 * Window-lifetime owner of host-to-newtab snapshot projection and delivery.
 *
 * The service owns no committed browser state. It re-reads the Electron-backed
 * tab source for the active tab and explicitly ready background pages, then projects
 * shared renderer stores into the two typed page snapshots. React is not part
 * of target selection, retry timing, ready replay, or cleanup.
 */
export class RendererNewtabSnapshotService {
  private owner: object | null = null
  private source: NewtabSnapshotSource | null = null
  private releases: Array<() => void> = []
  private activeTabId: number | null = null
  private records = new Map<number, NewtabSnapshotRecord>()
  private globalCache: GlobalSnapshotCache | null = null

  constructor(private readonly dependencies: RendererNewtabSnapshotDependencies) {}

  bind(owner: object, source: NewtabSnapshotSource): void {
    if (!this.dependencies.available()) {
      if (this.owner) this.stop()
      return
    }
    if (this.owner !== owner || this.source !== source) {
      this.stop()
      this.owner = owner
      this.source = source
      this.releases = [
        source.subscribe(this.reconcile),
        this.dependencies.agentAuth.subscribe(this.reconcile),
        this.dependencies.archivedProjects.subscribe(this.reconcile),
        this.dependencies.recentProjects.subscribe(this.reconcile),
        this.dependencies.settings.subscribe(this.reconcile),
        this.dependencies.skills.subscribe(this.reconcile),
        this.dependencies.tabExtras.subscribe(this.reconcile),
        this.dependencies.subscribeReady(this.handleReady),
      ]
    }
    this.reconcile()
  }

  release(owner: object): boolean {
    if (this.owner !== owner) return false
    this.stop()
    return true
  }

  private readonly reconcile = (): void => this.syncDocuments()

  private readonly handleReady = ({ browserTabId }: NewtabReadyRequest): void => {
    this.syncDocuments(browserTabId)
  }

  private syncDocuments(readyTabId?: number): void {
    const source = this.source
    if (!this.owner || !source) return
    const sourceSnapshot = source.getSnapshot()
    const global = this.currentGlobalSnapshot()
    const activeTabId = sourceSnapshot.activeTabId
      ?? sourceSnapshot.tabs.find((tab) => tab.active)?.tabId
      ?? null
    // End the outgoing bootstrap without discarding its delivered revisions.
    // A later ready signal from a reloaded background document is independent.
    if (this.activeTabId !== null && this.activeTabId !== activeTabId) {
      const outgoing = this.records.get(this.activeTabId)
      if (outgoing) {
        this.clearRetries(outgoing.globalRetryHandles)
        this.clearRetries(outgoing.tabRetryHandles)
      }
    }
    this.activeTabId = activeTabId
    // Catalog and workspace delivery belong to a document, not the active
    // slot. A focus change alone must not bootstrap the page again.
    if (activeTabId === null && readyTabId === undefined && !this.records.size) return
    // Visit each tab and group membership once, even with many ready chats.
    const groups = new Map<number, string>()
    for (const group of sourceSnapshot.tabGroups) {
      for (const id of group.tabIds) if (!groups.has(id)) groups.set(id, group.id)
    }
    const removed = new Set(this.records.keys())
    for (const tab of sourceSnapshot.tabs) {
      const id = tab.tabId
      const previous = this.records.get(id)
      const ready = readyTabId !== undefined && (id === readyTabId || previous?.webContents.id === readyTabId)
      if (!ready && id !== activeTabId && !previous) continue
      const target = this.targetForTab(sourceSnapshot, tab)
      if (!target) continue
      if (!ready && id !== activeTabId && previous &&
          (target.webContents !== previous.webContents || target.url !== previous.url)) continue
      // A ready signal may be a same-URL reload on the same native handle.
      if (ready) this.releaseRecord(id)
      removed.delete(id)
      this.reconcileTarget(target, tab, groups.get(id) ?? null, global)
    }
    for (const id of removed) this.releaseRecord(id)
  }

  private targetForTab(
    sourceSnapshot: NativeBrowserShellTabsSourceSnapshot,
    tab: NativeTab,
  ): NewtabSnapshotTarget | null {
    const browserTabId = tab.tabId
    const webContents = sourceSnapshot.getWebContentsById(browserTabId) as NewtabHostWebContents | null
    if (!webContents || webContents.isDestroyed) return null
    // Native tab metadata can lag navigation. A known live URL must win;
    // metadata is only a startup fallback before the handle has a URL.
    const url = webContents.url || tab.url
    if (!isSnapshotPageUrl(url)) return null
    try {
      const info = webContents.internalPages?.getInfo?.() as { url?: unknown } | null | undefined
      // During navigation, a new chat URL may precede the old document's
      // teardown. Its ready manifest still belongs to that old recipient.
      if (typeof info?.url === 'string' && !isSnapshotPageUrl(info.url)) return null
    } catch {
      return null
    }
    // Do not hide a broken chat manifest here: the transport diagnostic and
    // native enforcement still validate the channels of an eligible surface.
    return { browserTabId, webContents, url }
  }

  private currentGlobalSnapshot(): Pick<GlobalSnapshotCache, 'revision' | 'snapshot'> | null {
    const skills = this.dependencies.skills.getSnapshot().skills
    const recentProjects = this.dependencies.recentProjects.getSnapshot()
    const archivedProjects = this.dependencies.archivedProjects.getSnapshot()
    const settings = this.dependencies.settings.getSnapshot()
    if (!settings.hydrated) return null
    const agentAuthStatuses = this.dependencies.agentAuth.getSnapshot().statuses
    const previous = this.globalCache
    if (
      previous
      && previous.skills === skills
      && previous.recentProjects === recentProjects
      && previous.archivedProjects === archivedProjects
      && previous.declaredChatDefaults === settings.declaredChatDefaults
      && previous.chatLastUsedRuntime === settings.chatLastUsedRuntime
      && previous.enterDuringTurn === settings.enterDuringTurn
      && previous.agentHarnessRuntimeCatalogs === settings.agentHarnessRuntimeCatalogs
      && previous.agentHarnessModelCatalogs === settings.agentHarnessModelCatalogs
      && previous.agentAuthStatuses === agentAuthStatuses
    ) {
      return previous
    }
    const next: GlobalSnapshotCache = {
      agentAuthStatuses,
      archivedProjects,
      declaredChatDefaults: settings.declaredChatDefaults,
      chatLastUsedRuntime: settings.chatLastUsedRuntime,
      enterDuringTurn: settings.enterDuringTurn,
      agentHarnessModelCatalogs: settings.agentHarnessModelCatalogs,
      agentHarnessRuntimeCatalogs: settings.agentHarnessRuntimeCatalogs,
      recentProjects,
      revision: (previous?.revision ?? 0) + 1,
      skills,
      snapshot: buildNewtabGlobalSnapshot(this.dependencies, {
        agentAuthStatuses,
        archivedProjects,
        recentProjects,
        settings,
        skills,
      }),
    }
    this.globalCache = next
    return next
  }

  private reconcileTarget(
    target: NewtabSnapshotTarget,
    nativeTab: NativeTab,
    workspaceGroupId: string | null,
    global: Pick<GlobalSnapshotCache, 'revision' | 'snapshot'> | null,
  ): void {
    const slot = target.browserTabId
    // Restored/newly attached native tabs already carry their workspace identity.
    // Do not first publish an empty project while the local projection hydrates.
    const extras = this.dependencies.tabExtras.getSnapshot()[target.browserTabId]
      ?? browserShellTabExtrasFromMetadata(nativeTab.metadata)
      ?? null
    const tabSnapshot = buildNewtabTabSnapshot(
      target.browserTabId,
      extras,
      workspaceGroupId,
      this.dependencies.encodeGroupId,
    )
    const tabSignature = tabSnapshotSignature(tabSnapshot)
    const previous = this.records.get(slot)
    if (!previous || previous.webContents !== target.webContents || previous.url !== target.url) {
      this.releaseRecord(slot)
      const record: NewtabSnapshotRecord = {
        ...target,
        globalRevision: global?.revision ?? 0,
        globalRetryHandles: [],
        tabRetryHandles: [],
        tabSignature,
        tabSnapshot,
      }
      this.records.set(slot, record)
      if (global) this.pushGlobal(record, global.snapshot, true)
      this.pushTab(record, tabSnapshot, true)
      return
    }

    if (global && previous.globalRevision !== global.revision) {
      previous.globalRevision = global.revision
      this.pushGlobal(previous, global.snapshot, false)
    }
    if (previous.tabSignature !== tabSignature) {
      previous.tabSignature = tabSignature
      previous.tabSnapshot = tabSnapshot
      this.pushTab(previous, tabSnapshot, false)
    }
  }

  private pushGlobal(
    record: NewtabSnapshotRecord,
    snapshot: NewtabGlobalSnapshot,
    retry: boolean,
  ): void {
    if (retry) this.clearRetries(record.globalRetryHandles)
    this.dependencies.postGlobal(record.webContents, snapshot)
    if (retry) {
      record.globalRetryHandles = this.scheduleRetries(record, () => {
        const latest = this.currentGlobalSnapshot()
        if (latest) this.dependencies.postGlobal(record.webContents, latest.snapshot)
      })
    }
  }

  private pushTab(
    record: NewtabSnapshotRecord,
    snapshot: NewtabTabSnapshot,
    retry: boolean,
  ): void {
    if (retry) this.clearRetries(record.tabRetryHandles)
    this.dependencies.postTab(record.webContents, snapshot)
    if (retry) {
      record.tabRetryHandles = this.scheduleRetries(record, () => {
        this.dependencies.postTab(record.webContents, record.tabSnapshot)
      })
    }
  }

  private scheduleRetries(record: NewtabSnapshotRecord, push: () => void): unknown[] {
    return PUSH_RETRY_DELAYS_MS.map((delayMs) => (
      this.dependencies.timers.setTimeout(() => {
        if (!this.owner || !this.source) return
        const slot = record.browserTabId
        if (this.records.get(slot) !== record) return
        // Re-read the live destination even if its source notification has
        // not arrived. Retries belong to one tab/URL, not just a JS handle.
        const snapshot = this.source.getSnapshot()
        const tab = snapshot.tabs.find(candidate => candidate.tabId === slot)
        const current = tab && this.targetForTab(snapshot, tab)
        if (!current || current.webContents !== record.webContents || current.url !== record.url) {
          this.releaseRecord(slot)
          return
        }
        push()
      }, delayMs)
    ))
  }

  private clearRetries(handles: unknown[]): void {
    for (const handle of handles.splice(0)) this.dependencies.timers.clearTimeout(handle)
  }

  private releaseRecord(slot: number): void {
    const record = this.records.get(slot)
    if (!record) return
    this.records.delete(slot)
    this.clearRetries(record.globalRetryHandles)
    this.clearRetries(record.tabRetryHandles)
  }

  private stop(): void {
    for (const release of this.releases.splice(0)) release()
    for (const slot of [...this.records.keys()]) this.releaseRecord(slot)
    this.owner = null
    this.activeTabId = null
    this.source = null
    this.globalCache = null
  }
}
