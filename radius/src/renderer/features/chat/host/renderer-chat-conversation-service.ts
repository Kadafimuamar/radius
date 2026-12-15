import type { BrowserShellBrowserViewContext, BrowserShellRuntimeSelection } from '@shared/chat/contracts'
import { isMainOwnedWindow } from '@renderer/browser-runtime/window-session'
import type { BrowserShellChatConversationIndexEntry } from '@shared/chat/history-contracts'
import { getBrowserShellConversationScopeId } from '@shared/chat/conversation-scope'
import type { ChatAttachment, MentionContextDescriptor } from '@inspector/contracts'
import {
  browserShellTabExtrasStore,
  type BrowserShellTabExtras,
} from '@renderer/features/tabs/state/tab-extras-store'
import {
  DEFAULT_CHAT_CHROME_TITLE,
} from '@renderer/features/tabs/lib/browser-tab-title'
import type { BrowserTabFaviconStatus } from '@renderer/features/tabs/lib/browser-tab-display-metadata'
import {
  dedupeConversations,
  generateConversationId,
  splitOpenAndHistory,
  type ActiveConversationIdentity,
  type BrowserShellChatConversation,
  type BrowserShellChatConversationLabelUpdateOptions,
  type EnsureConversationRequest,
} from '../context/chat-conversations-state'
import {
  createProjectRecord,
  getProjectForConversation,
  projectPathFromScopeId,
  projectWorkspaceTabExtras,
  scratchPersistenceRootForConversation,
  upsertProjectRecord,
  withProjectWorkspace,
  withScratchWorkspace,
} from '../lib/chat-project-domain'
import {
  persistenceRootForConversation,
  scratchPersistenceRootForRequest,
} from '../lib/conversation-persistence-root'
import { findConversationById } from './browser-shell-chat-host-selectors'
import { findConversationForTab as findConversationForTabSelector } from './browser-shell-chat-host-selectors'
import {
  conversationRuntimePersistence,
  type BrowserShellChatHostState,
  type BrowserShellHostBrowserTab,
} from './browser-shell-chat-host-state'
import {
  rendererChatHostStore,
  type RendererChatHostStateUpdate,
} from './renderer-chat-host-store'
import { rendererChatRuntimeService } from './renderer-chat-runtime-service'
import { buildChatConversationIndexEntries, markImportedChatMetadata } from './chat-conversation-index-sync'

export type ChatSurfaceKind = 'chat-page'

export interface ChatSurfaceBinding {
  surfaceId: string
  surfaceKind: ChatSurfaceKind
  conversationId: string
  browserTabId: number
  browserViewId?: string
}

interface RendererChatConversationStateStore {
  getSnapshot: () => BrowserShellChatHostState
  setState: (update: RendererChatHostStateUpdate) => boolean
}

interface RendererChatConversationTabExtrasStore {
  getSnapshot: () => Record<number, BrowserShellTabExtras | undefined>
  getExtras: (tabId: number) => BrowserShellTabExtras | undefined
  updateExtras: (tabId: number, patch: Partial<BrowserShellTabExtras>) => BrowserShellTabExtras
  removeExtras: (tabId: number) => void
}

interface RendererChatRuntimeMutationService {
  setRuntimeSelection: (
    conversationId: string,
    patch: Partial<import('@shared/chat/contracts').BrowserShellRuntimeSelection>,
  ) => void
}

type PendingSeedMaps = Pick<
  BrowserShellChatHostState,
  | 'pendingSeedByBrowserTabId'
  | 'pendingSeedMentionContextsByBrowserTabId'
  | 'pendingSeedHtmlContentByBrowserTabId'
  | 'pendingSeedImageAttachmentsByBrowserTabId'
>

function pendingSeedMaps(
  previous: PendingSeedMaps,
  browserTabId: number,
  update: {
    prompt: string | null
    mentionContexts?: MentionContextDescriptor[]
    htmlContent?: string
    imageAttachments?: ChatAttachment[]
  },
): PendingSeedMaps {
  return {
    pendingSeedByBrowserTabId: {
      ...previous.pendingSeedByBrowserTabId,
      [browserTabId]: update.prompt,
    },
    pendingSeedMentionContextsByBrowserTabId: {
      ...previous.pendingSeedMentionContextsByBrowserTabId,
      [browserTabId]: update.mentionContexts ?? [],
    },
    pendingSeedHtmlContentByBrowserTabId: {
      ...previous.pendingSeedHtmlContentByBrowserTabId,
      [browserTabId]: update.htmlContent,
    },
    pendingSeedImageAttachmentsByBrowserTabId: {
      ...previous.pendingSeedImageAttachmentsByBrowserTabId,
      [browserTabId]: update.imageAttachments ?? [],
    },
  }
}

function removePendingSeedMaps(
  previous: PendingSeedMaps,
  browserTabId: number,
): PendingSeedMaps {
  const { [browserTabId]: _removedSeed, ...pendingSeedByBrowserTabId } = previous.pendingSeedByBrowserTabId
  const { [browserTabId]: _removedSeedMentions, ...pendingSeedMentionContextsByBrowserTabId } =
    previous.pendingSeedMentionContextsByBrowserTabId
  const { [browserTabId]: _removedSeedHtml, ...pendingSeedHtmlContentByBrowserTabId } =
    previous.pendingSeedHtmlContentByBrowserTabId
  const { [browserTabId]: _removedSeedImages, ...pendingSeedImageAttachmentsByBrowserTabId } =
    previous.pendingSeedImageAttachmentsByBrowserTabId
  return {
    pendingSeedByBrowserTabId,
    pendingSeedMentionContextsByBrowserTabId,
    pendingSeedHtmlContentByBrowserTabId,
    pendingSeedImageAttachmentsByBrowserTabId,
  }
}

