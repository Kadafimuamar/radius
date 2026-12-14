import { readFile } from 'node:fs/promises'

import type {
  AgentHarnessModelCatalogListInput,
  AgentHarnessRuntimeModelOption,
  AgentHarnessRuntimeProviderModelCatalog,
} from '@shared/agent-runtime/harness-model-catalog.ts'
import { AGENT_HARNESS_MODEL_CATALOG_SCHEMA_VERSION } from '@shared/agent-runtime/harness-model-catalog.ts'
import {
  createCodexBridgeModelCatalog,
  codexCredentialSourceForPreferences,
} from '@shared/codex/codex-bridge-model-catalog.ts'
import {
  codexBridgeRuntimeModelId,
  normalizeCodexBridgeModelDisplayLabel,
  type CodexBridgeCredentialSource,
} from '@shared/codex/codex-bridge-runtime.ts'
import { createAgentHarnessModelCatalogFingerprint } from '@main/lib/agent-runtime/model-catalog-fingerprint.ts'

import { CodexAppServerClient } from './app-server-client.ts'
import { codexHomeModeForCredentialSource } from './native-config.ts'
import {
  readUserCodexApiKeyProviderConfig,
  resolveCodexAppServerEnv,
} from './user-config.ts'

type CodexModelListClient = Pick<CodexAppServerClient, 'initialize' | 'request' | 'close'>

type CodexModelListResponse = {
  data?: unknown[]
  nextCursor?: string | null
}

export type CodexModelCatalogDependencies = {
  createClient?: (options: { env: NodeJS.ProcessEnv }) => CodexModelListClient
  env?: NodeJS.ProcessEnv
}

