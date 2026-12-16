/**
 * Pure reducer for the small, conversation-keyed slices of
 * `BrowserShellChatHostState` introduced in this diff. Lives in its own
 * module so the dispatch semantics (idempotence, normalization, and the atomic
 * start-of-turn ownership transition) can be unit tested without standing up
 * React. Broader conversation-list mutations still interleave with the
 * `browserShellTabExtrasStore` and remain inline in the provider.
 */

import type { BrowserShellChatHostState } from './browser-shell-chat-host-state'
import { getBrowserShellConversationScopeId } from '@shared/chat/conversation-scope'
import type {
  BrowserShellRuntimeProvider,
  BrowserShellRuntimeSelection,
} from '@shared/chat/contracts'
import type {
  RuntimeIntelligenceLevel,
  RuntimeSpeed,
} from '@shared/agent-runtime/model-controls'
import type { BrowserShellChatConversation } from '../context/chat-conversations-state'
import type { BrowserShellChatTabExtras } from '../context/chat-conversations-state'
import {
  createProjectRecord,
  projectIdForRootPath,
  withProjectWorkspace,
} from '../lib/chat-project-domain'
import type { ProjectTabBindingEvent } from '@renderer/features/tabs/runtime/project-tab-binding-service'
import { normalizeBrowserShellChatMode } from '../runtime/browser-shell-runtime-selection'

/**
 * Runtime-provider helpers needed by the reducer. Injected so the reducer
 * can be unit tested without loading the catalog module (which renders
 * provider icons via JSX and thus pulls React into the test runner).
 */
export interface ChatHostReducerDeps {
  normalizeRuntimeProvider: (
    provider?: BrowserShellRuntimeProvider,
  ) => BrowserShellRuntimeProvider
  defaultModelForProvider: (provider: BrowserShellRuntimeProvider) => string
  defaultIntelligenceLevel: RuntimeIntelligenceLevel
  defaultSpeed: RuntimeSpeed
  credentialSourceForRuntimeModel: (
    provider: BrowserShellRuntimeProvider,
    model?: string | null,
  ) => string | undefined
  normalizeIntelligenceLevel: (level?: string | null, model?: string | null) => RuntimeIntelligenceLevel
  normalizeSpeed: (speed?: string | null, model?: string | null) => RuntimeSpeed
}

function dedupeConversations(
  conversations: readonly BrowserShellChatConversation[],
): BrowserShellChatConversation[] {
  const seen = new Set<string>()
  return conversations.filter((conversation) => {
    if (seen.has(conversation.id)) return false
    seen.add(conversation.id)
    return true
  })
}

/**
 * Temporary React projection for the framework-independent project-tab binding
 * stream. It deliberately changes only tab-page bindings and conversation
 * scope; unrelated tab bindings remain untouched.
 */
export function applyProjectTabBindingEventToChatHostState(
  state: BrowserShellChatHostState,
  event: ProjectTabBindingEvent,
  deps: ChatHostReducerDeps,
  now = Date.now(),
): BrowserShellChatHostState {
  const project = createProjectRecord(
    event.workspace.rootPath,
    event.workspace.label,
    now,
    state.projectsById[projectIdForRootPath(event.workspace.rootPath)],
    {
      kind: event.workspace.kind,
      workspaceId: event.workspace.id,
      sourceProjectPath: event.workspace.sourceProjectPath,
    },
  )
  const workspaceExtras: Partial<BrowserShellChatTabExtras> = {
    projectPath: project.rootPath,
    projectLabel: project.label,
    persistenceRootPath: project.rootPath,
    workspaceKind: event.workspace.kind,
    workspaceId: event.workspace.id,
    sourceProjectPath: event.workspace.sourceProjectPath,
  }
  const tabExtrasById = event.tabIds.reduce<BrowserShellChatHostState['tabExtrasById']>(
    (next, tabId) => ({
      ...next,
      [tabId]: { ...next[tabId], ...workspaceExtras },
    }),
    state.tabExtrasById,
  )
  let nextState: BrowserShellChatHostState = {
    ...state,
    projectsById: { ...state.projectsById, [project.id]: project },
    tabExtrasById,
  }

  if (event.kind !== 'attached') return nextState

  const browserTabId = event.tabIds[0]
  const hasPreviousExtras = Object.prototype.hasOwnProperty.call(
    event.previousExtrasByTabId,
    browserTabId,
  )
  const previousExtras = hasPreviousExtras
    ? event.previousExtrasByTabId[browserTabId]
    : state.tabExtrasById[browserTabId]
  const sourceScopeId = getBrowserShellConversationScopeId({
    browserTabId,
    profileId: previousExtras?.profileId,
    projectPath: previousExtras?.projectPath,
    browsingSessionId: previousExtras?.browsingSessionId,
  })
  const targetScopeId = getBrowserShellConversationScopeId({
    browserTabId,
    projectPath: project.rootPath,
  })
  const conversationId = state.activeConversationIdByBrowserTabId[browserTabId]
  const conversation = state.conversationsByScopeId[sourceScopeId]?.find(
    (candidate) => candidate.id === conversationId,
  )
  if (!conversation) return nextState

  const migratedConversation = withProjectWorkspace(conversation, project)
  const sourceConversations = (state.conversationsByScopeId[sourceScopeId] ?? []).filter(
    (candidate) => candidate.id !== conversation.id,
  )
  const targetConversations = sourceScopeId === targetScopeId
    ? sourceConversations
    : state.conversationsByScopeId[targetScopeId] ?? []
  nextState = {
    ...nextState,
    conversationsByScopeId: {
      ...state.conversationsByScopeId,
      [sourceScopeId]: sourceConversations,
      [targetScopeId]: dedupeConversations([
        migratedConversation,
        ...targetConversations,
      ]),
    },
  }
  return chatHostReducer(nextState, {
    kind: 'setRuntimeSelection',
    conversationId,
    patch: { agentExecutionMode: 'project' },
  }, deps)
}

