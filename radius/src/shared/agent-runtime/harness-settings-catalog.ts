import type { BrowserShellRuntimeProvider } from '../chat/contracts.ts'
import type { BrowserShellAgentCredentialType } from '../agent-auth/contracts.ts'
import type {
  InferenceProviderId,
  InferenceProviderLogo,
} from '../agent-auth/inference-providers.ts'

export type AgentHarnessSettingsConfigTarget = 'auth-file' | 'models-file' | 'agent-directory'

export type AgentHarnessSettingsField = {
  id: string
  type: 'secret' | 'text'
  label?: string
  placeholder?: string
  saveButtonLabel?: string
}

export type AgentHarnessSettingsSetupLane = {
  id: string
  /** Stable source stamped into each new chat using this lane. */
  credentialSource?: string
  label: string
  description?: string
  logo?: InferenceProviderLogo
  inferenceProvider?: InferenceProviderId
  credentialType?: BrowserShellAgentCredentialType
  configTarget?: AgentHarnessSettingsConfigTarget
  fields?: readonly AgentHarnessSettingsField[]
  primaryActionId?: string
  primaryActionLabel?: string
  secondaryActionId?: string
  secondaryActionLabel?: string
  clearActionId?: string
  clearActionLabel?: string
  default?: boolean
}

export type AgentHarnessSettingsAdvancedSetup = {
  label: string
  description?: string
  docsUrl?: string
  file: string
  configTarget?: AgentHarnessSettingsConfigTarget
  actionId?: string
  actionLabel?: string
  inferenceProvider?: InferenceProviderId
}

export type AgentHarnessSettingsConfig = {
  schemaVersion: 1
  id: string
  label: string
  shortLabel?: string
  logo: InferenceProviderLogo
  description?: string
  overview?: string
  runtimeProvider?: BrowserShellRuntimeProvider
  runtimeLabel?: string
  /** Whether this provider row exposes the shared permission-policy dropdown. */
  permissionsConfigurable?: boolean
  defaultSetupLane?: string
  setupLanes: readonly AgentHarnessSettingsSetupLane[]
  advancedSetup?: AgentHarnessSettingsAdvancedSetup
  models: readonly string[]
  settings: readonly string[]
  capabilities: readonly string[]
}

export type AgentHarnessSettingsConfigSource = {
  toml: string
  sourceLabel: string
}

type TomlPrimitive = string | number | boolean | string[]
type TomlRecord = Record<string, TomlPrimitive>

function stripComment(line: string): string {
  let quoted = false
  let escaped = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (char === '\\') {
      escaped = true
      continue
    }
    if (char === '"') {
      quoted = !quoted
      continue
    }
    if (char === '#' && !quoted) {
      return line.slice(0, index).trim()
    }
  }
  return line.trim()
}

function parseTomlString(value: string, sourceLabel: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) {
    throw new Error(`Invalid agent harness settings ${sourceLabel}: expected quoted string.`)
  }
  return JSON.parse(value) as string
}

function parseTomlStringArray(value: string, sourceLabel: string): string[] {
  if (!value.startsWith('[') || !value.endsWith(']')) {
    throw new Error(`Invalid agent harness settings ${sourceLabel}: expected string array.`)
  }
  const text = value
    .replaceAll(/,(\s*])/g, '$1')
  const parsed = JSON.parse(text) as unknown
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
    throw new Error(`Invalid agent harness settings ${sourceLabel}: arrays must contain strings.`)
  }
  return parsed.map((entry) => entry.trim()).filter(Boolean)
}

function parseTomlValue(value: string, sourceLabel: string): TomlPrimitive {
  const trimmed = value.trim()
  if (trimmed.startsWith('"')) return parseTomlString(trimmed, sourceLabel)
  if (trimmed.startsWith('[')) return parseTomlStringArray(trimmed, sourceLabel)
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  const numeric = Number(trimmed)
  if (Number.isFinite(numeric)) return numeric
  throw new Error(`Invalid agent harness settings ${sourceLabel}: unsupported TOML value ${trimmed}.`)
}