function recordFromUnknown(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function stringFromUnknown(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function credentialSourceForInput(input: AgentHarnessModelCatalogListInput): CodexBridgeCredentialSource {
  if (input.setupLaneId === 'codex-api-key') return 'codex-api-key'
  if (input.setupLaneId === 'codex-cli' || input.setupLaneId === 'codex-native-config') return 'codex-config'
  return codexCredentialSourceForPreferences(input.preferences)
}

function reasoningLevels(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const levels = value.flatMap((entry) => {
    const record = recordFromUnknown(entry)
    const effort = stringFromUnknown(record?.reasoningEffort ?? record?.effort ?? record?.id ?? entry)
    if (!effort) return []
    return [effort === 'minimal' ? 'off' : effort]
  })
  return levels.length > 0 ? [...new Set(levels)] : undefined
}

function supportsPrioritySpeed(value: unknown): boolean {
  if (!Array.isArray(value)) return false
  return value.some((entry) => {
    const record = recordFromUnknown(entry)
    return stringFromUnknown(record?.id ?? record?.serviceTier ?? entry) === 'priority'
  })
}

function modelSupportsPrioritySpeed(record: Record<string, unknown>): boolean {
  return supportsPrioritySpeed(record.serviceTiers)
    || supportsPrioritySpeed(record.additionalSpeedTiers)
}

function modelOption(
  value: unknown,
  credentialSource: CodexBridgeCredentialSource,
): (AgentHarnessRuntimeModelOption & { isDefault: boolean }) | null {
  const record = recordFromUnknown(value)
  if (!record) return null
  const providerModelId = stringFromUnknown(record.id)
  const runtimeModelId = stringFromUnknown(record.model) ?? providerModelId
  if (!runtimeModelId) return null
  const resolvedModelId = stringFromUnknown(record.resolvedModel ?? record.resolved_model)
  const explicitCanonicalModelId = stringFromUnknown(
    record.canonicalModelId ?? record.canonical_model_id ?? record.canonicalModel ?? record.baseModel,
  )
  const canonicalModelId = explicitCanonicalModelId
    ?? [resolvedModelId, runtimeModelId, providerModelId].find((candidate) => /^gpt-[a-z0-9.-]+$/i.test(candidate ?? ''))
  const levels = reasoningLevels(record.supportedReasoningEfforts)
  return {
    id: codexBridgeRuntimeModelId(runtimeModelId),
    runtimeModelId,
    ...(providerModelId ? { providerModelId } : {}),
    ...(canonicalModelId ? { canonicalModelId } : {}),
    ...(resolvedModelId ? { resolvedModelId } : {}),
    alias: false,
    label: normalizeCodexBridgeModelDisplayLabel(
      stringFromUnknown(record.displayName) ?? runtimeModelId,
    ),
    ...(stringFromUnknown(record.description) ? { description: stringFromUnknown(record.description) } : {}),
    thinking: Boolean(levels?.length),
    ...(levels ? { supportedThinkingLevels: levels } : {}),
    supportsPrioritySpeed: modelSupportsPrioritySpeed(record),
    credentialSource,
    providerDefault: record.isDefault === true,
    available: record.available !== false,
    hidden: record.hidden === true,
    ...(record.isDefault === true ? { rank: 'Default' } : {}),
    isDefault: record.isDefault === true,
  }
}

export async function fetchCodexBridgeModelCatalog(
  input: AgentHarnessModelCatalogListInput = {},
  dependencies: CodexModelCatalogDependencies = {},
): Promise<AgentHarnessRuntimeProviderModelCatalog> {
  const credentialSource = credentialSourceForInput(input)
  const fallback = createCodexBridgeModelCatalog(input.preferences)
  const env = await resolveCodexAppServerEnv({
    env: dependencies.env,
    homeMode: codexHomeModeForCredentialSource(credentialSource),
    secretValues: input.secretValues,
  })
  const providerConfig = await readUserCodexApiKeyProviderConfig(env)
  const configuredModel = providerConfig.model
  const configContents = await readFile(providerConfig.configPath, 'utf8').catch(() => '')
  const cacheFingerprint = createAgentHarnessModelCatalogFingerprint({
    schemaVersion: AGENT_HARNESS_MODEL_CATALOG_SCHEMA_VERSION,
    runtime: '@openai/codex@0.177.1',
    credentialSource,
    setupLaneId: input.setupLaneId,
    configContents,
    providerId: providerConfig.providerId,
    endpointHost: providerConfig.endpointHost,
  })
  const client = dependencies.createClient?.({ env }) ?? new CodexAppServerClient({ env })
  try {
    await client.initialize()
    const modelsById = new Map<string, AgentHarnessRuntimeModelOption & { isDefault: boolean }>()
    const seenCursors = new Set<string>()
    let cursor: string | null = null
    do {
      const response = await client.request<CodexModelListResponse>('model/list', {
        cursor,
        includeHidden: true,
      })
      for (const raw of response.data ?? []) {
        const option = modelOption(raw, credentialSource)
        if (!option) continue
        const existing = modelsById.get(option.id)
        if (!existing || (existing.hidden === true && option.hidden !== true)) {
          modelsById.set(option.id, option)
        }
      }
      const nextCursor = stringFromUnknown(response.nextCursor) ?? null
      if (!nextCursor || seenCursors.has(nextCursor)) {
        cursor = null
      } else {
        seenCursors.add(nextCursor)
        cursor = nextCursor
      }
    } while (cursor)

    // Successful discovery is authoritative for availability and ordering.
    // Static models are only a fallback when discovery itself fails.
    const models = [...modelsById.values()]
    const availableModels = models.filter((model) => model.hidden !== true && model.available !== false)
    if (availableModels.length === 0) throw new Error('Codex app-server returned no visible models.')
    const configuredRuntimeModel = configuredModel
      ? codexBridgeRuntimeModelId(configuredModel)
      : undefined
    const discoveredDefault = availableModels.find((model) => model.isDefault)?.id
    const nativeConfigDefaultModel = configuredRuntimeModel && availableModels.some((model) => model.id === configuredRuntimeModel)
      ? configuredRuntimeModel
      : undefined
    const defaultModel = nativeConfigDefaultModel ?? discoveredDefault ?? availableModels[0].id
    const visibleModels = models.map((model) => {
      const { isDefault: _isDefault, rank: _rank, ...option } = model as AgentHarnessRuntimeModelOption & {
        isDefault?: boolean
      }
      return option.id === defaultModel ? { ...option, rank: 'Default' } : option
    })
    return {
      ...fallback,
      schemaVersion: AGENT_HARNESS_MODEL_CATALOG_SCHEMA_VERSION,
      cacheFingerprint,
      credentialSource,
      ...(discoveredDefault ? { providerDefaultModel: discoveredDefault } : {}),
      ...(nativeConfigDefaultModel ? { nativeConfigDefaultModel } : {}),
      defaultModel,
      models: visibleModels,
    }
  } finally {
    client.close()
  }
}