function tabExtrasSyncFieldsEqual(
  left: BrowserShellTabExtras | undefined,
  right: BrowserShellTabExtras | undefined,
): boolean {
  return (left?.profileId ?? undefined) === (right?.profileId ?? undefined) &&
    (left?.projectPath ?? undefined) === (right?.projectPath ?? undefined) &&
    (left?.projectLabel ?? undefined) === (right?.projectLabel ?? undefined) &&
    (left?.workspaceKind ?? undefined) === (right?.workspaceKind ?? undefined) &&
    (left?.workspaceId ?? undefined) === (right?.workspaceId ?? undefined) &&
    (left?.sourceProjectPath ?? undefined) === (right?.sourceProjectPath ?? undefined) &&
    (left?.browsingSessionId ?? undefined) === (right?.browsingSessionId ?? undefined) &&
    (left?.persistenceRootPath ?? undefined) === (right?.persistenceRootPath ?? undefined)
}

function browserTabsEqual(
  left: readonly BrowserShellHostBrowserTab[],
  right: readonly BrowserShellHostBrowserTab[],
): boolean {
  return left.length === right.length && left.every((tab, index) => {
    const other = right[index]
    return tab.tabId === other.tabId &&
      tab.title === other.title &&
      tab.url === other.url &&
      tab.favicon === other.favicon &&
      tab.active === other.active
  })
}

function browserViewContextsEqual(
  left: BrowserShellBrowserViewContext | null,
  right: BrowserShellBrowserViewContext | null,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return left.id === right.id &&
    left.slotId === right.slotId &&
    (left.focusedBrowserTabId ?? null) === (right.focusedBrowserTabId ?? null) &&
    left.visibleBrowserTabIds.length === right.visibleBrowserTabIds.length &&
    left.visibleBrowserTabIds.every((tabId, index) => tabId === right.visibleBrowserTabIds[index])
}

export function normalizeConversationLabel(label: string): string {
  return label.replace(/\s+/g, ' ').trim()
}

function isGenericConversationLabel(label: string): boolean {
  const normalized = normalizeConversationLabel(label).toLowerCase()
  return !normalized ||
    normalized === DEFAULT_CHAT_CHROME_TITLE.toLowerCase() ||
    normalized === 'new chat' ||
    normalized === 'chat' ||
    /^chat \d+$/.test(normalized)
}

function shouldApplyConversationLabelUpdate(
  conversation: BrowserShellChatConversation,
  label: string,
  options: BrowserShellChatConversationLabelUpdateOptions,
): boolean {
  const source = options.source ?? 'user'
  const replacePolicy = options.replacePolicy ?? 'always'
  const currentLabel = normalizeConversationLabel(conversation.label)
  const nextLabel = normalizeConversationLabel(label)
  if (!nextLabel) return false
  if (source !== 'user' && conversation.labelSource === 'user') return false
  if (currentLabel === nextLabel && conversation.labelSource === source) return false
  if (replacePolicy === 'if-generic') {
    return isGenericConversationLabel(currentLabel) || conversation.labelSource === 'default'
  }
  return true
}

export function patchConversationLabel(
  conversation: BrowserShellChatConversation,
  label: string,
  options: BrowserShellChatConversationLabelUpdateOptions,
): BrowserShellChatConversation {
  const nextLabel = normalizeConversationLabel(label)
  const nextSource = options.source ?? 'user'
  if (!shouldApplyConversationLabelUpdate(conversation, nextLabel, options)) return conversation
  return { ...conversation, label: nextLabel, labelSource: nextSource }
}

export function fallbackBrowserViewContextForTab(
  browserTabId: number,
): BrowserShellBrowserViewContext {
  const slotId = `browser-tab:${browserTabId}`
  return {
    id: `tab-slot:${slotId}`,
    slotId,
    focusedBrowserTabId: browserTabId,
    visibleBrowserTabIds: [browserTabId],
  }
}

export function chatPageSurfaceBinding(
  browserTabId: number,
  conversationId: string,
): ChatSurfaceBinding {
  return {
    surfaceId: `chat-page:${browserTabId}`,
    surfaceKind: 'chat-page',
    conversationId,
    browserTabId,
  }
}

/**
 * Renderer-window chat application service.
 *
 * It owns conversation materialization and tab bindings without
 * depending on a mounted React provider. The chat store remains authoritative
 * for Radius conversation state and Electron remains authoritative for browser
 * tabs; this service joins conversations to explicit chat-page bindings.
 */
export class RendererChatConversationService {
  constructor(
    private readonly state: RendererChatConversationStateStore = rendererChatHostStore,
    private readonly tabExtras: RendererChatConversationTabExtrasStore = browserShellTabExtrasStore,
    private readonly now: () => number = Date.now,
    private readonly makeConversationId: (browserTabId: number) => string = generateConversationId,
    private readonly runtime: RendererChatRuntimeMutationService = rendererChatRuntimeService,
    private readonly detachment: {
      managed(): boolean
      execute(input: { tabId: number; conversationId?: string; profileId?: string }): Promise<{ persistenceRootPath: string | null }>
      report(error: unknown): void
    } = {
      managed: isMainOwnedWindow,
      execute: async input => (await import('@renderer/browser-runtime/workspace-detachment-adapter')).detachMainWindowWorkspace(input),
      report: error => console.error('[workspace-detachment] Native detachment rejected', error),
    },
  ) {}

  readonly shouldRestoreRuntime = (conversationId: string): boolean => {
    const current = this.state.getSnapshot().runtimeByConversationId[conversationId]
    return !current?.model || conversationRuntimePersistence.has(current)
  }

  readonly createConversationWithId = (
    request: EnsureConversationRequest & { conversationId: string },
  ): ActiveConversationIdentity => this.createConversationWithIdForBinding(request)

