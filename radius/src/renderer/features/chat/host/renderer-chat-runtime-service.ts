import { browserShellTabExtrasStore } from '@renderer/features/tabs/state/tab-extras-store'
import type { BrowserShellAgentAuthStatuses } from '@shared/agent-auth/contracts'
import type { BrowserShellRuntimeSelection } from '@shared/chat/contracts'
import type { DeclaredRuntimeDefaults, NewChatRuntimeScope } from '../runtime/browser-shell-runtime-selection'
import {
  newChatRuntimeDefaultsFromSettings,
  resolveBrowserShellRuntimeSelection,
  resolveRuntimeSelectionForAgentAuth,
  resolveRuntimeSelectionForConversation,
  resolveInitialRuntimeSelection,
} from '../runtime/browser-shell-runtime-selection'
import {
  chatLastUsedRuntimeCandidates,
  type ChatLastUsedRuntime,
  type ChatLastUsedRuntimeMemory,
} from '@shared/chat/last-used-runtime'
import { findConversationById } from './browser-shell-chat-host-selectors'
import { isChatCreationUrl } from '@shared/chat/chat-creation-seed'
import { debugHarnessSelection } from '../debug/harness-selection-debug-log'
import type { BrowserShellChatHostState } from './browser-shell-chat-host-state'
import { rendererChatHostStore } from './renderer-chat-host-store'
import { rendererAgentAuthStatusStore } from './renderer-agent-auth-status-store'
import { settingsPreferencesStore } from '@renderer/features/settings/state/settings-preferences-store'

interface RendererChatRuntimeStateSource {
  getSnapshot: () => BrowserShellChatHostState
  dispatch: typeof rendererChatHostStore.dispatch
}

interface RendererChatRuntimeSettingsSource {
  getSnapshot: () => {
    declaredChatDefaults: DeclaredRuntimeDefaults | null
    hydrated?: boolean
    chatLastUsedRuntime?: ChatLastUsedRuntimeMemory | null
  }
  subscribe: (listener: () => void) => () => void
  recordChatRuntimeUse?: (projectPath: string | null, selection: ChatLastUsedRuntime) => void
}

interface RendererChatRuntimeAuthSource {
  getSnapshot: () => { statuses: BrowserShellAgentAuthStatuses | null }
  subscribe: (listener: () => void) => () => void
  start?: () => boolean
}

/**
 * Renderer-window owner of chat runtime resolution and committed selection.
 *
 * React may subscribe to its revision for compatibility rendering, but runtime
 * commands and defaults are resolved from stores at call time.
 */
