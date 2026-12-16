import type {
  BrowserShellChatMode,
  BrowserShellRuntimeProvider,
  BrowserShellRuntimeSelection,
} from '@shared/chat/contracts'
import type { BrowserShellAgentAuthStatuses } from '@shared/agent-auth/contracts'
import { permissionModeFromAgentPermissionSetting } from '@shared/chat/agent-permission-settings'
import {
  RUNTIME_DEFAULT_INTELLIGENCE_LEVEL,
  RUNTIME_DEFAULT_SPEED,
} from '@shared/agent-runtime/model-controls'
import { normalizeCodexBridgeRuntimeModelAlias } from '@shared/codex/codex-bridge-runtime'
import {
  DEFAULT_AGENT_RUNTIME_PROVIDER,
  clampRuntimeIntelligenceLevelForRuntimeModel,
  clampPermissionModeForRuntimeProvider,
  clampRuntimeSpeedForRuntimeModel,
  credentialSourceForRuntimeModel,
  defaultModelForProvider,
  enabledProviderForModel,
  isRuntimeProvider,
  providerForRuntimeModel,
  runtimeCatalogForProvider,
  runtimeModelGroupsForModel,
  runtimeModelForProvider,
  runtimeModelOffersCredentialSource,
} from './browser-shell-runtime-provider-data'
import {
  chatLastUsedRuntimeCandidates,
  type ChatLastUsedRuntime,
  type ChatLastUsedRuntimeMemory,
} from '@shared/chat/last-used-runtime'

export type BrowserShellRuntimeSelectionPatch = Partial<BrowserShellRuntimeSelection> | null | undefined

type RuntimeSelectionAuthOptions = {
  agentAuthStatuses?: BrowserShellAgentAuthStatuses | null
}

type InitialRuntimeSelectionOptions = RuntimeSelectionAuthOptions & {
  agentExecutionMode?: BrowserShellRuntimeSelection['agentExecutionMode']
}

export const DEFAULT_BROWSER_SHELL_RUNTIME_SELECTION: BrowserShellRuntimeSelection = {
  provider: DEFAULT_AGENT_RUNTIME_PROVIDER,
  model: defaultModelForProvider(DEFAULT_AGENT_RUNTIME_PROVIDER),
  credentialSource: credentialSourceForRuntimeModel(
    DEFAULT_AGENT_RUNTIME_PROVIDER,
    defaultModelForProvider(DEFAULT_AGENT_RUNTIME_PROVIDER),
  ),
  intelligenceLevel: RUNTIME_DEFAULT_INTELLIGENCE_LEVEL,
  speed: RUNTIME_DEFAULT_SPEED,
  agentExecutionMode: 'no-project-browsing',
  permissionMode: 'default',
  chatMode: 'agent',
}

export function normalizeBrowserShellRuntimeProvider(
  provider?: BrowserShellRuntimeProvider | null,
): BrowserShellRuntimeProvider {
  const candidate = typeof provider === 'string' && provider.trim().length > 0
    ? provider.trim() as BrowserShellRuntimeProvider
    : undefined
  return candidate ?? DEFAULT_BROWSER_SHELL_RUNTIME_SELECTION.provider
}

export function normalizeBrowserShellChatMode(
  mode: BrowserShellChatMode | undefined,
  provider: BrowserShellRuntimeProvider,
): BrowserShellChatMode {
  if (mode !== 'plan') return 'agent'
  return runtimeCatalogForProvider(provider)?.chatModes?.includes('plan') === true ? 'plan' : 'agent'
}

/**
 * Keep a new/inheriting chat on a provider the user can actually run. Auth
 * status is optimistic until the first payload arrives; only an explicit
 * disconnected status triggers a fallback. If no visible runtime provider is
 * connected, preserve the selection so the existing setup UI can explain how
 * to recover instead of inventing an unusable provider.
 */
export function resolveRuntimeSelectionForAgentAuth(
  selection: BrowserShellRuntimeSelection,
  statuses?: BrowserShellAgentAuthStatuses | null,
): BrowserShellRuntimeSelection {
  if (!statuses || statuses[selection.provider]?.connected !== false) return selection

  const connectedProvider = runtimeModelGroupsForModel('')
    .find((group) => statuses[group.provider]?.connected === true)
    ?.provider
  if (!connectedProvider) return selection

  return resolveBrowserShellRuntimeSelection({
    patch: {
      ...selection,
      provider: connectedProvider,
      model: defaultModelForProvider(connectedProvider),
      credentialSource: undefined,
    },
  })
}