  readonly createConversation = (
    request: EnsureConversationRequest,
  ): ActiveConversationIdentity => this.createConversationWithId({
    ...request,
    conversationId: this.makeConversationId(request.browserTabId),
  })

  readonly clearPendingSeedForBrowserTab = (browserTabId: number): boolean => (
    this.state.setState((previous) => ({
      ...previous,
      ...pendingSeedMaps(previous, browserTabId, { prompt: null }),
    }))
  )

  readonly setPendingSeedForBrowserTab = (
    browserTabId: number,
    seedPrompt: string | null | undefined,
    mentionContexts: MentionContextDescriptor[] = [],
    htmlContent?: string,
    imageAttachments: ChatAttachment[] = [],
  ): boolean => {
    const normalizedSeed = seedPrompt?.trim() || null
    const normalizedHtmlContent = htmlContent?.trim() || undefined
    return this.state.setState((previous) => ({
      ...previous,
      ...pendingSeedMaps(previous, browserTabId, normalizedSeed
        ? {
            prompt: normalizedSeed,
            mentionContexts,
            htmlContent: normalizedHtmlContent,
            imageAttachments,
          }
        : { prompt: null }),
    }))
  }

  readonly setActiveBrowserTabId = (browserTabId: number | null): boolean => (
    this.state.setState((previous) => previous.activeBrowserTabId === browserTabId
      ? previous
      : { ...previous, activeBrowserTabId: browserTabId })
  )

  readonly setActiveBrowserViewContext = (
    context: BrowserShellBrowserViewContext | null,
  ): boolean => this.state.setState((previous) => (
    browserViewContextsEqual(previous.activeBrowserViewContext, context)
      ? previous
      : { ...previous, activeBrowserViewContext: context }
  ))

  readonly setActiveBrowserTabContext = (request: EnsureConversationRequest): boolean => {
    const now = this.now()
    const currentState = this.currentState()
    const storeExtras = this.tabExtras.getExtras(request.browserTabId)
    const existingExtras = storeExtras ?? currentState.tabExtrasById[request.browserTabId]
    const rawProject = request.projectPath?.trim()
      ? createProjectRecord(request.projectPath, request.projectLabel, now)
      : null
    const project = rawProject
      ? createProjectRecord(
          rawProject.rootPath,
          request.projectLabel ?? currentState.projectsById[rawProject.id]?.label,
          now,
          currentState.projectsById[rawProject.id],
        )
      : null
    const projectExtrasPatch: Partial<BrowserShellTabExtras> = request.projectPath === undefined
      ? {
          projectPath: existingExtras?.projectPath,
          projectLabel: request.projectLabel ?? existingExtras?.projectLabel,
          workspaceKind: existingExtras?.workspaceKind,
          workspaceId: existingExtras?.workspaceId,
          sourceProjectPath: existingExtras?.sourceProjectPath,
        }
      : projectWorkspaceTabExtras(project)
    const extrasPatch: Partial<BrowserShellTabExtras> = {
      profileId: request.profileId ?? existingExtras?.profileId,
      ...projectExtrasPatch,
      browsingSessionId: request.browsingSessionId ?? existingExtras?.browsingSessionId,
      persistenceRootPath: request.persistenceRootPath ?? existingExtras?.persistenceRootPath,
    }
    const nextStoreExtras = { ...storeExtras, ...extrasPatch }
    if (!tabExtrasSyncFieldsEqual(storeExtras, nextStoreExtras)) {
      this.tabExtras.updateExtras(request.browserTabId, extrasPatch)
    }
    return this.state.setState((previous) => {
      const currentExtras = previous.tabExtrasById[request.browserTabId]
      const nextExtras: BrowserShellTabExtras = { ...currentExtras, ...extrasPatch }
      const projectsById = project
        ? {
            ...previous.projectsById,
            [project.id]: createProjectRecord(
              project.rootPath,
              project.label,
              now,
              previous.projectsById[project.id],
              {
                kind: project.kind,
                workspaceId: project.workspaceId,
                sourceProjectPath: project.sourceProjectPath,
              },
            ),
          }
        : previous.projectsById
      const projectsChanged = projectsById !== previous.projectsById
      const extrasChanged = !tabExtrasSyncFieldsEqual(currentExtras, nextExtras)
      const activeChanged = previous.activeBrowserTabId !== request.browserTabId
      if (!projectsChanged && !extrasChanged && !activeChanged) return previous
      return {
        ...previous,
        projectsById,
        activeBrowserTabId: request.browserTabId,
        tabExtrasById: extrasChanged
          ? { ...previous.tabExtrasById, [request.browserTabId]: nextExtras }
          : previous.tabExtrasById,
      }
    })
  }

  readonly syncBrowserTabs = (tabs: BrowserShellHostBrowserTab[]): boolean => (
    this.state.setState((previous) => browserTabsEqual(previous.browserTabs, tabs)
      ? previous
      : { ...previous, browserTabs: tabs })
  )

  readonly getBrowserTabExtras = (browserTabId: number): BrowserShellTabExtras | undefined => (
    this.tabExtras.getExtras(browserTabId)
      ?? this.currentState().tabExtrasById[browserTabId]
  )

  readonly updateBrowserTabExtras = (
    browserTabId: number,
    extras: Partial<BrowserShellTabExtras>,
  ): boolean => {
    const now = this.now()
    const project = extras.projectPath?.trim()
      ? createProjectRecord(extras.projectPath, extras.projectLabel, now, undefined, {
          kind: extras.workspaceKind,
          workspaceId: extras.workspaceId,
          sourceProjectPath: extras.sourceProjectPath,
        })
      : null
    this.tabExtras.updateExtras(browserTabId, extras)
    return this.state.setState((previous) => ({
      ...previous,
      projectsById: project
        ? {
            ...previous.projectsById,
            [project.id]: createProjectRecord(
              project.rootPath,
              project.label,
              now,
              previous.projectsById[project.id],
              {
                kind: extras.workspaceKind,
                workspaceId: extras.workspaceId,
                sourceProjectPath: extras.sourceProjectPath,
              },
            ),
          }
        : previous.projectsById,
      tabExtrasById: {
        ...previous.tabExtrasById,
        [browserTabId]: { ...previous.tabExtrasById[browserTabId], ...extras },
      },
    }))
  }