export function dismissedCurrentTabKey(
  conversationId: string,
  browserTabId?: number | null,
): string {
  return browserTabId == null ? conversationId : `${conversationId}:tab:${browserTabId}`
}

export function isDismissedCurrentTabKeyForConversation(
  key: string,
  conversationId: string,
): boolean {
  return key === conversationId || key.startsWith(`${conversationId}:tab:`)
}

export type ChatHostAction =
  | { kind: 'dismissCurrentTab'; conversationId: string; browserTabId?: number | null }
  | { kind: 'restoreCurrentTab'; conversationId: string; browserTabId?: number | null }
  | {
      kind: 'setDisplayedCurrentTab'
      conversationId: string
      snapshot: { url: string; title: string; tabId?: string; favicon?: string } | null
    }
  | {
      kind: 'setRuntimeSelection'
      conversationId: string
      patch: Partial<BrowserShellRuntimeSelection>
    }
  | {
      kind: 'beginConversationTurn'
      scopeId: string
      conversationId: string
      selection: BrowserShellRuntimeSelection
      timestamp: number
    }

/**
 * Apply a `ChatHostAction` to the current state. Returns the same reference
 * when the action is a no-op (idempotent dismissals, identical snapshots,
 * etc.) so React can skip downstream renders via referential equality.
 */