/** Hand-declared new-chat defaults (from ~/.radius/settings.toml), pre-validation. */
export type DeclaredRuntimeDefaults = {
  model?: string
  credentialSource?: string
  intelligenceLevel?: string
  speed?: string
  /** Shared permission policy (`[chat] permissions`). */
  permissions?: string
}

/** Where a new chat lives, for choosing which remembered pick seeds it. */
export type NewChatRuntimeScope = { projectPath?: string | null; sourceProjectPath?: string | null }

/**
 * The defaults a new chat starts from: the hand-declared defaults with the
 * user's last composer pick laid over them.
 *
 * Remembered picks are tried most specific first (see
 * `chatLastUsedRuntimeCandidates`). A pick is used only while a registered
 * provider's current catalog still offers its model, whichever provider that
 * is; otherwise the next pick, and finally the declared default, applies.
 * Effort and speed are clamped to the model later by
 * `resolveInitialRuntimeSelection`, and a signed-out provider falls back
 * there too, so a pick made on one provider can never produce a selection
 * another provider cannot run.
 */
export function newChatRuntimeDefaults<T extends DeclaredRuntimeDefaults>(
  declared: T | null | undefined,
  lastUsed: readonly ChatLastUsedRuntime[],
): T | null {
  for (const pick of lastUsed) {
    if (!enabledProviderForModel(pick.model)) continue
    const { credentialSource: _declaredCredentialSource, ...declaredRest } = (declared ?? {}) as DeclaredRuntimeDefaults
    return {
      ...declaredRest,
      model: pick.model,
      ...(pick.credentialSource ? { credentialSource: pick.credentialSource } : {}),
      // An effort or speed the user never chose stays on the declared value.
      ...(pick.intelligenceLevel ? { intelligenceLevel: pick.intelligenceLevel } : {}),
      ...(pick.speed ? { speed: pick.speed } : {}),
    } as T
  }
  return declared ?? null
}

export function newChatRuntimeDefaultsFromSettings<T extends DeclaredRuntimeDefaults>(
  settings: {
    declaredChatDefaults: T | null
    chatLastUsedRuntime?: ChatLastUsedRuntimeMemory | null
  },
  scope?: NewChatRuntimeScope | null,
): T | null {
  return newChatRuntimeDefaults(
    settings.declaredChatDefaults,
    chatLastUsedRuntimeCandidates(settings.chatLastUsedRuntime, scope),
  )
}

/**
 * Seed a runtime selection for a new chat from the user's hand-declared
 * defaults, when the declared model still exists in a registered provider's
 * current catalog; otherwise the default provider's catalog default.
 */
export function resolveInitialRuntimeSelection(
  declared?: DeclaredRuntimeDefaults | null,
  options?: InitialRuntimeSelectionOptions,
): BrowserShellRuntimeSelection {
  const declaredProvider = enabledProviderForModel(declared?.model)
  const provider = declaredProvider ?? DEFAULT_AGENT_RUNTIME_PROVIDER
  const model = declaredProvider && declared?.model
    ? runtimeModelForProvider(declaredProvider, declared.model)
    : defaultModelForProvider(provider)
  const credentialSource =
    // A remembered sign-in is kept only while the catalog still offers the
    // model under it; otherwise the catalog's own source for the model wins.
    (runtimeModelOffersCredentialSource(provider, model, declared?.credentialSource)
        ? declared?.credentialSource
        : undefined)
      ?? credentialSourceForRuntimeModel(provider, model) ?? declared?.credentialSource
  return resolveRuntimeSelectionForAgentAuth({
    provider,
    model,
    ...(credentialSource ? { credentialSource } : {}),
    intelligenceLevel: clampRuntimeIntelligenceLevelForRuntimeModel(model, declared?.intelligenceLevel),
    speed: clampRuntimeSpeedForRuntimeModel(model, declared?.speed),
    agentExecutionMode: options?.agentExecutionMode
      ?? DEFAULT_BROWSER_SHELL_RUNTIME_SELECTION.agentExecutionMode,
    permissionMode: permissionModeFromAgentPermissionSetting(declared?.permissions)
      ?? DEFAULT_BROWSER_SHELL_RUNTIME_SELECTION.permissionMode,
    chatMode: DEFAULT_BROWSER_SHELL_RUNTIME_SELECTION.chatMode,
  }, options?.agentAuthStatuses)
}

