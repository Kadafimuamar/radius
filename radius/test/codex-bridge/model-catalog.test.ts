import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { fetchCodexBridgeModelCatalog } from '../../src/main/lib/codex/model-catalog.ts'
import { AGENT_HARNESS_MODEL_CATALOG_SCHEMA_VERSION } from '../../src/shared/agent-runtime/harness-model-catalog.ts'
import { createCodexBridgeModelCatalog } from '../../src/shared/codex/codex-bridge-model-catalog.ts'
import {
  CODEX_BRIDGE_API_KEY_CREDENTIAL_SOURCE,
  CODEX_BRIDGE_CONFIG_CREDENTIAL_SOURCE,
  CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID,
} from '../../src/shared/codex/codex-bridge-runtime.ts'

test('Codex discovery preserves new generations, Luna variants, and availability flags', async () => {
  const ids = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna', 'future-model']
  const catalog = await fetchCodexBridgeModelCatalog({}, {
    env: { CODEX_HOME: '/tmp/radius-model-discovery-test' },
    createClient: () => ({
      initialize: async () => ({} as never),
      request: async () => ({
        data: [
          ...ids.map((id, index) => ({
            id, model: id, displayName: id, isDefault: index === 0,
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: index === 0 ? 'ultra' : 'high' }],
          })),
          { id: 'hidden-model', hidden: true },
          { id: 'unavailable-model', available: false },
        ],
      }) as never,
      close: () => {},
    }),
  })
  const visible = catalog.models.filter((model) => !model.hidden && model.available !== false)
  assert.deepEqual(visible.map((model) => model.runtimeModelId), ids)
  assert.deepEqual(visible.map((model) => model.label), ['GPT-6.2 Sol', 'GPT-6.2 Astra', 'GPT-6.1 Sol', 'GPT-6.1 Terra', 'GPT-6 Astra', 'GPT-6 Sol', 'GPT-6 Luna', 'GPT-5.6 Luna', 'future-model'])
  assert.equal(catalog.providerDefaultModel, 'codex-bridge/gpt-6.2-sol')
  assert.deepEqual(visible[0].supportedThinkingLevels, ['low', 'ultra'])
  assert.deepEqual(visible[3].supportedThinkingLevels, ['low', 'high'])
})

test('GPT-6.3 Astra is selectable only when Codex discovery offers it', async () => {
  const slug = 'gpt-6.3-astra'
  const astra = { id: slug, model: slug, displayName: 'GPT-6.3 Astra', isDefault: true }
  const otherModel = { id: 'gpt-6.2-sol', model: 'gpt-6.2-sol' }
  const cases = [
    { scenario: 'offered', models: [astra], expected: true },
    { scenario: 'omitted', models: [], expected: false },
    { scenario: 'hidden', models: [{ ...astra, hidden: true }], expected: false },
    { scenario: 'unavailable', models: [{ ...astra, available: false }], expected: false },
  ]

  for (const { scenario, models, expected } of cases) {
    const catalog = await fetchCodexBridgeModelCatalog({ setupLaneId: 'codex-cli' }, {
      env: { CODEX_HOME: '/tmp/radius-model-discovery-test' },
      createClient: () => ({
        initialize: async () => ({} as never),
        request: async () => ({ data: [otherModel, ...models] }) as never,
        close: () => {},
      }),
    })
    const discovered = catalog.models.find((model) => model.runtimeModelId === slug)
    assert.equal(Boolean(discovered && !discovered.hidden && discovered.available !== false), expected, scenario)
    assert.equal(catalog.defaultModel, expected ? `codex-bridge/${slug}` : 'codex-bridge/gpt-6.2-sol', scenario)
    if (expected) assert.equal(discovered?.label, 'GPT-6.3 Astra')
    if (scenario === 'omitted') assert.equal(discovered, undefined)
  }

  assert.equal(createCodexBridgeModelCatalog().models.some((model) => model.runtimeModelId === slug), false)
})

test('an empty successful CLI response does not become a fabricated Astra catalog', async () => {
  await assert.rejects(fetchCodexBridgeModelCatalog({}, {
    env: { CODEX_HOME: '/tmp/radius-model-discovery-test' },
    createClient: () => ({
      initialize: async () => ({} as never),
      request: async () => ({ data: [] }) as never,
      close: () => {},
    }),
  }), /no visible models/)
})