  readonly migrateActiveConversationToScope = (
    browserTabId: number,
    sourceScopeId: string,
    targetScopeId: string,
  ): boolean => {
    const currentState = this.currentState()
    const conversationId = currentState.activeConversationIdByBrowserTabId[browserTabId]
    const conversation = currentState.conversationsByScopeId[sourceScopeId]?.find(
      (candidate) => candidate.id === conversationId,
    )
    if (!conversation) return false
    return this.state.setState((previous) => {
      const targetProjectPath = projectPathFromScopeId(targetScopeId)
      const project = targetProjectPath
        ? upsertProjectRecord(
            previous.projectsById,
            targetProjectPath,
            previous.tabExtrasById[browserTabId]?.projectLabel,
            this.now(),
          )
        : null
      const projectsById = project
        ? { ...previous.projectsById, [project.id]: project }
        : previous.projectsById
      const scratchRootPath = project
        ? undefined
        : persistenceRootForConversation(
            conversation,
            null,
            previous.tabExtrasById[browserTabId]?.persistenceRootPath,
          ) ?? scratchPersistenceRootForConversation(conversation.id, {
            profileId: previous.tabExtrasById[browserTabId]?.profileId,
            browsingSessionId: previous.tabExtrasById[browserTabId]?.browsingSessionId,
          })
      const nextConversation = project
        ? withProjectWorkspace(conversation, project)
        : withScratchWorkspace(conversation, { persistenceRootPath: scratchRootPath })
      return {
        ...previous,
        projectsById,
        conversationsByScopeId: {
          ...previous.conversationsByScopeId,
          [sourceScopeId]: (previous.conversationsByScopeId[sourceScopeId] ?? []).filter(
            (candidate) => candidate.id !== conversation.id,
          ),
          [targetScopeId]: dedupeConversations([
            nextConversation,
            ...(previous.conversationsByScopeId[targetScopeId] ?? []),
          ]),
        },
      }
    })
  }

  readonly detachProjectFromBrowserTab = (browserTabId: number): boolean | Promise<boolean> => {
    const state = this.currentState()
    const extras = this.getBrowserTabExtras(browserTabId)
    const managed = this.detachment.managed()
    const sourceScopeId = getBrowserShellConversationScopeId({
      browserTabId,
      profileId: extras?.profileId,
      projectPath: extras?.projectPath,
      browsingSessionId: extras?.browsingSessionId,
    })
    const targetScopeId = getBrowserShellConversationScopeId({
      browserTabId,
      profileId: extras?.profileId,
      browsingSessionId: extras?.browsingSessionId,
    })
    const conversationId = state.activeConversationIdByBrowserTabId[browserTabId]
      ?? extras?.activeConversationId
    const originalScopeId = managed && conversationId
      ? findConversationById(state, conversationId, sourceScopeId)?.scopeId ?? sourceScopeId : sourceScopeId
    const persistenceRootPath = conversationId
      ? scratchPersistenceRootForConversation(conversationId, {
          profileId: extras?.profileId,
          browsingSessionId: extras?.browsingSessionId,
        })
      : extras?.persistenceRootPath
    const commit = (root = persistenceRootPath) => {
      const currentExtras = this.getBrowserTabExtras(browserTabId)
      const currentConversation = this.currentState().activeConversationIdByBrowserTabId[browserTabId]
        ?? currentExtras?.activeConversationId
      // A later application binding wins while native delivery is in flight.
      if (currentConversation !== conversationId || extras?.profileId && currentExtras?.profileId !== extras.profileId
        || currentExtras?.projectPath
        && currentExtras.projectPath !== extras?.projectPath) return false
      this.updateBrowserTabExtras(browserTabId, {
        projectPath: undefined, projectLabel: undefined, persistenceRootPath: root,
        workspaceKind: undefined, workspaceId: undefined, sourceProjectPath: undefined,
        worktreeStatus: undefined, worktreeError: undefined, worktreeRetrying: undefined,
      })
      this.migrateActiveConversationToScope(browserTabId, originalScopeId, targetScopeId)
      if (conversationId) this.runtime.setRuntimeSelection(conversationId, { agentExecutionMode: 'no-project-browsing' })
      return true
    }
    if (!managed) return commit()
    return (async () => {
      try {
        const receipt = await this.detachment.execute({ tabId: browserTabId,
          ...(conversationId ? { conversationId } : {}), ...(extras?.profileId ? { profileId: extras.profileId } : {}) })
        return commit(receipt.persistenceRootPath ?? undefined)
      } catch (error) { this.detachment.report(error); return false }
    })()
  }

  readonly getSelectedConversationForTab = (
    request: EnsureConversationRequest,
  ): ActiveConversationIdentity | null => {
    const currentState = this.currentState()
    const extras = this.getBrowserTabExtras(request.browserTabId)
    const scopeId = getBrowserShellConversationScopeId({
      ...request,
      profileId: request.profileId ?? extras?.profileId,
      projectPath: request.projectPath ?? extras?.projectPath,
      browsingSessionId: request.browsingSessionId ?? extras?.browsingSessionId,
    })
    const conversationId = currentState.activeConversationIdByBrowserTabId[request.browserTabId]
      ?? extras?.activeConversationId
    if (!conversationId) return null
    const found = findConversationById(currentState, conversationId, scopeId)
    return found
      ? { browserTabId: request.browserTabId, scopeId: found.scopeId, conversation: found.conversation }
      : null
  }