/**
 * Resolve a conversation's runtime selection from its stored patch plus the
 * declared settings defaults. An inheriting, message-free conversation
 * overlays its local composer choices on the latest declared default. Once
 * the first message scopes the conversation, the stored snapshot resolves
 * independently and later default changes cannot alter it.
 */
export function resolveRuntimeSelectionForConversation(
  patch: BrowserShellRuntimeSelectionPatch,
  declared?: DeclaredRuntimeDefaults | null,
  status: 'inheriting' | 'conversation-scoped' = 'inheriting',
  options?: RuntimeSelectionAuthOptions,
): BrowserShellRuntimeSelection {
  if (status === 'conversation-scoped') {
    return resolveBrowserShellRuntimeSelection({ patch })
  }
  const seeded = resolveInitialRuntimeSelection(declared, options)
  const resolved = patch
    ? resolveBrowserShellRuntimeSelection({ patch: { ...seeded, ...patch } })
    : seeded
  return resolveRuntimeSelectionForAgentAuth(resolved, options?.agentAuthStatuses)
}

export function resolveBrowserShellRuntimeSelection({
  patch,
}: {
  patch?: BrowserShellRuntimeSelectionPatch
} = {}): BrowserShellRuntimeSelection {
  const runtimePatch = patch ?? {}
  const provider = normalizeBrowserShellRuntimeProvider(runtimePatch.provider)
  const pinnedCredentialSource = runtimePatch.credentialSource?.trim()
  const requestedModel = normalizeCodexBridgeRuntimeModelAlias(runtimePatch.model)
  const model = pinnedCredentialSource && requestedModel && providerForRuntimeModel(requestedModel) === provider
    ? requestedModel
    : runtimeModelForProvider(provider, runtimePatch.model)
  const credentialSource = pinnedCredentialSource ?? credentialSourceForRuntimeModel(provider, model)

  return {
    provider,
    model,
    ...(credentialSource ? { credentialSource } : {}),
    intelligenceLevel: clampRuntimeIntelligenceLevelForRuntimeModel(model, runtimePatch.intelligenceLevel),
    speed: clampRuntimeSpeedForRuntimeModel(model, runtimePatch.speed),
    agentExecutionMode: runtimePatch.agentExecutionMode
      ?? DEFAULT_BROWSER_SHELL_RUNTIME_SELECTION.agentExecutionMode,
    permissionMode: runtimePatch.permissionMode
      ?? DEFAULT_BROWSER_SHELL_RUNTIME_SELECTION.permissionMode,
    chatMode: normalizeBrowserShellChatMode(
      runtimePatch.chatMode ?? DEFAULT_BROWSER_SHELL_RUNTIME_SELECTION.chatMode,
      provider,
    ),
    ...(typeof runtimePatch.revision === 'number' ? { revision: runtimePatch.revision } : {}),
  }
}

/**
 * Keep the user's shared permission choice in conversation/UI state, but
 * clamp the copy sent to a provider that cannot honor it. This must stay at
 * the execution boundary: persisting the clamped copy would lose the shared
 * choice after a round trip through a provider such as Cursor.
 */
export function runtimeSelectionForProviderExecution(
  runtime: BrowserShellRuntimeSelection,
): BrowserShellRuntimeSelection {
  const permissionMode = clampPermissionModeForRuntimeProvider(
    runtime.provider,
    runtime.permissionMode ?? DEFAULT_BROWSER_SHELL_RUNTIME_SELECTION.permissionMode ?? 'default',
  )
  return permissionMode === runtime.permissionMode
    ? runtime
    : { ...runtime, permissionMode }
}

export function resolveBrowserShellRuntimeSelectionForModelSelection({
  runtime,
  selection,
}: {
  runtime: BrowserShellRuntimeSelection
  selection?: { model?: string; provider?: string; credentialSource?: string } | null
}): BrowserShellRuntimeSelection {
  if (!selection?.model) return runtime

  const inferredProvider = providerForRuntimeModel(selection.model)
  const nextProvider = selection.provider && isRuntimeProvider(selection.provider)
    ? selection.provider
    : inferredProvider && isRuntimeProvider(inferredProvider)
      ? inferredProvider
      : runtime.provider

  return resolveBrowserShellRuntimeSelection({
    patch: {
      ...runtime,
      provider: nextProvider,
      model: selection.model,
      credentialSource: selection.credentialSource,
      intelligenceLevel: clampRuntimeIntelligenceLevelForRuntimeModel(
        selection.model,
        runtime.intelligenceLevel,
      ),
      speed: clampRuntimeSpeedForRuntimeModel(selection.model, runtime.speed),
    },
  })
}