test('Codex model discovery paginates without injecting or reordering models', async () => {
  const root = await mkdtemp(join(tmpdir(), 'radius-codex-model-catalog-'))
  const home = join(root, 'api-key')
  const cursors: Array<string | null> = []
  let closed = false
  let clientEnv: NodeJS.ProcessEnv | undefined
  try {
    await mkdir(home, { recursive: true })
    await writeFile(join(home, 'config.toml'), [
      'model = "gpt-5.6-sol"',
      'model_provider = "azure"',
      '[model_providers.azure]',
      'name = "Azure OpenAI"',
      'base_url = "https://tenant.openai.azure.com/openai/v1?api-version=secret"',
      'env_key = "AZURE_RADIUS_KEY"',
      '',
    ].join('\n'))

    const catalog = await fetchCodexBridgeModelCatalog({
      setupLaneId: 'codex-api-key',
      secretValues: { apiKey: 'encrypted-secret' },
    }, {
      env: {
        BROWSER_SHELL_RADIUS_CODEX_HOME: root,
        AZURE_RADIUS_KEY: 'ambient-secret',
      },
      createClient: ({ env }) => {
        clientEnv = env
        return {
          initialize: async () => ({} as never),
          request: async (_method, params) => {
            const cursor = (params as { cursor?: string | null }).cursor ?? null
            cursors.push(cursor)
            if (cursor === null) {
              return {
                data: [
                  {
                    id: 'gpt-5.6-terra',
                    model: 'gpt-5.6-terra',
                    displayName: 'GPT-5.6-Terra (Azure)',
                    description: 'Configured Azure Terra deployment',
                    hidden: false,
                    isDefault: true,
                    supportedReasoningEfforts: [
                      { reasoningEffort: 'minimal', description: 'No reasoning' },
                      { reasoningEffort: 'high', description: 'High reasoning' },
                    ],
                    serviceTiers: [{ id: 'priority', name: 'Priority', description: 'Priority processing' }],
                  },
                  { id: 'hidden', model: 'hidden', hidden: true },
                ],
                nextCursor: 'page-2',
              } as never
            }
            return {
              data: [
                { id: 'gpt-5.6-terra', model: 'gpt-5.6-terra', displayName: 'Duplicate', hidden: false },
                  {
                    id: 'gpt-5.6-sol',
                    model: 'gpt-5.6-sol',
                    displayName: 'GPT-5.6-Sol (Azure)',
                    hidden: false,
                    supportedReasoningEfforts: [
                      { reasoningEffort: 'high', description: 'High reasoning' },
                      { reasoningEffort: 'ultra', description: 'Ultra reasoning' },
                    ],
                    additionalSpeedTiers: ['priority'],
                },
                {
                  id: 'gpt-5.6-luna',
                  model: 'gpt-5.6-luna',
                  displayName: 'GPT-5.6-Luna (Azure)',
                  hidden: false,
                },
                { id: 'gpt-5.5', model: 'gpt-5.5', displayName: 'GPT-5.5', hidden: false },
              ],
              nextCursor: null,
            } as never
          },
          close: () => {
            closed = true
          },
        }
      },
    })

    assert.deepEqual(cursors, [null, 'page-2'])
    assert.equal(closed, true)
    assert.equal(clientEnv?.AZURE_RADIUS_KEY, 'encrypted-secret')
    assert.equal(clientEnv?.OPENAI_API_KEY, undefined)
    assert.equal(catalog.credentialSource, CODEX_BRIDGE_API_KEY_CREDENTIAL_SOURCE)
    assert.equal(catalog.schemaVersion, AGENT_HARNESS_MODEL_CATALOG_SCHEMA_VERSION)
    assert.match(catalog.cacheFingerprint ?? '', /^[a-f0-9]{24}$/)
    assert.equal(catalog.defaultModel, 'codex-bridge/gpt-5.6-sol')
    assert.equal(catalog.nativeConfigDefaultModel, 'codex-bridge/gpt-5.6-sol')
    assert.equal(catalog.providerDefaultModel, 'codex-bridge/gpt-5.6-terra')
    assert.deepEqual(catalog.models.map((model) => model.id), [
      'codex-bridge/gpt-5.6-terra',
      'codex-bridge/hidden',
      'codex-bridge/gpt-5.6-sol',
      'codex-bridge/gpt-5.6-luna',
      'codex-bridge/gpt-5.5',
    ])
    assert.equal(catalog.models[0]?.label, 'GPT-5.6 Terra (Azure)')
    assert.deepEqual(catalog.models[0]?.supportedThinkingLevels, ['off', 'high'])
    assert.equal(catalog.models[0]?.supportsPrioritySpeed, true)
    assert.equal(catalog.models[0]?.rank, undefined)
    assert.equal(catalog.models[1]?.hidden, true)
    assert.equal(catalog.models[2]?.supportsPrioritySpeed, true)
    assert.equal(catalog.models[2]?.label, 'GPT-5.6 Sol (Azure)')
    assert.deepEqual(catalog.models[2]?.supportedThinkingLevels, ['high', 'ultra'])
    assert.equal(catalog.models[2]?.rank, 'Default')
    assert.equal(catalog.models[3]?.label, 'GPT-5.6 Luna (Azure)')
    assert.deepEqual(
      catalog.models
        .filter((model) => model.hidden !== true)
        .map((model) => model.canonicalModelId),
      ['gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-5.6-luna', 'gpt-5.5'],
    )
    assert.doesNotMatch(JSON.stringify(catalog), /encrypted-secret/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Codex CLI catalog does not advertise a configured model omitted by discovery', async () => {
  const home = await mkdtemp(join(tmpdir(), 'radius-codex-cli-model-catalog-'))
  let clientCreated = false
  let closed = false
  try {
    await writeFile(join(home, 'config.toml'), 'model = "gpt-6-astra"\n')
    const catalog = await fetchCodexBridgeModelCatalog({
      setupLaneId: 'codex-cli',
    }, {
      env: { CODEX_HOME: home },
      createClient: () => {
        clientCreated = true
        return {
          initialize: async () => ({} as never),
          request: async () => ({
            data: [
              {
                id: 'gpt-5.6-luna',
                model: 'gpt-5.6-luna',
                displayName: 'GPT-5.6-Luna (Azure)',
                description: 'Configured Azure Luna deployment',
                isDefault: true,
              },
              { id: 'gpt-5.5', model: 'gpt-5.5', displayName: 'gpt-5.5', hidden: false },
              { id: 'gpt-5.4', model: 'gpt-5.4', displayName: 'gpt-5.4', hidden: false },
              { id: 'gpt-5.4-mini', model: 'gpt-5.4-mini', displayName: 'GPT-5.4-Mini', hidden: false },
              { id: 'gpt-5.3-codex', model: 'gpt-5.3-codex', displayName: 'gpt-5.3-codex', hidden: false },
              { id: 'gpt-5.2', model: 'gpt-5.2', displayName: 'gpt-5.2', hidden: false },
            ],
            nextCursor: null,
          }) as never,
          close: () => {
            closed = true
          },
        }
      },
    })
    assert.equal(clientCreated, true)
    assert.equal(closed, true)
    assert.equal(catalog.credentialSource, CODEX_BRIDGE_CONFIG_CREDENTIAL_SOURCE)
    assert.equal(catalog.defaultModel, 'codex-bridge/gpt-5.6-luna')
    assert.equal(catalog.nativeConfigDefaultModel, undefined)
    assert.deepEqual(catalog.models.map((model) => model.label), [
      'GPT-5.6 Luna (Azure)',
      'GPT-5.5',
      'GPT-5.4',
      'GPT-5.4 Mini',
      'GPT-5.3 Codex',
      'GPT-5.2',
    ])
    assert.equal(catalog.models[0]?.rank, 'Default')
    assert.equal(catalog.models[1]?.rank, undefined)
    assert.equal(catalog.models.some((model) => model.nativeConfigurationDefaults), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('Codex API-key discovery failures leave the source-specific static catalog available', async () => {
  let closed = false
  await assert.rejects(fetchCodexBridgeModelCatalog({
    setupLaneId: 'codex-api-key',
  }, {
    env: { BROWSER_SHELL_RADIUS_CODEX_HOME: '/tmp/radius-codex-home' },
    createClient: () => ({
      initialize: async () => {
        throw new Error('app-server unavailable')
      },
      request: async () => ({}) as never,
      close: () => {
        closed = true
      },
    }),
  }), /app-server unavailable/)
  assert.equal(closed, true)

  const fallback = createCodexBridgeModelCatalog({
    agentHarnessActiveSetupLanes: { codex: 'codex-api-key' },
  })
  assert.equal(fallback.defaultModel, CODEX_BRIDGE_DEFAULT_RUNTIME_MODEL_ID)
  assert.deepEqual(fallback.models.map((model) => model.id), [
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
  assert.equal(fallback.models.some((model) => model.nativeConfigurationDefaults), false)
  assert.deepEqual(
    fallback.models
      .filter((model) => ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra'].includes(model.canonicalModelId ?? ''))
      .map((model) => model.canonicalModelId),
    ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra'],
  )
})