  readonly findConversationForTab = (
    request: EnsureConversationRequest & { conversationId: string },
  ): ActiveConversationIdentity | null => findConversationForTabSelector(
    this.currentState(),
    request,
    this.getBrowserTabExtras(request.browserTabId),
  )

  readonly openConversationForSurface = (
    request: EnsureConversationRequest & { conversationId?: string },
  ): ActiveConversationIdentity => {
    if (request.conversationId) {
      const selectionRequest = { ...request, conversationId: request.conversationId }
      return this.selectConversationForTab(selectionRequest) ?? this.createConversationWithId(selectionRequest)
    }
    return this.getSelectedConversationForTab(request) ?? this.createConversation(request)
  }

  readonly removeBrowserTab = (browserTabId: number): boolean => {
    this.tabExtras.removeExtras(browserTabId)
    return this.state.setState((previous) => {
      const { [browserTabId]: _removed, ...activeConversationIdByBrowserTabId } =
        previous.activeConversationIdByBrowserTabId
      const { [browserTabId]: _removedExtras, ...tabExtrasById } = previous.tabExtrasById
      const activeBrowserViewContext = previous.activeBrowserViewContext
        ? (() => {
            const visibleBrowserTabIds = previous.activeBrowserViewContext.visibleBrowserTabIds
              .filter((tabId) => tabId !== browserTabId)
            if (visibleBrowserTabIds.length === 0) return null
            return {
              ...previous.activeBrowserViewContext,
              focusedBrowserTabId: previous.activeBrowserViewContext.focusedBrowserTabId === browserTabId
                ? visibleBrowserTabIds[0] ?? null
                : previous.activeBrowserViewContext.focusedBrowserTabId ?? null,
              visibleBrowserTabIds,
            }
          })()
        : null
      return {
        ...previous,
        activeConversationIdByBrowserTabId,
        tabExtrasById,
        ...removePendingSeedMaps(previous, browserTabId),
        activeBrowserTabId: previous.activeBrowserTabId === browserTabId
          ? null
          : previous.activeBrowserTabId,
        activeBrowserViewContext,
      }
    })
  }

  readonly selectConversationForTab = (
    request: EnsureConversationRequest & { conversationId: string },
  ): ActiveConversationIdentity | null => {
    const currentState = this.currentState()
    const extras = this.tabExtras.getExtras(request.browserTabId)
      ?? currentState.tabExtrasById[request.browserTabId]
    const scopeId = getBrowserShellConversationScopeId({
      ...request,
      profileId: request.profileId ?? extras?.profileId,
      projectPath: request.projectPath ?? extras?.projectPath,
      browsingSessionId: request.browsingSessionId ?? extras?.browsingSessionId,
    })
    const found = findConversationById(currentState, request.conversationId, scopeId)
    if (!found) return null
    const project = getProjectForConversation(found.conversation, currentState.projectsById)
    const persistenceRootPath = persistenceRootForConversation(
      found.conversation,
      project,
      request.persistenceRootPath ?? extras?.persistenceRootPath,
    )
    const extrasPatch: Partial<BrowserShellTabExtras> = {
      activeConversationId: found.conversation.id,
      ...projectWorkspaceTabExtras(project),
      persistenceRootPath,
    }
    this.tabExtras.updateExtras(request.browserTabId, extrasPatch)
    this.state.setState((previous) => ({
      ...previous,
      activeBrowserTabId: request.browserTabId,
      activeConversationIdByBrowserTabId: {
        ...previous.activeConversationIdByBrowserTabId,
        [request.browserTabId]: found.conversation.id,
      },
      tabExtrasById: {
        ...previous.tabExtrasById,
        [request.browserTabId]: {
          ...previous.tabExtrasById[request.browserTabId],
          ...extrasPatch,
        },
      },
    }))
    return { browserTabId: request.browserTabId, scopeId: found.scopeId, conversation: found.conversation }
  }

  /** Rebind a restored URL from durable history without creating a new chat.
   * The caller fences document changes before any renderer state is mutated.
   */
  readonly recoverConversationForTab = async (
    request: EnsureConversationRequest & { conversationId: string },
    isCurrent: () => boolean,
    lookup: (conversationId: string) => Promise<BrowserShellChatConversationIndexEntry | null> =
      conversationId => window.browserShell.lookupChatConversation({ conversationId }),
  ): Promise<ActiveConversationIdentity | null> => {
    const mayRestoreRuntime = this.shouldRestoreRuntime(request.conversationId)
    const runtimeBeforeLookup = this.state.getSnapshot().runtimeByConversationId[request.conversationId]
    const entry = await lookup(request.conversationId)
    if (!isCurrent()) return null
    const runtimeUnchanged = runtimeBeforeLookup === this.state.getSnapshot().runtimeByConversationId[request.conversationId]
    return this.restoreConversationFromIndex(request, entry, mayRestoreRuntime && runtimeUnchanged)
  }

