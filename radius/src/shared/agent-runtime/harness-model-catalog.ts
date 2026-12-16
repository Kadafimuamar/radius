import type {
  BrowserShellChatMode,
  BrowserShellPermissionMode,
  BrowserShellRuntimeProvider,
} from '../chat/contracts.ts'
import type { BrowserShellChatCapabilities } from '../chat/capabilities.ts'
import { isBrowserShellPermissionMode } from '../chat/agent-permission-settings.ts'
import type { RuntimeIntelligenceLevel } from '../agent-runtime/model-controls.ts'
import {
  normalizeAgentHarnessSlashCommands,
  type AgentHarnessSlashCommand,
} from './harness-slash-commands.ts'

/**
 * Composer fallback levels for harness thinking models that don't declare an
 * explicit `supportedThinkingLevels` list. Shared so the main-process
 * settings pane and the renderer composer always offer the same option set.
 */
export const DEFAULT_AGENT_HARNESS_INTELLIGENCE_LEVELS: readonly RuntimeIntelligenceLevel[] = [
  'off',
  'low',
  'medium',
  'high',
  'xhigh',
]

export const AGENT_HARNESS_MODEL_CATALOG_SCHEMA_VERSION = 3

export type AgentHarnessModelPresentationPolicy = {
  maxPrimaryModels: number
  primaryCanonicalModelIds: readonly string[]
}

/** Display label for a harness thinking/effort level id. */
export function intelligenceLabelForLevel(level: string): string {
  return level === 'xhigh'
    ? 'Extra High'
    : level.slice(0, 1).toUpperCase() + level.slice(1)
}

export type AgentHarnessRuntimeModelOption = {
  /** Radius selection identity. This remains stable for persisted conversations. */
  id: string
  /** Provider-native model value passed to the downstream harness. */
  runtimeModelId?: string
  /** Provider-scoped stable identity used by Radius presentation policy. */
  canonicalModelId?: string
  /** Concrete model identity reported after a provider alias is resolved. */
  resolvedModelId?: string
  /** Provider catalog row identity when it differs from the runtime model value. */
  providerModelId?: string
  /** True when runtimeModelId is a provider alias for resolvedModelId. */
  alias?: boolean
  label: string
  description?: string
  thinking?: boolean
  supportedThinkingLevels?: readonly string[]
  supportsPrioritySpeed?: boolean
  rank?: string
  providerDefault?: boolean
  available?: boolean
  hidden?: boolean
  credentialSource?: string
  disabled?: boolean
  /** The harness's native config owns model, effort, and service-tier defaults. */
  nativeConfigurationDefaults?: boolean
}

export type AgentHarnessRuntimeComposerControls = {
  intelligence?: boolean
  speed?: boolean
}

export type AgentHarnessRuntimeChatCapabilities = Partial<BrowserShellChatCapabilities>

/**
 * Permission-mode support a harness declares on its catalog. Modes listed in
 * `unsupportedModes` render disabled in the composer permission selector —
 * e.g. cursor lists 'ask' because its SDK has no interactive approval
 * round-trip (escalations are denied headlessly, never prompted). The host
 * branches only on this declaration; there are no per-provider special cases.
 */
export type AgentHarnessRuntimePermissionCapabilities = {
  unsupportedModes?: readonly BrowserShellPermissionMode[]
}

