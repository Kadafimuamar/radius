import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createCodexRuntimeExtension,
  type CodexRuntimeExtensionDependencies,
} from '../../src/main/extensions/agent-harnesses/codex/index.ts'
import { BUNDLED_AGENT_HARNESS_SETTINGS_CONFIGS } from '../../src/main/extensions/agent-harnesses/bundled.ts'
import { createRuntimeManagedAgentExtensionRegistry } from '../../src/main/lib/agent-runtime/extensions/registry.ts'
import type { RuntimeManagedAgentExtension } from '../../src/main/lib/agent-runtime/extensions/types.ts'
import {
  parseAgentHarnessSettingsConfig,
  parseAgentHarnessSettingsConfigSources,
} from '../../src/shared/agent-runtime/harness-settings-catalog.ts'
import {
  AGENT_HARNESS_MODEL_CATALOG_SCHEMA_VERSION,
  agentHarnessModelCatalogCacheKey,
  agentHarnessModelCatalogCacheScope,
  normalizeAgentHarnessRuntimeCatalogs,
} from '../../src/shared/agent-runtime/harness-model-catalog.ts'
import {
  agentHarnessModelPresentationPolicy,
  applyAgentHarnessModelPresentationPolicy,
} from '../../src/shared/agent-runtime/harness-model-presentation-policy.ts'
import {
  CODEX_BRIDGE_API_KEY_CREDENTIAL_SOURCE,
  CODEX_BRIDGE_CONFIG_CREDENTIAL_SOURCE,
  CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID,
  CODEX_BRIDGE_PROVIDER_ID,
  clampCodexBridgeIntelligenceLevelForRuntimeModel,
  codexReasoningEffortFromIntelligenceLevel,
  intelligenceOptionsForCodexBridgeRuntimeModel,
  supportsCodexBridgePrioritySpeedForRuntimeModel,
} from '../../src/shared/codex/codex-bridge-runtime.ts'

const noopDependencies: CodexRuntimeExtensionDependencies = {
  startTurn: async () => {},
  abortTurn: () => {},
  steerTurn: () => {},
  getAuthStatus: async () => ({
    connected: false,
    credentialSource: 'none' as const,
    credentialType: 'none' as const,
    description: 'Create config.toml or run codex login to set up your Codex harness.',
    providerLabel: 'Not configured',
    authLabel: 'Not configured',
  }),
  saveApiKey: async () => {},
  runLogin: async () => {},
  openConfig: async () => {},
}