  private restoreConversationFromIndex(
    request: EnsureConversationRequest & { conversationId: string },
    entry: BrowserShellChatConversationIndexEntry | null,
    restoreRuntime: boolean,
  ): ActiveConversationIdentity | null {
    const existing = this.findConversationForTab(request)
    const selectExisting = () => existing ? this.selectConversationForTab(request) : null
    if (!entry || entry.conversationId !== request.conversationId) return selectExisting()
    const profileId = request.profileId ?? this.getBrowserTabExtras(request.browserTabId)?.profileId
    const unavailable = this.state.getSnapshot().unavailableConversationsById
    const restoringUnavailable = !existing && Object.hasOwn(unavailable ?? {}, request.conversationId)
    if (restoringUnavailable && (!profileId || entry.sessionId !== entry.conversationId
      || (!entry.profileId && !entry.scopeId.startsWith(`no-project:${profileId}:`))
      || entry.scopeId.startsWith('no-project:') && !entry.scopeId.startsWith(`no-project:${profileId}:`))) return null
    if (entry.profileId && entry.profileId !== profileId) return selectExisting()
    if (!entry.profileId && entry.scopeId.startsWith('no-project:')
      && !entry.scopeId.startsWith(`no-project:${profileId}:`)) return selectExisting()
    const projectPath = entry.projectPath?.trim() || projectPathFromScopeId(entry.scopeId)
    const project = entry.workspaceKind === 'project' && projectPath
      ? createProjectRecord(projectPath, entry.projectLabel, entry.lastUsedAt) : null
    const base: BrowserShellChatConversation = {
      id: entry.conversationId, label: entry.label, labelSource: 'seed',
      createdAt: entry.createdAt, lastUsedAt: entry.lastUsedAt, lastMessageAt: entry.lastMessageAt,
      ...(restoringUnavailable && unavailable?.[entry.conversationId][0]?.conversation.inputState
        ? { inputState: unavailable[entry.conversationId][0].conversation.inputState } : {}),
    }
    const conversation = project ? withProjectWorkspace(base, project)
      : restoringUnavailable && entry.workspaceKind !== 'scratch' ? base
        : withScratchWorkspace(base, { persistenceRootPath: entry.persistenceRootPath })
    this.state.setState(previous => {
      const currentRuntime = previous.runtimeByConversationId[conversation.id]
      const runtime = restoreRuntime
        ? entry.runtime ?? (!currentRuntime?.model ? entry.lastTurnRuntime : undefined)
        : undefined
      if (existing && !runtime) return previous
      let selection: Partial<BrowserShellRuntimeSelection> | undefined
      if (runtime) {
        const { provider: _provider, model: _model, credentialSource: _credentialSource,
          intelligenceLevel: _level, speed: _speed, ...local } = currentRuntime ?? {}
        selection = { ...local, ...runtime.selection }
        conversationRuntimePersistence.set(selection, 'cached')
      }
      const next: BrowserShellChatHostState = {
        ...previous,
        ...(runtime && selection ? {
          runtimeByConversationId: {
            ...previous.runtimeByConversationId,
            [conversation.id]: selection,
          },
          runtimeStatusByConversationId: {
            ...previous.runtimeStatusByConversationId, [conversation.id]: runtime.status,
          },
          runtimeSelectionRevision: previous.runtimeSelectionRevision + 1,
        } : {}),
        ...(!existing ? {
          projectsById: project && !previous.projectsById[project.id]
            ? { ...previous.projectsById, [project.id]: project } : previous.projectsById,
          conversationsByScopeId: {
            ...previous.conversationsByScopeId,
            [entry.scopeId]: [...(previous.conversationsByScopeId[entry.scopeId] ?? []), conversation],
          },
        } : {}),
      }
      if (restoringUnavailable && profileId) {
        // A fresh authorized read is observational, not permission to replay a
        // rename or root from the old lifetime. Mark only this imported record;
        // unrelated local edits retain their existing write authority.
        const actual = buildChatConversationIndexEntries(next, next.tabExtrasById).find(value => value.conversationId === entry.conversationId)
        if (!actual || actual.scopeId !== entry.scopeId || actual.persistenceRootPath !== entry.persistenceRootPath
          || actual.workspaceKind !== entry.workspaceKind || actual.projectId !== entry.projectId || actual.projectPath !== entry.projectPath) return previous
        const retained = previous.unavailableConversationsById?.[entry.conversationId] ?? []
        next.unavailableConversationsById = { ...previous.unavailableConversationsById }
        if (retained.length <= 1) delete next.unavailableConversationsById[entry.conversationId]
        else next.unavailableConversationsById[entry.conversationId] = retained.slice(1)
        markImportedChatMetadata(next, profileId, [actual])
      }
      return next
    })
    if (existing) return this.selectConversationForTab(request)
    // Keep the durable scope, which may contain the original tab ID. Recomputing
    // it from this restored tab would load a different, empty SQLite session.
    return this.selectConversationForTab({ ...request, persistenceRootPath: entry.persistenceRootPath })
  }

  readonly setConversationFaviconStatus = (
    conversationId: string,
    status: BrowserTabFaviconStatus | null | undefined,
  ): boolean => this.state.setState((previous) => {
    const currentStatus = previous.conversationFaviconStatusById[conversationId] ?? null
    const nextStatus = status ?? null
    if (currentStatus === nextStatus) return previous
    if (!nextStatus) {
      const { [conversationId]: _removed, ...rest } = previous.conversationFaviconStatusById
      return { ...previous, conversationFaviconStatusById: rest }
    }
    return {
      ...previous,
      conversationFaviconStatusById: {
        ...previous.conversationFaviconStatusById,
        [conversationId]: nextStatus,
      },
    }
  })

  readonly setConversationHoverPreviewText = (
    conversationId: string,
    previewText: string | null | undefined,
  ): boolean => this.state.setState((previous) => {
    const currentPreviewText = previous.conversationHoverPreviewTextById[conversationId]?.trim() || null
    const nextPreviewText = previewText?.trim() || null
    if (currentPreviewText === nextPreviewText) return previous
    if (!nextPreviewText) {
      const { [conversationId]: _removed, ...rest } = previous.conversationHoverPreviewTextById
      return { ...previous, conversationHoverPreviewTextById: rest }
    }
    return {
      ...previous,
      conversationHoverPreviewTextById: {
        ...previous.conversationHoverPreviewTextById,
        [conversationId]: nextPreviewText,
      },
    }
  })