export type AgentHarnessRuntimeProviderRuntimeCatalog = {
  schemaVersion?: number
  /** Non-secret identity of the CLI/config context that produced this catalog. */
  cacheFingerprint?: string
  provider: BrowserShellRuntimeProvider
  harnessId?: string
  label: string
  shortLabel: string
  /**
   * Brand mark id the transcript uses for this harness's rows (subagents,
   * questions) — resolved against the shared brand-icon registry in chat-ui,
   * with a generic glyph fallback for ids/providers it doesn't know.
   */
  brand?: string
  /** Credential source used to discover or construct this catalog. */
  credentialSource?: string
  /** Provider-native default reported by discovery. */
  providerDefaultModel?: string
  /** Default read from the active native CLI configuration, when distinct. */
  nativeConfigDefaultModel?: string
  /** Radius-owned model promotion policy; never supplied by provider discovery. */
  presentationPolicy?: AgentHarnessModelPresentationPolicy
  defaultModel: string
  chatModes?: readonly BrowserShellChatMode[]
  composerControls?: AgentHarnessRuntimeComposerControls
  capabilities?: AgentHarnessRuntimeChatCapabilities
  permissions?: AgentHarnessRuntimePermissionCapabilities
  /** Slash commands the harness elevates into the composer `/` popup. */
  commands?: readonly AgentHarnessSlashCommand[]
  models: readonly AgentHarnessRuntimeModelOption[]
}

export type AgentHarnessRuntimeProviderModelCatalog = AgentHarnessRuntimeProviderRuntimeCatalog

export type AgentHarnessRuntimeCatalogsByProvider = Partial<
  Record<BrowserShellRuntimeProvider, AgentHarnessRuntimeProviderRuntimeCatalog>
>

export type AgentHarnessModelCatalogsByProvider = Partial<
  Record<BrowserShellRuntimeProvider, AgentHarnessRuntimeProviderModelCatalog>
>

export type AgentHarnessModelCatalogsByCredentialSource = Record<
  string,
  AgentHarnessRuntimeProviderModelCatalog
>

export type AgentHarnessModelCatalogListInput = {
  preferences?: Record<string, unknown> | null | undefined
  setupLaneId?: string
  /** Main-process decrypted values; ephemeral and never renderer-visible. */
  secretValues?: Record<string, string>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function optionalNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : undefined
}

function optionalStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries = value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim())
  return entries.length > 0 ? entries : undefined
}

function normalizeChatModes(value: unknown): readonly BrowserShellChatMode[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries = value.filter((entry): entry is BrowserShellChatMode =>
    entry === 'agent' || entry === 'plan',
  )
  return entries.length > 0 ? [...new Set(entries)] : undefined
}

function normalizeComposerControls(value: unknown): AgentHarnessRuntimeComposerControls | undefined {
  if (!isRecord(value)) return undefined
  const intelligence = optionalBoolean(value.intelligence)
  const speed = optionalBoolean(value.speed)
  if (intelligence === undefined && speed === undefined) return undefined
  return {
    ...(intelligence !== undefined ? { intelligence } : {}),
    ...(speed !== undefined ? { speed } : {}),
  }
}

function normalizeCapabilities(value: unknown): AgentHarnessRuntimeChatCapabilities | undefined {
  if (!isRecord(value)) return undefined
  const capabilities: AgentHarnessRuntimeChatCapabilities = {}
  for (const key of ['images', 'attachments', 'pdfs', 'mcp', 'skills', 'checkpoints'] as const) {
    const normalized = optionalBoolean(value[key])
    if (normalized !== undefined) capabilities[key] = normalized
  }
  return Object.keys(capabilities).length > 0 ? capabilities : undefined
}

function normalizePermissions(value: unknown): AgentHarnessRuntimePermissionCapabilities | undefined {
  if (!isRecord(value)) return undefined
  const raw = value.unsupportedModes
  if (!Array.isArray(raw)) return undefined
  const unsupportedModes = raw.filter(isBrowserShellPermissionMode)
  return unsupportedModes.length > 0 ? { unsupportedModes: [...new Set(unsupportedModes)] } : undefined
}