export class RendererChatRuntimeService {
  private started = false
  private lifecycle = 0
  private revision = 0
  private unsubscribers: Array<() => void> = []
  private lastSettings: ReturnType<RendererChatRuntimeSettingsSource['getSnapshot']> | null = null
  private lastMemory = 'null'
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly state: RendererChatRuntimeStateSource = rendererChatHostStore,
    private readonly settings: RendererChatRuntimeSettingsSource = settingsPreferencesStore,
    private readonly auth: RendererChatRuntimeAuthSource = rendererAgentAuthStatusStore,
    private readonly tabExtras: Pick<typeof browserShellTabExtrasStore, 'getExtras' | 'updateExtras'> = browserShellTabExtrasStore,
  ) {}

  readonly getSnapshot = (): number => this.revision

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  start(): boolean {
    if (this.started) return false
    this.started = true
    const lifecycle = ++this.lifecycle
    try {
      this.auth.start?.()
      if (!this.isLive(lifecycle)) return false
      const settings = this.settings.getSnapshot()
      if (!this.isLive(lifecycle)) return false
      this.lastSettings = settings
      this.lastMemory = JSON.stringify(settings.chatLastUsedRuntime ?? null)
      for (const source of [this.settings, this.auth]) {
        if (!this.isLive(lifecycle)) return false
        const unsubscribe = source.subscribe(() => this.refresh(lifecycle))
        // Immediate delivery can retire or replace this lifetime before the
        // subscription returns. Never retain its cleanup in the new owner.
        if (!this.isLive(lifecycle)) unsubscribe()
        else this.unsubscribers.push(unsubscribe)
      }
      return this.isLive(lifecycle)
    } catch (error) {
      if (this.isLive(lifecycle)) {
        try { this.dispose() } catch { /* Preserve the original startup error. */ }
      }
      throw error
    }
  }

  dispose(): boolean {
    if (!this.started) return false
    this.started = false
    this.lifecycle++
    this.lastSettings = null
    this.lastMemory = 'null'
    let failure: { error: unknown } | undefined
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      try { unsubscribe() } catch (error) { failure ??= { error } }
    }
    if (failure) throw failure.error
    return true
  }

  private isLive(lifecycle: number): boolean {
    return this.started && this.lifecycle === lifecycle
  }

  readonly getRuntimeSelection = (
    conversationId?: string | null,
  ): BrowserShellRuntimeSelection => {
    const state = this.state.getSnapshot()
    const patch = conversationId ? state.runtimeByConversationId[conversationId] : undefined
    const status = conversationId
      ? state.runtimeStatusByConversationId[conversationId] ?? 'inheriting'
      : 'inheriting'
    // A conversation never re-reads the remembered pick: it was seeded with it
    // at birth (`getNewChatSeed`), so a pick made elsewhere cannot change it.
    const settings = this.settings.getSnapshot()
    const resolved = resolveRuntimeSelectionForConversation(
      patch,
      settings.declaredChatDefaults,
      status,
      { agentAuthStatuses: this.auth.getSnapshot().statuses },
    )
    // The bundled catalog can be missing an account-specific model until
    // settings arrive. Keep the chat's own choice in the first snapshot.
    if (settings.hydrated === false && patch?.model && patch.provider === resolved.provider) {
      return {
        ...resolved,
        model: patch.model,
        credentialSource: patch.credentialSource,
        intelligenceLevel: patch.intelligenceLevel ?? resolved.intelligenceLevel,
        speed: patch.speed ?? resolved.speed,
      }
    }
    return resolved
  }

  /** Declared defaults under the last composer pick for that project, or for chats outside projects. */
  private newChatDefaults(
    scope?: NewChatRuntimeScope | null,
    settings: ReturnType<RendererChatRuntimeSettingsSource['getSnapshot']> = this.settings.getSnapshot(),
  ): DeclaredRuntimeDefaults | null {
    return newChatRuntimeDefaultsFromSettings(settings, scope)
  }

  /**
   * The selection a chat born now in that scope starts on, when a remembered
   * pick applies to it; null when it simply follows the declared defaults.
   * Applied once, at birth: later picks only affect chats created after them.
   */
  readonly getNewChatSeed = (
    scope: NewChatRuntimeScope | null | undefined,
    settings: ReturnType<RendererChatRuntimeSettingsSource['getSnapshot']> = this.settings.getSnapshot(),
  ): BrowserShellRuntimeSelection | null => {
    if (chatLastUsedRuntimeCandidates(settings.chatLastUsedRuntime, scope).length === 0) return null
    return resolveInitialRuntimeSelection(this.newChatDefaults(scope, settings), {
      agentExecutionMode: 'project', agentAuthStatuses: this.auth.getSnapshot().statuses,
    })
  }

  /** A pinned draft selection without its own permission mode follows the declared one. */
  readonly withSharedPermissions = (selection: BrowserShellRuntimeSelection): BrowserShellRuntimeSelection => {
    if (selection.permissionMode) return selection
    const permissionMode = resolveInitialRuntimeSelection(this.settings.getSnapshot().declaredChatDefaults).permissionMode
    return permissionMode ? { ...selection, permissionMode } : selection
  }

  /**
   * The selection a draft tab shows and sends. A selection the user chose in
   * the tab is kept as is, so the setup UI can explain how to reconnect. One
   * that was pinned for them follows the same sign-out fallback as a draft
   * with no selection, without rewriting what is stored.
   */
  readonly resolveDraftRuntime = (
    startChatRuntime: BrowserShellRuntimeSelection,
    pinned: boolean | undefined,
  ): BrowserShellRuntimeSelection => {
    const selection = resolveBrowserShellRuntimeSelection({ patch: this.withSharedPermissions(startChatRuntime) })
    return pinned
      ? resolveRuntimeSelectionForAgentAuth(selection, this.auth.getSnapshot().statuses)
      : selection
  }

  private scopeForConversation(conversationId?: string | null): NewChatRuntimeScope | null {
    const state = this.state.getSnapshot()
    const workspace = findConversationById(state, conversationId)?.conversation.workspace
    if (workspace?.kind !== 'project') return null
    return {
      projectPath: workspace.cwdPath,
      sourceProjectPath: state.projectsById[workspace.projectId]?.sourceProjectPath,
    }
  }

  private scopeForTab(browserTabId: number): NewChatRuntimeScope | null {
    const extras = this.tabExtras.getExtras(browserTabId)
    return extras?.projectPath
      ? { projectPath: extras.projectPath, sourceProjectPath: extras.sourceProjectPath }
      : null
  }

  /**
   * Remember an explicit composer pick for the chat in this tab, so the next
   * new chat in the same project (or outside projects) starts on it. Call it
   * only for a choice the user made: repairs, sign-out fallbacks and moves
   * between Macs must not rewrite what the user last chose.
   */
  readonly recordRuntimePick = (
    target: { browserTabId?: number | null; conversationId?: string | null },
    selection: BrowserShellRuntimeSelection,
  ): void => {
    const scope = (target.conversationId ? this.scopeForConversation(target.conversationId) : null)
      ?? (typeof target.browserTabId === 'number' ? this.scopeForTab(target.browserTabId) : null)
    this.settings.recordChatRuntimeUse?.(scope?.projectPath ?? null, {
      model: selection.model,
      ...(selection.credentialSource ? { credentialSource: selection.credentialSource } : {}),
      intelligenceLevel: selection.intelligenceLevel,
      speed: selection.speed,
    })
  }

  readonly getRuntimeSelectionForTab = (browserTabId: number): BrowserShellRuntimeSelection => {
    const extras = this.tabExtras.getExtras(browserTabId)
    const conversationId = extras?.activeConversationId
      ?? this.state.getSnapshot().activeConversationIdByBrowserTabId[browserTabId]
    const selection = conversationId ? this.getRuntimeSelection(conversationId)
      : extras?.startChatRuntime
        ? this.resolveDraftRuntime(extras.startChatRuntime, extras.startChatRuntimePinned)
        : resolveInitialRuntimeSelection(this.newChatDefaults(this.scopeForTab(browserTabId)), {
            agentExecutionMode: 'project', agentAuthStatuses: this.auth.getSnapshot().statuses,
          })
    const { revision: _sourceRevision, ...runtime } = selection
    return runtime
  }

  /**
   * The part of a remembered pick a new conversation is born with: which
   * model, under which sign-in, at what effort and speed. Permissions, chat
   * mode and execution mode are not part of a pick and keep their own sources.
   */
  readonly getNewConversationSeed = (
    scope: NewChatRuntimeScope | null | undefined,
  ): Partial<BrowserShellRuntimeSelection> | null => {
    const seed = this.getNewChatSeed(scope)
    return seed ? {
      provider: seed.provider,
      model: seed.model,
      ...(seed.credentialSource ? { credentialSource: seed.credentialSource } : {}),
      intelligenceLevel: seed.intelligenceLevel,
      speed: seed.speed,
    } : null
  }

  /**
   * The selection a draft tab (a new chat with no conversation yet) starts
   * on when a remembered pick applies; null when it follows the declared
   * defaults, which its page already knows.
   */
  readonly getDraftSeededRuntimeForTab = (browserTabId: number): BrowserShellRuntimeSelection | null => {
    const extras = this.tabExtras.getExtras(browserTabId)
    if (extras?.activeConversationId || extras?.startChatRuntime) return null
    return this.getNewChatSeed(this.scopeForTab(browserTabId))
  }

  readonly setStartRuntimeSelection = (browserTabId: number, selection: BrowserShellRuntimeSelection): void => {
    const runtime = resolveBrowserShellRuntimeSelection({ patch: selection })
    this.tabExtras.updateExtras(browserTabId, { startChatRuntime: runtime, startChatRuntimePinned: undefined })
  }

  readonly setRuntimeSelection = (
    conversationId: string,
    patch: Partial<BrowserShellRuntimeSelection>,
  ): void => {
    const current = this.state.getSnapshot().runtimeByConversationId[conversationId] ?? null
    debugHarnessSelection('chat-runtime-service:set-runtime-selection', {
      conversationId,
      previousProvider: current?.provider ?? null,
      previousModel: current?.model ?? null,
      previousRevision: current?.revision ?? null,
      patch,
    })
    this.state.dispatch({ kind: 'setRuntimeSelection', conversationId, patch })
    if (patch.permissionMode && typeof window !== 'undefined') {
      void window.browserShell?.chatSetPermissionMode?.(conversationId, patch.permissionMode).catch(() => {})
    }
  }

  readonly beginConversationTurn = (
    scopeId: string,
    conversationId: string,
    selection: BrowserShellRuntimeSelection,
    timestamp = Date.now(),
  ): void => {
    this.state.dispatch({
      kind: 'beginConversationTurn',
      scopeId,
      conversationId,
      selection: resolveBrowserShellRuntimeSelection({ patch: selection }),
      timestamp,
    })
  }

  /**
   * A new remembered pick must only seed chats born after it. Draft tabs that
   * are already open would otherwise re-resolve to it, so the pick made in one
   * pane would change the untouched pane next to it. Pin each of them to what
   * it was showing before the change.
   */
  private freezeOpenDrafts(previous: ReturnType<RendererChatRuntimeSettingsSource['getSnapshot']>, lifecycle: number): void {
    const state = this.state.getSnapshot()
    for (const tab of state.browserTabs ?? []) {
      if (!this.isLive(lifecycle)) return
      if (!isChatCreationUrl(tab.url)) continue
      const extras = this.tabExtras.getExtras(tab.tabId)
      if (extras?.startChatRuntime || extras?.activeConversationId
        || state.activeConversationIdByBrowserTabId[tab.tabId]) continue
      const seed = this.getNewChatSeed(this.scopeForTab(tab.tabId), previous)
        ?? resolveInitialRuntimeSelection(previous.declaredChatDefaults, {
          agentExecutionMode: 'project', agentAuthStatuses: this.auth.getSnapshot().statuses,
        })
      // Permissions and chat mode are shared settings and keep following them.
      const { permissionMode: _permissionMode, chatMode: _chatMode, ...pinned } = seed
      if (!this.isLive(lifecycle)) return
      this.tabExtras.updateExtras(tab.tabId, { startChatRuntime: pinned, startChatRuntimePinned: true })
    }
  }

  private refresh(lifecycle: number): void {
    if (!this.isLive(lifecycle)) return
    const settings = this.settings.getSnapshot()
    if (!this.isLive(lifecycle)) return
    const memory = JSON.stringify(settings.chatLastUsedRuntime ?? null)
    if (this.lastSettings && memory !== this.lastMemory) this.freezeOpenDrafts(this.lastSettings, lifecycle)
    if (!this.isLive(lifecycle)) return
    this.lastSettings = settings
    this.lastMemory = memory
    this.revision += 1
    for (const listener of this.listeners) {
      if (!this.isLive(lifecycle)) return
      listener()
    }
  }
}

export const rendererChatRuntimeService = new RendererChatRuntimeService()

export function initializeWindowRendererChatRuntime(): void {
  rendererChatRuntimeService.start()
}