  readonly updateConversationLabel = (
    scopeId: string,
    conversationId: string,
    label: string,
    options: BrowserShellChatConversationLabelUpdateOptions = {},
  ): boolean => {
    const normalizedLabel = normalizeConversationLabel(label)
    if (!normalizedLabel) return false
    return this.state.setState((previous) => {
      let changed = false
      const patch = (conversation: BrowserShellChatConversation): BrowserShellChatConversation => {
        if (conversation.id !== conversationId) return conversation
        const next = patchConversationLabel(conversation, normalizedLabel, options)
        if (next !== conversation) changed = true
        return next
      }
      const conversations = (previous.conversationsByScopeId[scopeId] ?? []).map(patch)
      const history = (previous.conversationHistoryByScopeId[scopeId] ?? []).map(patch)
      if (!changed) return previous
      return {
        ...previous,
        conversationsByScopeId: {
          ...previous.conversationsByScopeId,
          [scopeId]: conversations,
        },
        conversationHistoryByScopeId: {
          ...previous.conversationHistoryByScopeId,
          [scopeId]: history,
        },
      }
    })
  }

  readonly markConversationMessageActivity = (
    scopeId: string,
    conversationId: string,
    timestamp = this.now(),
  ): boolean => this.state.setState((previous) => {
    let changed = false
    const mark = (conversation: BrowserShellChatConversation): BrowserShellChatConversation => {
      if (conversation.id !== conversationId) return conversation
      const lastUsedAt = Math.max(conversation.lastUsedAt, timestamp)
      if (conversation.lastMessageAt === timestamp && conversation.lastUsedAt === lastUsedAt) {
        return conversation
      }
      changed = true
      return { ...conversation, lastMessageAt: timestamp, lastUsedAt }
    }
    const conversations = (previous.conversationsByScopeId[scopeId] ?? []).map(mark)
    const history = (previous.conversationHistoryByScopeId[scopeId] ?? []).map(mark)
    if (!changed) return previous
    return {
      ...previous,
      conversationsByScopeId: {
        ...previous.conversationsByScopeId,
        [scopeId]: conversations,
      },
      conversationHistoryByScopeId: {
        ...previous.conversationHistoryByScopeId,
        [scopeId]: history,
      },
    }
  })

  readonly updateConversationInputState = (
    scopeId: string,
    conversationId: string,
    inputState: Partial<NonNullable<BrowserShellChatConversation['inputState']>>,
  ): boolean => {
    const hasInputValue = typeof inputState.inputValue === 'string'
    const hasInputHtmlValue = Object.prototype.hasOwnProperty.call(inputState, 'inputHtmlValue')
    if (!hasInputValue && !hasInputHtmlValue) return false
    return this.state.setState((previous) => {
      let changed = false
      const patch = (conversation: BrowserShellChatConversation): BrowserShellChatConversation => {
        if (conversation.id !== conversationId) return conversation
        const current = conversation.inputState
        const next = {
          inputValue: hasInputValue ? inputState.inputValue ?? '' : current?.inputValue ?? '',
          ...(hasInputHtmlValue
            ? inputState.inputHtmlValue
              ? { inputHtmlValue: inputState.inputHtmlValue }
              : {}
            : current?.inputHtmlValue
              ? { inputHtmlValue: current.inputHtmlValue }
              : {}),
        }
        if (
          current?.inputValue === next.inputValue &&
          (current?.inputHtmlValue ?? undefined) === (next.inputHtmlValue ?? undefined)
        ) return conversation
        changed = true
        return { ...conversation, inputState: next }
      }
      const conversations = (previous.conversationsByScopeId[scopeId] ?? []).map(patch)
      if (!changed) return previous
      return {
        ...previous,
        conversationsByScopeId: {
          ...previous.conversationsByScopeId,
          [scopeId]: conversations,
        },
      }
    })
  }