function parseHarnessSettingsToml(toml: string, sourceLabel: string): {
  root: TomlRecord
  setupLanes: TomlRecord[]
} {
  const root: TomlRecord = {}
  const setupLanes: TomlRecord[] = []
  let current: TomlRecord = root

  for (const rawLine of toml.split(/\r?\n/)) {
    const line = stripComment(rawLine)
    if (!line) continue
    // Accept legacy [[authLanes]] configs, but expose the normalized setupLanes model.
    if (line === '[[setupLanes]]' || line === '[[authLanes]]') {
      current = {}
      setupLanes.push(current)
      continue
    }
    if (line.startsWith('[')) {
      throw new Error(`Invalid agent harness settings ${sourceLabel}: unsupported table ${line}.`)
    }
    const separatorIndex = line.indexOf('=')
    if (separatorIndex < 0) {
      throw new Error(`Invalid agent harness settings ${sourceLabel}: expected key = value.`)
    }
    const key = line.slice(0, separatorIndex).trim()
    const value = line.slice(separatorIndex + 1)
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid agent harness settings ${sourceLabel}: invalid key ${key}.`)
    }
    current[key] = parseTomlValue(value, sourceLabel)
  }

  return { root, setupLanes }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function requiredString(value: unknown, key: string, sourceLabel: string): string {
  const parsed = optionalString(value)
  if (!parsed) {
    throw new Error(`Invalid agent harness settings ${sourceLabel}: missing ${key}.`)
  }
  return parsed
}

function optionalStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim())
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function optionalConfigTarget(
  value: unknown,
  sourceLabel: string,
  key: string,
): AgentHarnessSettingsSetupLane['configTarget'] | undefined {
  const target = optionalString(value)
  if (!target) return undefined
  if (![
    'auth-file',
    'models-file',
    'agent-directory',
  ].includes(target)) {
    throw new Error(`Invalid agent harness settings ${sourceLabel}: unsupported ${key} ${target}.`)
  }
  return target as AgentHarnessSettingsSetupLane['configTarget']
}

function fieldKeySuffix(fieldId: string): string {
  return fieldId
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

function optionalFieldType(value: unknown, sourceLabel: string, key: string): AgentHarnessSettingsField['type'] | undefined {
  const fieldType = optionalString(value)
  if (!fieldType) return undefined
  if (fieldType !== 'secret' && fieldType !== 'text') {
    throw new Error(`Invalid agent harness settings ${sourceLabel}: unsupported ${key} ${fieldType}.`)
  }
  return fieldType
}

function normalizeSetupLaneFields(
  value: TomlRecord,
  sourceLabel: string,
  credentialType: string | undefined,
): readonly AgentHarnessSettingsField[] | undefined {
  const fields = optionalStringArray(value.fields)
  const inputType = optionalString(value.inputType)
  if (inputType && inputType !== 'api-key') {
    throw new Error(`Invalid agent harness settings ${sourceLabel}: unsupported inputType ${inputType}.`)
  }
  const inputPlaceholder = optionalString(value.inputPlaceholder)
  const inputSaveButtonLabel = optionalString(value.inputSaveButtonLabel)
  const hasLegacyAuthInput = Boolean(inputType || inputPlaceholder || inputSaveButtonLabel)
  if (hasLegacyAuthInput && credentialType !== 'api-key') {
    throw new Error(`Invalid agent harness settings ${sourceLabel}: auth inputs require credentialType = "api-key".`)
  }
  if (fields.length === 0 && !hasLegacyAuthInput) return undefined

  const ids = fields.length > 0 ? fields : ['apiKey']
  return ids.map((id) => {
    const suffix = fieldKeySuffix(id)
    const explicitType = optionalFieldType(value[`field${suffix}Type`], sourceLabel, `field${suffix}Type`)
    const label = optionalString(value[`field${suffix}Label`])
    const placeholder = optionalString(value[`field${suffix}Placeholder`])
      ?? (id === 'apiKey' ? inputPlaceholder : undefined)
    const saveButtonLabel = optionalString(value[`field${suffix}SaveButtonLabel`])
      ?? (id === 'apiKey' ? inputSaveButtonLabel : undefined)
    return {
      id,
      type: explicitType ?? (id === 'apiKey' || credentialType === 'api-key' ? 'secret' : 'text'),
      ...(label ? { label } : {}),
      ...(placeholder ? { placeholder } : {}),
      ...(saveButtonLabel ? { saveButtonLabel } : {}),
    }
  })
}

function normalizeSetupLane(
  value: TomlRecord,
  sourceLabel: string,
): AgentHarnessSettingsSetupLane {
  const credentialType = optionalString(value.credentialType)
  if (credentialType && !['oauth', 'api-key', 'ambient', 'none'].includes(credentialType)) {
    throw new Error(`Invalid agent harness settings ${sourceLabel}: unsupported credentialType ${credentialType}.`)
  }
  const configTarget = optionalConfigTarget(value.configTarget, sourceLabel, 'configTarget')
  const fields = normalizeSetupLaneFields(value, sourceLabel, credentialType)

  return {
    id: requiredString(value.id, 'setupLanes.id', sourceLabel),
    ...(optionalString(value.credentialSource) ? { credentialSource: optionalString(value.credentialSource) } : {}),
    label: requiredString(value.label, 'setupLanes.label', sourceLabel),
    ...(optionalString(value.description) ? { description: optionalString(value.description) } : {}),
    ...(optionalString(value.logo) ? { logo: optionalString(value.logo) as InferenceProviderLogo } : {}),
    ...(optionalString(value.inferenceProvider) ? { inferenceProvider: optionalString(value.inferenceProvider) as InferenceProviderId } : {}),
    ...(credentialType ? { credentialType: credentialType as BrowserShellAgentCredentialType } : {}),
    ...(configTarget ? { configTarget } : {}),
    ...(fields ? { fields } : {}),
    ...(optionalString(value.primaryActionId) ? { primaryActionId: optionalString(value.primaryActionId) } : {}),
    ...(optionalString(value.primaryActionLabel) ? { primaryActionLabel: optionalString(value.primaryActionLabel) } : {}),
    ...(optionalString(value.secondaryActionId) ? { secondaryActionId: optionalString(value.secondaryActionId) } : {}),
    ...(optionalString(value.secondaryActionLabel) ? { secondaryActionLabel: optionalString(value.secondaryActionLabel) } : {}),
    ...(optionalString(value.clearActionId) ? { clearActionId: optionalString(value.clearActionId) } : {}),
    ...(optionalString(value.clearActionLabel) ? { clearActionLabel: optionalString(value.clearActionLabel) } : {}),
    ...(optionalBoolean(value.default) !== undefined ? { default: optionalBoolean(value.default) } : {}),
  }
}

function normalizeAdvancedSetup(
  root: TomlRecord,
  sourceLabel: string,
): AgentHarnessSettingsAdvancedSetup | undefined {
  const file = optionalString(root.advancedSetupFile)
  const label = optionalString(root.advancedSetupLabel)
  const description = optionalString(root.advancedSetupDescription)
  const docsUrl = optionalString(root.advancedSetupDocsUrl)
  const configTarget = optionalConfigTarget(root.advancedSetupTarget, sourceLabel, 'advancedSetupTarget')
  const actionId = optionalString(root.advancedSetupActionId)
  const actionLabel = optionalString(root.advancedSetupActionLabel)
  const inferenceProvider = optionalString(root.advancedSetupProvider)

  if (!file && !label && !description && !docsUrl && !configTarget && !actionId && !actionLabel && !inferenceProvider) {
    return undefined
  }
  if (!file) {
    throw new Error(`Invalid agent harness settings ${sourceLabel}: missing advancedSetupFile.`)
  }
  if (actionLabel && !actionId) {
    throw new Error(`Invalid agent harness settings ${sourceLabel}: advancedSetupActionLabel requires advancedSetupActionId.`)
  }

  return {
    label: label ?? 'Advanced setup',
    ...(description ? { description } : {}),
    ...(docsUrl ? { docsUrl } : {}),
    file,
    ...(configTarget ? { configTarget } : {}),
    ...(actionId ? { actionId } : {}),
    ...(actionLabel ? { actionLabel } : {}),
    ...(inferenceProvider ? { inferenceProvider: inferenceProvider as InferenceProviderId } : {}),
  }
}

export function parseAgentHarnessSettingsConfig(
  toml: string,
  sourceLabel = 'inline',
): AgentHarnessSettingsConfig {
  const { root, setupLanes } = parseHarnessSettingsToml(toml, sourceLabel)
  if (root.schemaVersion !== 1) {
    throw new Error(`Invalid agent harness settings ${sourceLabel}: schemaVersion must be 1.`)
  }
  const lanes = setupLanes.map((lane) => normalizeSetupLane(lane, sourceLabel))
  if (lanes.length === 0) {
    throw new Error(`Invalid agent harness settings ${sourceLabel}: at least one setup lane is required.`)
  }
  const advancedSetup = normalizeAdvancedSetup(root, sourceLabel)
  const defaultSetupLane = optionalString(root.defaultSetupLane)
    ?? optionalString(root.defaultAuthLane)

  return {
    schemaVersion: 1,
    id: requiredString(root.id, 'id', sourceLabel),
    label: requiredString(root.label, 'label', sourceLabel),
    ...(optionalString(root.shortLabel) ? { shortLabel: optionalString(root.shortLabel) } : {}),
    logo: requiredString(root.logo, 'logo', sourceLabel) as InferenceProviderLogo,
    ...(optionalString(root.description) ? { description: optionalString(root.description) } : {}),
    ...(optionalString(root.overview) ? { overview: optionalString(root.overview) } : {}),
    ...(optionalString(root.runtimeProvider)
      ? { runtimeProvider: optionalString(root.runtimeProvider) as BrowserShellRuntimeProvider }
      : {}),
    ...(optionalString(root.runtimeLabel) ? { runtimeLabel: optionalString(root.runtimeLabel) } : {}),
    ...(root.permissionsConfigurable === true ? { permissionsConfigurable: true } : {}),
    ...(defaultSetupLane ? { defaultSetupLane } : {}),
    ...(advancedSetup ? { advancedSetup } : {}),
    models: optionalStringArray(root.models),
    settings: optionalStringArray(root.settings),
    capabilities: optionalStringArray(root.capabilities),
    setupLanes: lanes,
  }
}

export function parseAgentHarnessSettingsConfigSources(
  sources: readonly AgentHarnessSettingsConfigSource[],
): AgentHarnessSettingsConfig[] {
  return sources.map((source) => parseAgentHarnessSettingsConfig(source.toml, source.sourceLabel))
}