function normalizeModelOption(value: unknown): AgentHarnessRuntimeModelOption | null {
  if (!isRecord(value)) return null
  const id = optionalString(value.id)
  const label = optionalString(value.label)
  if (!id || !label) return null
  const runtimeModelId = optionalString(value.runtimeModelId)
  const canonicalModelId = optionalString(value.canonicalModelId)
  const resolvedModelId = optionalString(value.resolvedModelId)
  const providerModelId = optionalString(value.providerModelId)
  const alias = optionalBoolean(value.alias)
  const description = optionalString(value.description)
  const thinking = optionalBoolean(value.thinking)
  const supportedThinkingLevels = optionalStringArray(value.supportedThinkingLevels)
  const supportsPrioritySpeed = optionalBoolean(value.supportsPrioritySpeed)
  const rank = optionalString(value.rank)
  const providerDefault = optionalBoolean(value.providerDefault)
  const available = optionalBoolean(value.available)
  const hidden = optionalBoolean(value.hidden)
  const credentialSource = optionalString(value.credentialSource)
  const disabled = optionalBoolean(value.disabled)
  const nativeConfigurationDefaults = optionalBoolean(value.nativeConfigurationDefaults)

  return {
    id,
    ...(runtimeModelId ? { runtimeModelId } : {}),
    ...(canonicalModelId ? { canonicalModelId } : {}),
    ...(resolvedModelId ? { resolvedModelId } : {}),
    ...(providerModelId ? { providerModelId } : {}),
    ...(alias !== undefined ? { alias } : {}),
    label,
    ...(description ? { description } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(supportedThinkingLevels ? { supportedThinkingLevels } : {}),
    ...(supportsPrioritySpeed !== undefined ? { supportsPrioritySpeed } : {}),
    ...(rank ? { rank } : {}),
    ...(providerDefault !== undefined ? { providerDefault } : {}),
    ...(available !== undefined ? { available } : {}),
    ...(hidden !== undefined ? { hidden } : {}),
    ...(credentialSource ? { credentialSource } : {}),
    ...(disabled !== undefined ? { disabled } : {}),
    ...(nativeConfigurationDefaults !== undefined ? { nativeConfigurationDefaults } : {}),
  }
}

function normalizePresentationPolicy(value: unknown): AgentHarnessModelPresentationPolicy | undefined {
  if (!isRecord(value)) return undefined
  const maxPrimaryModels = optionalNonNegativeInteger(value.maxPrimaryModels)
  const primaryCanonicalModelIds = optionalStringArray(value.primaryCanonicalModelIds)
  if (maxPrimaryModels === undefined || !primaryCanonicalModelIds) return undefined
  return { maxPrimaryModels, primaryCanonicalModelIds }
}

function normalizeCatalog(
  key: string,
  value: unknown,
): AgentHarnessRuntimeProviderRuntimeCatalog | null {
  if (!isRecord(value)) return null
  const schemaVersion = optionalNonNegativeInteger(value.schemaVersion)
  const cacheFingerprint = optionalString(value.cacheFingerprint)
  const provider = optionalString(value.provider) ?? key
  const harnessId = optionalString(value.harnessId)
  const label = optionalString(value.label) ?? provider
  const shortLabel = optionalString(value.shortLabel) ?? label
  const brand = optionalString(value.brand)
  const credentialSource = optionalString(value.credentialSource)
  const providerDefaultModel = optionalString(value.providerDefaultModel)
  const nativeConfigDefaultModel = optionalString(value.nativeConfigDefaultModel)
  const presentationPolicy = normalizePresentationPolicy(value.presentationPolicy)
  const defaultModel = optionalString(value.defaultModel)
  const rawModels = value.models
  if (!defaultModel || !Array.isArray(rawModels)) return null
  const composerControls = normalizeComposerControls(value.composerControls)
  const chatModes = normalizeChatModes(value.chatModes)
  const capabilities = normalizeCapabilities(value.capabilities)
  const permissions = normalizePermissions(value.permissions)
  const commands = normalizeAgentHarnessSlashCommands(value.commands)
  const models = rawModels
    .map(normalizeModelOption)
    .filter((model): model is AgentHarnessRuntimeModelOption => Boolean(model))
  if (models.length === 0) return null

  return {
    ...(schemaVersion !== undefined ? { schemaVersion } : {}),
    ...(cacheFingerprint ? { cacheFingerprint } : {}),
    provider: provider as BrowserShellRuntimeProvider,
    ...(harnessId ? { harnessId } : {}),
    label,
    shortLabel,
    ...(brand ? { brand } : {}),
    ...(credentialSource ? { credentialSource } : {}),
    ...(providerDefaultModel ? { providerDefaultModel } : {}),
    ...(nativeConfigDefaultModel ? { nativeConfigDefaultModel } : {}),
    ...(presentationPolicy ? { presentationPolicy } : {}),
    defaultModel,
    ...(chatModes ? { chatModes } : {}),
    ...(composerControls ? { composerControls } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(permissions ? { permissions } : {}),
    ...(commands ? { commands } : {}),
    models,
  }
}

export function normalizeAgentHarnessRuntimeCatalogs(
  value: unknown,
): AgentHarnessRuntimeCatalogsByProvider {
  if (!isRecord(value)) return {}
  const catalogs: AgentHarnessRuntimeCatalogsByProvider = {}
  for (const [key, rawCatalog] of Object.entries(value)) {
    const catalog = normalizeCatalog(key, rawCatalog)
    if (catalog) catalogs[catalog.provider] = catalog
  }
  return catalogs
}

export function agentHarnessModelCatalogsFromRuntimeCatalogs(
  catalogs: AgentHarnessRuntimeCatalogsByProvider,
): AgentHarnessModelCatalogsByProvider {
  return { ...catalogs }
}

export function normalizeAgentHarnessModelCatalogs(
  value: unknown,
): AgentHarnessModelCatalogsByProvider {
  return agentHarnessModelCatalogsFromRuntimeCatalogs(
    normalizeAgentHarnessRuntimeCatalogs(value),
  )
}

export function agentHarnessModelCatalogCacheScope(provider: string, credentialSource?: string): string {
  return `${provider}:${credentialSource?.trim() || 'default'}`
}

export function agentHarnessModelCatalogCacheKey(
  provider: string,
  credentialSource?: string,
  cacheFingerprint?: string,
): string {
  const fingerprint = cacheFingerprint?.trim() || 'unfingerprinted'
  return `v${AGENT_HARNESS_MODEL_CATALOG_SCHEMA_VERSION}:${agentHarnessModelCatalogCacheScope(provider, credentialSource)}:${fingerprint}`
}

export function agentHarnessModelCatalogCachePrefix(provider: string, credentialSource?: string): string {
  return `v${AGENT_HARNESS_MODEL_CATALOG_SCHEMA_VERSION}:${agentHarnessModelCatalogCacheScope(provider, credentialSource)}:`
}

export function normalizeAgentHarnessModelCatalogsByCredentialSource(
  value: unknown,
): AgentHarnessModelCatalogsByCredentialSource {
  if (!isRecord(value)) return {}
  const catalogs: AgentHarnessModelCatalogsByCredentialSource = {}
  for (const [key, rawCatalog] of Object.entries(value)) {
    const provider = isRecord(rawCatalog) ? optionalString(rawCatalog.provider) : undefined
    const catalog = normalizeCatalog(provider ?? '', rawCatalog)
    if (catalog) catalogs[key] = catalog
  }
  return catalogs
}

export function agentHarnessRuntimeCatalogsFromSettingsPreferences(
  preferences: Record<string, unknown> | null | undefined,
): AgentHarnessRuntimeCatalogsByProvider {
  const runtimeCatalogs = normalizeAgentHarnessRuntimeCatalogs(preferences?.agentHarnessRuntimeCatalogs)
  if (Object.keys(runtimeCatalogs).length > 0) return runtimeCatalogs
  return normalizeAgentHarnessRuntimeCatalogs(preferences?.agentHarnessModelCatalogs)
}

export function agentHarnessModelCatalogsFromSettingsPreferences(
  preferences: Record<string, unknown> | null | undefined,
): AgentHarnessModelCatalogsByProvider {
  return agentHarnessModelCatalogsFromRuntimeCatalogs(
    agentHarnessRuntimeCatalogsFromSettingsPreferences(preferences),
  )
}