  private createConversationWithIdForBinding(
    request: EnsureConversationRequest & { conversationId: string },
  ): ActiveConversationIdentity {
    const binding = chatPageSurfaceBinding(request.browserTabId, request.conversationId)
    const scopeId = getBrowserShellConversationScopeId(request)
    const now = this.now()
    const currentState = this.currentState()
    if (Object.hasOwn(currentState.unavailableConversationsById ?? {}, request.conversationId)
      && !findConversationById(currentState, request.conversationId)) {
      throw new Error('This conversation is unavailable; an authorized durable read is required before reopening it.')
    }
    const existingExtras = this.tabExtras.getExtras(request.browserTabId)
      ?? currentState.tabExtrasById[request.browserTabId]
    const rawRequestProject = request.projectPath?.trim()
      ? createProjectRecord(request.projectPath, request.projectLabel, now)
      : null
    // Only matching extras may supply identity. A moved tab can still carry
    // the previous workspace's metadata while the new group owns the cwd.
    const matchingExtras = rawRequestProject && existingExtras?.projectPath &&
      createProjectRecord(existingExtras.projectPath, null, now).id === rawRequestProject.id
        ? existingExtras : undefined
    const requestProject = rawRequestProject
      ? createProjectRecord(
          rawRequestProject.rootPath,
          request.projectLabel ?? currentState.projectsById[rawRequestProject.id]?.label,
          now,
          currentState.projectsById[rawRequestProject.id],
          {
            kind: request.workspaceKind ?? matchingExtras?.workspaceKind,
            workspaceId: request.workspaceId ?? matchingExtras?.workspaceId,
            sourceProjectPath: request.sourceProjectPath ?? matchingExtras?.sourceProjectPath,
          },
        )
      : null
    const existingConversationForRequest =
      currentState.conversationsByScopeId[scopeId]?.find(
        (candidate) => candidate.id === request.conversationId,
      ) ?? currentState.conversationHistoryByScopeId[scopeId]?.find(
        (candidate) => candidate.id === request.conversationId,
      )
    const scratchRootPath = requestProject
      ? undefined
      : persistenceRootForConversation(
          existingConversationForRequest,
          null,
          request.persistenceRootPath ?? existingExtras?.persistenceRootPath,
        ) ?? (existingConversationForRequest
          ? undefined
          : scratchPersistenceRootForRequest(
              request.conversationId,
              request,
              existingExtras,
            ))
    const requestLabel = normalizeConversationLabel(request.label ?? '')
    const baseConversation: BrowserShellChatConversation = {
      id: request.conversationId,
      label: requestLabel || DEFAULT_CHAT_CHROME_TITLE,
      labelSource: requestLabel ? 'seed' : 'default',
      createdAt: now,
      lastUsedAt: now,
    }
    const nextConversation = requestProject
      ? withProjectWorkspace(baseConversation, requestProject)
      : withScratchWorkspace(baseConversation, { persistenceRootPath: scratchRootPath })
    const tabPersistenceRootPath = requestProject?.rootPath ?? scratchRootPath
    if (binding) {
      this.tabExtras.updateExtras(binding.browserTabId, {
        activeConversationId: binding.conversationId,
        profileId: request.profileId ?? existingExtras?.profileId,
        ...projectWorkspaceTabExtras(requestProject),
        browsingSessionId: request.browsingSessionId ?? existingExtras?.browsingSessionId,
        persistenceRootPath: tabPersistenceRootPath,
      })
    }

    this.state.setState((previous) => {
      const projectsById = requestProject
        ? {
            ...previous.projectsById,
            [requestProject.id]: createProjectRecord(
              requestProject.rootPath,
              requestProject.label,
              now,
              previous.projectsById[requestProject.id],
              {
                kind: requestProject.kind,
                workspaceId: requestProject.workspaceId,
                sourceProjectPath: requestProject.sourceProjectPath,
              },
            ),
          }
        : previous.projectsById
      const previousConversations = previous.conversationsByScopeId[scopeId] ?? []
      const previousHistory = previous.conversationHistoryByScopeId[scopeId] ?? []
      const existingConversation = previousConversations.find(
        (candidate) => candidate.id === nextConversation.id,
      ) ?? previousHistory.find((candidate) => candidate.id === nextConversation.id)
      const mergedConversation = existingConversation
        ? {
            ...existingConversation,
            ...nextConversation,
            label: requestLabel ? nextConversation.label : existingConversation.label,
            labelSource: requestLabel ? nextConversation.labelSource : existingConversation.labelSource,
            createdAt: existingConversation.createdAt,
          }
        : nextConversation
      const project = requestProject ? projectsById[requestProject.id] : null
      const mergedScratchRootPath = project
        ? undefined
        : persistenceRootForConversation(
            existingConversation,
            null,
            request.persistenceRootPath
              ?? this.tabExtras.getExtras(request.browserTabId)?.persistenceRootPath
              ?? previous.tabExtrasById[request.browserTabId]?.persistenceRootPath,
          ) ?? (existingConversation ? undefined : scratchRootPath)
      const conversation = project
        ? withProjectWorkspace(mergedConversation, project)
        : withScratchWorkspace(mergedConversation, {
            persistenceRootPath: mergedScratchRootPath,
          })
      const nextPersistenceRootPath = persistenceRootForConversation(
        conversation,
        project,
        tabPersistenceRootPath,
      )
      const { open, overflow } = splitOpenAndHistory([
        conversation,
        ...previousConversations.filter((candidate) => candidate.id !== conversation.id),
      ])
      const nextHistory = dedupeConversations([
        ...overflow,
        ...previousHistory.filter((candidate) => candidate.id !== conversation.id),
      ])
      // A conversation is seeded once, at birth: from the tab it was started
      // in, else from the last composer pick for its project (or for chats
      // outside projects). Later picks elsewhere never reach it.
      const initialRuntime = !existingConversation && !previous.runtimeByConversationId[nextConversation.id]
        ? existingExtras?.startChatRuntime ?? rendererChatRuntimeService.getNewConversationSeed(project
            ? { projectPath: project.rootPath, sourceProjectPath: project.sourceProjectPath }
            : null) ?? undefined
        : undefined
      const nextState = {
        ...previous,
        ...(initialRuntime ? {
          runtimeByConversationId: { ...previous.runtimeByConversationId, [nextConversation.id]: initialRuntime },
          runtimeSelectionRevision: previous.runtimeSelectionRevision + 1,
        } : {}),
        projectsById,
        conversationsByScopeId: {
          ...previous.conversationsByScopeId,
          [scopeId]: open,
        },
        conversationHistoryByScopeId: {
          ...previous.conversationHistoryByScopeId,
          [scopeId]: nextHistory,
        },
      }

      const liveExtras = this.tabExtras.getExtras(binding.browserTabId)
      return {
        ...nextState,
        activeConversationIdByBrowserTabId: {
          ...previous.activeConversationIdByBrowserTabId,
          [binding.browserTabId]: binding.conversationId,
        },
        tabExtrasById: {
          ...previous.tabExtrasById,
          [binding.browserTabId]: {
            ...previous.tabExtrasById[binding.browserTabId],
            ...liveExtras,
            activeConversationId: binding.conversationId,
            profileId: request.profileId
              ?? liveExtras?.profileId
              ?? previous.tabExtrasById[binding.browserTabId]?.profileId,
            ...projectWorkspaceTabExtras(project),
            browsingSessionId: request.browsingSessionId
              ?? liveExtras?.browsingSessionId
              ?? previous.tabExtrasById[binding.browserTabId]?.browsingSessionId,
            persistenceRootPath: nextPersistenceRootPath,
          },
        },
        activeBrowserTabId: binding.browserTabId,
      }
    })
    return { browserTabId: request.browserTabId, scopeId, conversation: nextConversation }
  }

  private currentState(): BrowserShellChatHostState {
    return {
      ...this.state.getSnapshot(),
      tabExtrasById: this.tabExtras.getSnapshot(),
    }
  }
}

export const rendererChatConversationService = new RendererChatConversationService()