export function chatHostReducer(
  state: BrowserShellChatHostState,
  action: ChatHostAction,
  deps: ChatHostReducerDeps,
): BrowserShellChatHostState {
  switch (action.kind) {
    case 'dismissCurrentTab': {
      const key = dismissedCurrentTabKey(action.conversationId, action.browserTabId)
      if (state.dismissedCurrentTabByConversationId[key]) return state
      return {
        ...state,
        dismissedCurrentTabByConversationId: {
          ...state.dismissedCurrentTabByConversationId,
          [key]: true,
        },
      }
    }
    case 'restoreCurrentTab': {
      if (action.browserTabId != null) {
        const key = dismissedCurrentTabKey(action.conversationId, action.browserTabId)
        if (!state.dismissedCurrentTabByConversationId[key]) return state
        const { [key]: _removed, ...rest } = state.dismissedCurrentTabByConversationId
        return { ...state, dismissedCurrentTabByConversationId: rest }
      }

      let changed = false
      const rest: Record<string, true> = {}
      for (const [key, value] of Object.entries(state.dismissedCurrentTabByConversationId)) {
        if (isDismissedCurrentTabKeyForConversation(key, action.conversationId)) {
          changed = true
          continue
        }
        rest[key] = value
      }
      if (!changed) return state
      return { ...state, dismissedCurrentTabByConversationId: rest }
    }
    case 'setDisplayedCurrentTab': {
      const current = state.displayedCurrentTabByConversationId[action.conversationId]
      if (action.snapshot === null) {
        if (!current) return state
        const { [action.conversationId]: _removed, ...rest } =
          state.displayedCurrentTabByConversationId
        return { ...state, displayedCurrentTabByConversationId: rest }
      }
      if (
        current
        && current.url === action.snapshot.url
        && current.title === action.snapshot.title
        && (current.tabId ?? undefined) === (action.snapshot.tabId ?? undefined)
        && (current.favicon ?? undefined) === (action.snapshot.favicon ?? undefined)
      ) {
        return state
      }
      return {
        ...state,
        displayedCurrentTabByConversationId: {
          ...state.displayedCurrentTabByConversationId,
          [action.conversationId]: {
            url: action.snapshot.url,
            title: action.snapshot.title,
            ...(action.snapshot.tabId ? { tabId: action.snapshot.tabId } : {}),
            ...(action.snapshot.favicon ? { favicon: action.snapshot.favicon } : {}),
          },
        },
      }
    }
    case 'setRuntimeSelection': {
      const current = state.runtimeByConversationId[action.conversationId] ?? {}
      // A conversation with no harness/model pick (in the patch or stored)
      // must stay truly partial: materializing the fallback provider or the
      // hardcoded effort/speed here would read back as an explicit pick and
      // stop the conversation from tracking the declared settings defaults
      // (~/.radius/settings.toml). Reads clamp against the resolved model, so
      // storing the tweak raw is safe.
      const hasHarnessIdentity = Boolean(
        action.patch.provider ?? current.provider ?? action.patch.model ?? current.model,
      )
      if (!hasHarnessIdentity) {
        const revision = (typeof current.revision === 'number' ? current.revision : 0) + 1
        return {
          ...state,
          runtimeSelectionRevision: (state.runtimeSelectionRevision ?? 0) + 1,
          runtimeByConversationId: {
            ...state.runtimeByConversationId,
            [action.conversationId]: { ...current, ...action.patch, revision },
          },
          runtimeStatusByConversationId: {
            ...state.runtimeStatusByConversationId,
            [action.conversationId]: state.runtimeStatusByConversationId[action.conversationId] ?? 'inheriting',
          },
        }
      }
      const provider = deps.normalizeRuntimeProvider(action.patch.provider ?? current.provider)
      const providerChanged = Boolean(current.provider) && provider !== current.provider
      const model = action.patch.model ?? (providerChanged ? deps.defaultModelForProvider(provider) : current.model)
      const modelForNormalization = model ?? deps.defaultModelForProvider(provider)
      const intelligenceLevel = deps.normalizeIntelligenceLevel(
        action.patch.intelligenceLevel ?? current.intelligenceLevel ?? deps.defaultIntelligenceLevel,
        modelForNormalization,
      )
      const speed = deps.normalizeSpeed(
        action.patch.speed ?? current.speed ?? deps.defaultSpeed,
        modelForNormalization,
      )
      const requestedChatMode = action.patch.chatMode ?? current.chatMode
      const chatMode = normalizeBrowserShellChatMode(requestedChatMode, provider)
      const catalogCredentialSource = deps.credentialSourceForRuntimeModel(provider, modelForNormalization)
      const credentialSource = action.patch.credentialSource
          ?? (providerChanged ? catalogCredentialSource : current.credentialSource ?? catalogCredentialSource)
      const revision = (typeof current.revision === 'number' ? current.revision : 0) + 1
      const merged: Partial<BrowserShellRuntimeSelection> = {
        ...current,
        ...action.patch,
        provider,
        ...(model ? { model } : {}),
        ...(credentialSource ? { credentialSource } : { credentialSource: undefined }),
        intelligenceLevel,
        speed,
        chatMode,
        revision,
      }
      return {
        ...state,
        runtimeSelectionRevision: (state.runtimeSelectionRevision ?? 0) + 1,
        runtimeByConversationId: {
          ...state.runtimeByConversationId,
          [action.conversationId]: merged,
        },
        runtimeStatusByConversationId: {
          ...state.runtimeStatusByConversationId,
          [action.conversationId]: state.runtimeStatusByConversationId[action.conversationId] ?? 'inheriting',
        },
      }
    }
    case 'beginConversationTurn': {
      const markActivity = (conversation: BrowserShellChatConversation) =>
        conversation.id === action.conversationId
          ? {
              ...conversation,
              lastMessageAt: action.timestamp,
              lastUsedAt: Math.max(conversation.lastUsedAt, action.timestamp),
            }
          : conversation
      const isAlreadyScoped =
        state.runtimeStatusByConversationId[action.conversationId] === 'conversation-scoped'
      return {
        ...state,
        conversationsByScopeId: {
          ...state.conversationsByScopeId,
          [action.scopeId]: (state.conversationsByScopeId[action.scopeId] ?? []).map(markActivity),
        },
        conversationHistoryByScopeId: {
          ...state.conversationHistoryByScopeId,
          [action.scopeId]: (state.conversationHistoryByScopeId[action.scopeId] ?? []).map(markActivity),
        },
        ...(isAlreadyScoped
          ? {}
          : {
              runtimeSelectionRevision: (state.runtimeSelectionRevision ?? 0) + 1,
              runtimeByConversationId: {
                ...state.runtimeByConversationId,
                [action.conversationId]: action.selection,
              },
              runtimeStatusByConversationId: {
                ...state.runtimeStatusByConversationId,
                [action.conversationId]: 'conversation-scoped' as const,
              },
            }),
      }
    }
  }
}