test('Codex harness extension owns the model catalog consumed by runtime UI', () => {
  const extension = createCodexRuntimeExtension(noopDependencies)
  const catalog = extension.models?.list()

  assert.equal(catalog?.provider, CODEX_BRIDGE_PROVIDER_ID)
  assert.equal(catalog?.defaultModel, CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID)
  assert.deepEqual(catalog?.composerControls, { intelligence: true, speed: true })
  assert.deepEqual(catalog?.models.map((model) => model.id), [
    'codex-bridge/gpt-6.2-sol',
    'codex-bridge/gpt-6.2-astra',
    'codex-bridge/gpt-6.1-terra',
    'codex-bridge/gpt-6-astra',
    'codex-bridge/gpt-6.1-sol',
    'codex-bridge/gpt-6-luna',
    'codex-bridge/gpt-5.6-sol',
    'codex-bridge/gpt-5.6-terra',
    'codex-bridge/gpt-5.6-luna',
    'codex-bridge/gpt-5.5',
    'codex-bridge/gpt-5.4',
    'codex-bridge/gpt-5.4-mini',
    'codex-bridge/gpt-5.3-codex',
    'codex-bridge/gpt-5.2',
  ])
  assert.equal(catalog?.models[1]?.rank, undefined)
  assert.equal(catalog?.models[0]?.rank, 'Default')
  assert.equal(catalog?.models[0]?.providerDefault, true)
  assert.equal(catalog?.models.some((model) => model.label === 'Use config.toml model'), false)
  assert.ok(catalog?.models.every((model) => model.credentialSource === CODEX_BRIDGE_CONFIG_CREDENTIAL_SOURCE))
  assert.ok(catalog?.models.slice(6).every((model) => model.supportedThinkingLevels?.includes('off')))
  assert.ok(catalog?.models.every((model) => !model.supportedThinkingLevels?.includes('minimal')))
  assert.deepEqual(catalog?.models[0]?.supportedThinkingLevels, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
  assert.deepEqual(catalog?.models[2]?.supportedThinkingLevels, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
  assert.deepEqual(catalog?.models[5]?.supportedThinkingLevels, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(catalog?.models.some((model) => model.runtimeModelId === 'gpt-6.1-luna'), false)
  assert.deepEqual(agentHarnessModelPresentationPolicy(CODEX_BRIDGE_PROVIDER_ID), {
    maxPrimaryModels: 3,
    primaryCanonicalModelIds: [],
  })
  assert.deepEqual(catalog?.models.slice(0, 3).map((model) => model.canonicalModelId), [
    'gpt-6.2-sol',
    'gpt-6.2-astra',
    'gpt-6.1-terra',
  ])
})

test('Codex fast mode follows the supported model catalog', () => {
  assert.equal(
    supportsCodexBridgePrioritySpeedForRuntimeModel('codex-bridge/gpt-6-astra'),
    true,
  )

  for (const modelId of [
    'codex-bridge/gpt-6.2-sol',
    'codex-bridge/gpt-6.2-astra',
    'codex-bridge/gpt-6.1-sol',
    'codex-bridge/gpt-6.1-terra',
    'codex-bridge/gpt-6-sol',
    'codex-bridge/gpt-6-luna',
    'codex-bridge/gpt-5.6-sol',
    'codex-bridge/gpt-5.6-terra',
    'codex-bridge/gpt-5.6-luna',
    'codex-bridge/gpt-5.5',
    'codex-bridge/gpt-5.4',
  ]) {
    assert.equal(supportsCodexBridgePrioritySpeedForRuntimeModel(modelId), true, modelId)
  }

  assert.equal(
    supportsCodexBridgePrioritySpeedForRuntimeModel('codex-bridge/gpt-5.4-mini'),
    false,
  )
  assert.equal(
    supportsCodexBridgePrioritySpeedForRuntimeModel('codex-bridge/gpt-5.3-codex-spark'),
    false,
  )
})

test('Codex harness model catalog follows the active CLI or API-key setup lane', async () => {
  const { createCodexBridgeModelCatalog } = await import('../../src/shared/codex/codex-bridge-model-catalog.ts')
  const sourceForLane = (lane: string) => createCodexBridgeModelCatalog({
    agentHarnessActiveSetupLanes: { codex: lane },
  }).models[0]?.credentialSource

  assert.equal(sourceForLane('codex-cli'), CODEX_BRIDGE_CONFIG_CREDENTIAL_SOURCE)
  assert.equal(sourceForLane('codex-api-key'), CODEX_BRIDGE_API_KEY_CREDENTIAL_SOURCE)
  assert.equal(sourceForLane('codex-native-config'), CODEX_BRIDGE_CONFIG_CREDENTIAL_SOURCE)

  const apiKeyCatalog = createCodexBridgeModelCatalog({
    agentHarnessActiveSetupLanes: { codex: 'codex-api-key' },
  })
  assert.deepEqual(apiKeyCatalog.models.map((model) => model.id), [
    'codex-bridge/gpt-6.2-sol',
    'codex-bridge/gpt-6.2-astra',
    'codex-bridge/gpt-6.1-terra',
    'codex-bridge/gpt-6-astra',
    'codex-bridge/gpt-6.1-sol',
    'codex-bridge/gpt-6-luna',
    'codex-bridge/gpt-5.6-sol',
    'codex-bridge/gpt-5.6-terra',
    'codex-bridge/gpt-5.6-luna',
    'codex-bridge/gpt-5.5',
    'codex-bridge/gpt-5.4',
    'codex-bridge/gpt-5.4-mini',
    'codex-bridge/gpt-5.3-codex',
    'codex-bridge/gpt-5.2',
  ])
  assert.ok(apiKeyCatalog.models.every((model) => !model.supportedThinkingLevels?.includes('minimal')))
})

test('Codex harness reasoning levels treat minimal as thinking off', () => {
  for (const model of ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-5.6-sol', 'gpt-5.6-terra']) {
    assert.equal(clampCodexBridgeIntelligenceLevelForRuntimeModel(`codex-bridge/${model}`, 'ultra'), 'ultra')
    assert.ok(intelligenceOptionsForCodexBridgeRuntimeModel(`codex-bridge/${model}`).some((option) => option.id === 'ultra'))
  }
  for (const model of ['gpt-6-luna', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini']) {
    assert.ok(!intelligenceOptionsForCodexBridgeRuntimeModel(`codex-bridge/${model}`).some((option) => option.id === 'ultra'))
  }
  assert.equal(codexReasoningEffortFromIntelligenceLevel('ultra'), 'ultra')
  assert.deepEqual(
    intelligenceOptionsForCodexBridgeRuntimeModel(CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID)
      .map((option) => option.id),
    ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  )
  assert.equal(codexReasoningEffortFromIntelligenceLevel('off'), null)
  assert.equal(codexReasoningEffortFromIntelligenceLevel('minimal'), null)
  assert.equal(
    clampCodexBridgeIntelligenceLevelForRuntimeModel('codex-bridge/gpt-5.6-sol', 'minimal'),
    'off',
  )
  assert.equal(
    clampCodexBridgeIntelligenceLevelForRuntimeModel(CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID, 'ultra'),
    'ultra',
  )
})

test('runtime extension registry exposes provider-keyed model catalogs', () => {
  const registry = createRuntimeManagedAgentExtensionRegistry([
    createCodexRuntimeExtension(noopDependencies),
  ])
  const catalogs = registry.listModelCatalogs()

  assert.equal(
    catalogs[CODEX_BRIDGE_PROVIDER_ID]?.defaultModel,
    CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID,
  )
  assert.ok(catalogs[CODEX_BRIDGE_PROVIDER_ID]?.models.length)
})

test('runtime catalog normalization accepts third-party harness providers', () => {
  const catalogs = normalizeAgentHarnessRuntimeCatalogs({
    'acme-harness': {
      schemaVersion: AGENT_HARNESS_MODEL_CATALOG_SCHEMA_VERSION,
      cacheFingerprint: 'config-v1',
      provider: 'acme-harness',
      harnessId: 'acme',
      label: 'Acme Harness',
      shortLabel: 'Acme',
      defaultModel: 'acme-harness/fast',
      chatModes: ['agent', 'plan'],
      composerControls: { intelligence: false, speed: true },
      capabilities: { images: true, attachments: true },
      permissions: { unsupportedModes: ['ask', 'ask', 'not-a-mode'] },
      presentationPolicy: {
        maxPrimaryModels: 1,
        primaryCanonicalModelIds: ['untrusted-model'],
      },
      secretValues: { apiKey: 'catalog-secret' },
      models: [
        {
          id: 'acme-harness/fast',
          label: 'Fast',
          runtimeModelId: 'fast',
          canonicalModelId: 'acme-fast',
          available: true,
          credentialSource: 'acme-api-key',
          apiKey: 'model-secret',
        },
      ],
    },
  })

  assert.equal(catalogs['acme-harness']?.provider, 'acme-harness')
  assert.equal(catalogs['acme-harness']?.schemaVersion, AGENT_HARNESS_MODEL_CATALOG_SCHEMA_VERSION)
  assert.equal(catalogs['acme-harness']?.cacheFingerprint, 'config-v1')
  assert.equal(catalogs['acme-harness']?.harnessId, 'acme')
  assert.equal(catalogs['acme-harness']?.shortLabel, 'Acme')
  assert.deepEqual(catalogs['acme-harness']?.chatModes, ['agent', 'plan'])
  assert.equal(catalogs['acme-harness']?.capabilities?.images, true)
  // Unknown mode ids are dropped, duplicates deduped — extension harnesses
  // can declare unsupported permission modes without host code changes.
  assert.deepEqual(catalogs['acme-harness']?.permissions, { unsupportedModes: ['ask'] })
  assert.equal(catalogs['acme-harness']?.models[0]?.credentialSource, 'acme-api-key')
  assert.equal(catalogs['acme-harness']?.models[0]?.runtimeModelId, 'fast')
  assert.equal(catalogs['acme-harness']?.models[0]?.canonicalModelId, 'acme-fast')
  assert.equal(catalogs['acme-harness']?.models[0]?.available, true)
  assert.doesNotMatch(JSON.stringify(catalogs), /catalog-secret|model-secret/)
  assert.equal(
    applyAgentHarnessModelPresentationPolicy(catalogs['acme-harness']!).presentationPolicy,
    undefined,
  )
})

test('model catalog cache keys are versioned and configuration-specific', () => {
  assert.equal(agentHarnessModelCatalogCacheScope('codex-bridge', 'codex-config'), 'codex-bridge:codex-config')
  const first = agentHarnessModelCatalogCacheKey('codex-bridge', 'codex-config', 'config-a')
  const second = agentHarnessModelCatalogCacheKey('codex-bridge', 'codex-config', 'config-b')
  assert.match(first, new RegExp(`^v${AGENT_HARNESS_MODEL_CATALOG_SCHEMA_VERSION}:`))
  assert.notEqual(first, second)
})

test('Radius reapplies its current presentation policy over cached provider metadata', () => {
  const catalog = applyAgentHarnessModelPresentationPolicy({
    provider: CODEX_BRIDGE_PROVIDER_ID,
    label: 'Codex',
    shortLabel: 'Codex',
    defaultModel: CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID,
    presentationPolicy: {
      maxPrimaryModels: 1,
      primaryCanonicalModelIds: ['stale-model'],
    },
    models: [
      { id: CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID, label: 'GPT-5.6-Sol' },
      { id: 'codex-bridge/gpt-5.4', label: 'gpt-5.4' },
      { id: 'codex-bridge/gpt-5.4-mini', label: 'GPT-5.4-Mini' },
      { id: 'codex-bridge/gpt-5.3-codex', label: 'gpt-5.3-codex' },
    ],
  })

  assert.deepEqual(catalog.presentationPolicy, {
    maxPrimaryModels: 3,
    primaryCanonicalModelIds: [],
  })
  assert.deepEqual(catalog.models.map((model) => model.label), [
    'GPT-5.6 Sol',
    'GPT-5.4',
    'GPT-5.4 Mini',
    'GPT-5.3 Codex',
  ])
})

test('runtime extension registry exposes runtime catalogs and derives model catalog alias', () => {
  const fakeExtension: RuntimeManagedAgentExtension = {
    id: 'acme',
    provider: 'acme-harness',
    rawAdapter: 'acme',
    metadata: {
      label: 'Acme Harness',
      harness: 'Acme SDK',
    },
    models: {
      list: () => ({
        provider: 'acme-harness',
        harnessId: 'acme',
        label: 'Acme Harness',
        shortLabel: 'Acme',
        defaultModel: 'acme-harness/fast',
        chatModes: ['agent'],
        composerControls: { intelligence: false },
        capabilities: { images: true },
        models: [{ id: 'acme-harness/fast', label: 'Fast' }],
      }),
    },
    turn: {
      start: async () => {},
      abort: () => {},
    },
  }
  const registry = createRuntimeManagedAgentExtensionRegistry([fakeExtension])
  const runtimeCatalogs = registry.listRuntimeCatalogs()
  const modelCatalogs = registry.listModelCatalogs()

  assert.equal(runtimeCatalogs['acme-harness']?.label, 'Acme Harness')
  assert.equal(runtimeCatalogs['acme-harness']?.defaultModel, 'acme-harness/fast')
  assert.equal(runtimeCatalogs['acme-harness']?.presentationPolicy, undefined)
  assert.equal(modelCatalogs['acme-harness']?.defaultModel, 'acme-harness/fast')
})

test('Codex harness settings config exposes CLI and API-key setup lanes', () => {
  const configs = parseAgentHarnessSettingsConfigSources(BUNDLED_AGENT_HARNESS_SETTINGS_CONFIGS)
  const codex = configs.find((config) => config.id === 'codex')
  const claude = configs.find((config) => config.id === 'claude-code')

  assert.equal(codex?.runtimeProvider, CODEX_BRIDGE_PROVIDER_ID)
  assert.equal(codex?.label, 'Codex')
  assert.equal(codex?.defaultSetupLane, 'codex-cli')
  assert.deepEqual(
    codex?.setupLanes.map((lane) => lane.id),
    ['codex-cli', 'codex-api-key'],
  )
  assert.deepEqual(codex?.setupLanes.map((lane) => lane.credentialSource), [
    'codex-config',
    'codex-api-key',
  ])
  assert.equal(codex?.setupLanes[0]?.inferenceProvider, undefined)
  assert.equal(codex?.setupLanes[0]?.label, 'CLI')
  assert.equal(codex?.setupLanes[0]?.description, 'Use your existing Codex login, config.toml, and provider environment')
  assert.equal(codex?.setupLanes[0]?.credentialType, 'ambient')
  assert.equal(codex?.setupLanes[0]?.primaryActionId, 'codex.login')
  assert.equal(codex?.setupLanes[0]?.primaryActionLabel, 'Sign in to Codex')
  assert.equal(codex?.setupLanes[0]?.secondaryActionId, 'codex.openConfig')
  assert.equal(codex?.setupLanes[1]?.label, 'API Key')
  assert.equal(codex?.setupLanes[1]?.credentialType, 'api-key')
  assert.equal(codex?.setupLanes[1]?.configTarget, undefined)
  assert.deepEqual(codex?.setupLanes[1]?.fields, [{
    id: 'apiKey',
    type: 'secret',
    placeholder: 'API key',
    saveButtonLabel: 'Save',
  }])
  assert.equal(codex?.advancedSetup?.file, 'config.toml')
  assert.equal(codex?.advancedSetup?.actionId, 'codex.openActiveConfig')
  assert.equal(codex?.advancedSetup?.actionLabel, 'Open config.toml')
  assert.equal(codex?.advancedSetup?.label, 'Active Codex config')
  assert.match(codex?.advancedSetup?.description ?? '', /CLI authentication.*config\.toml.*override/)
  assert.equal(codex?.advancedSetup?.docsUrl, 'https://developers.openai.com/codex/config-reference')
  assert.match(claude?.advancedSetup?.description ?? '', /CLI authentication.*settings\.json.*override/)
  assert.equal(claude?.advancedSetup?.docsUrl, 'https://code.claude.com/docs/en/settings')
  assert.equal(codex?.models[0], 'GPT-6.2 Sol')
  assert.ok(codex?.settings.includes('Existing Codex CLI setup'))
  assert.ok(codex?.settings.includes('Radius-managed API key'))
  assert.ok(codex?.capabilities.includes('Browser tools'))
})

test('Codex harness settings config does not expose network access', () => {
  const configs = parseAgentHarnessSettingsConfigSources(BUNDLED_AGENT_HARNESS_SETTINGS_CONFIGS)
  const codex = configs.find((config) => config.id === 'codex')

  assert.equal('networkAccessConfigurable' in (codex ?? {}), false)
})

test('harness settings config normalizes fields, action ids, and legacy inputs', () => {
  const config = parseAgentHarnessSettingsConfig(`
schemaVersion = 1
id = "acme"
label = "Acme"
logo = "sparkles"
runtimeProvider = "acme-runtime"
advancedSetupLabel = "Acme config"
advancedSetupFile = "config.json"
advancedSetupActionId = "acme.openConfig"
advancedSetupActionLabel = "Open config"
advancedSetupDocsUrl = "https://docs.acme.test/config"
models = []
settings = []
capabilities = []

[[setupLanes]]
id = "acme-api"
label = "API"
credentialType = "api-key"
fields = ["apiKey", "endpoint"]
fieldApiKeyType = "secret"
fieldApiKeyPlaceholder = "Acme API key"
fieldEndpointType = "text"
fieldEndpointLabel = "Endpoint"
fieldEndpointPlaceholder = "https://api.acme.test"
primaryActionId = "acme.refreshModels"
primaryActionLabel = "Refresh models"
clearActionId = "acme.clear"

[[setupLanes]]
id = "legacy-api"
label = "Legacy API"
credentialType = "api-key"
inputType = "api-key"
inputPlaceholder = "Legacy API key"
inputSaveButtonLabel = "Save legacy"
`, 'acme-settings')

  assert.equal(config.advancedSetup?.actionId, 'acme.openConfig')
  assert.equal(config.advancedSetup?.actionLabel, 'Open config')
  assert.equal(config.advancedSetup?.docsUrl, 'https://docs.acme.test/config')
  assert.deepEqual(config.setupLanes[0]?.fields, [
    {
      id: 'apiKey',
      type: 'secret',
      placeholder: 'Acme API key',
    },
    {
      id: 'endpoint',
      type: 'text',
      label: 'Endpoint',
      placeholder: 'https://api.acme.test',
    },
  ])
  assert.equal(config.setupLanes[0]?.primaryActionId, 'acme.refreshModels')
  assert.equal(config.setupLanes[0]?.primaryActionLabel, 'Refresh models')
  assert.equal(config.setupLanes[0]?.clearActionId, 'acme.clear')
  assert.deepEqual(config.setupLanes[1]?.fields, [{
    id: 'apiKey',
    type: 'secret',
    placeholder: 'Legacy API key',
    saveButtonLabel: 'Save legacy',
  }])
})

test('catalog brand ids survive normalization and default to absent', () => {
  const catalogs = normalizeAgentHarnessRuntimeCatalogs({
    'acme-harness': {
      provider: 'acme-harness',
      label: 'Acme',
      brand: 'acme',
      defaultModel: 'acme-1',
      models: [{ id: 'acme-1', label: 'Acme One' }],
    },
    'plain-harness': {
      provider: 'plain-harness',
      label: 'Plain',
      defaultModel: 'plain-1',
      models: [{ id: 'plain-1', label: 'Plain One' }],
    },
  })
  assert.equal(catalogs['acme-harness' as never]?.brand, 'acme')
  assert.equal(catalogs['plain-harness' as never]?.brand, undefined)
})

test('bundled harness catalogs declare their brand marks', async () => {
  const { createClaudeCodeModelCatalog } = await import('../../src/shared/claude-code/claude-code-model-catalog.ts')
  const { createCodexBridgeModelCatalog } = await import('../../src/shared/codex/codex-bridge-model-catalog.ts')
  const { createCursorAgentModelCatalog } = await import('../../src/shared/cursor/cursor-agent-model-catalog.ts')
  assert.equal(createClaudeCodeModelCatalog().brand, 'claude')
  assert.equal(createCodexBridgeModelCatalog().brand, 'openai')
  assert.equal(createCursorAgentModelCatalog().brand, 'cursor')
})
