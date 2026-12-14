import type { AgentHarnessRuntimeProviderRuntimeCatalog } from '@shared/agent-runtime/harness-model-catalog'
import type { AgentHarnessExtensionDescriptor } from './plugin-types.ts'
import type {
  RuntimeManagedAgentExtension,
} from './types.ts'
import { ExternalAgentHarnessProcessManager } from './external-process-manager.ts'

type ExternalProcessRuntimeExtensionOptions = {
  descriptor: AgentHarnessExtensionDescriptor
  onProcessError?: (message: string) => void
}

export type ExternalProcessRuntimeManagedAgentExtension = RuntimeManagedAgentExtension & {
  shutdownExternalProcess(): Promise<void>
}

function fallbackCatalogForDescriptor(
  descriptor: AgentHarnessExtensionDescriptor,
): AgentHarnessRuntimeProviderRuntimeCatalog {
  const provider = descriptor.manifest.runtime.provider
  const label = descriptor.manifest.runtime.label ?? provider
  return {
    provider,
    harnessId: descriptor.manifest.id,
    label,
    shortLabel: label,
    defaultModel: 'unavailable',
    models: [{
      id: 'unavailable',
      label: 'Harness unavailable',
      disabled: true,
    }],
  }
}

export function createExternalProcessRuntimeExtension(
  options: ExternalProcessRuntimeExtensionOptions,
): ExternalProcessRuntimeManagedAgentExtension {
  const { descriptor } = options
  const manager = new ExternalAgentHarnessProcessManager({
    descriptor,
    onProcessError: options.onProcessError,
  })
  // Chat's worker can temporarily scope process.env and owns interactive turns.
  // App generation gets a separate lazy worker, and its failure must not disable chat.
  const appHtmlManager = new ExternalAgentHarnessProcessManager({ descriptor, appHtmlOnly: true })

  return {
    id: descriptor.manifest.id,
    provider: descriptor.manifest.runtime.provider,
    rawAdapter: descriptor.manifest.runtime.rawAdapter,
    metadata: {
      label: descriptor.manifest.runtime.label,
      harness: descriptor.manifest.runtime.harness,
    },
    // Lazy external-process proxy. The manager negotiates v1 before sending any generation input.
    appHtml: { version: 1, subscriptionAuth: true, check: (budget) => appHtmlManager.checkAppHtml(budget),
      generate: (input) => appHtmlManager.generateAppHtml(input) },
    models: {
      list: (input = {}) =>
        descriptor.modelCatalog?.(input)
        ?? descriptor.manifest.runtimeCatalog
        ?? fallbackCatalogForDescriptor(descriptor),
      fetch: async (input = {}) => {
        const catalog = await manager.listModels({ ...input, refresh: true })
        if (!catalog) throw new Error(`Harness ${descriptor.manifest.id} did not return a model catalog.`)
        return catalog
      },
    },
    settings: {
      status: async (input = {}) => {
        const status = await manager.getSettingsStatus(input)
        return status ?? {
          connected: false,
          credentialSource: 'none',
          credentialType: 'none',
        }
      },
      submit: (input) => manager.submitSettings(input),
      clear: (input) => manager.clearSettings(input),
      execute: (input) => manager.executeSettingsAction(input),
    },
    auth: {
      status: (input = {}) => manager.getSettingsStatus(input).then((status) => status ?? {
        connected: false,
        credentialSource: 'none',
        credentialType: 'none',
      }),
      saveApiKey: (input) => manager.submitSettings({
        setupLaneId: input.setupLaneId,
        values: {},
        secretValues: { apiKey: input.apiKey },
      }),
      clear: (input) => manager.clearSettings(input),
    },
    ...(descriptor.manifest.capabilities?.includes('chat.plan.respond')
      ? { plan: { respond: (input) => manager.respondToPlan(input) } }
      : {}),
    ...(descriptor.manifest.capabilities?.includes('permissions.radius-ui')
      ? { permissions: { respond: (input) => manager.respondToPermission(input) } }
      : {}),
    turn: {
      start: async (input) => {
        await manager.startTurn({
          requestId: input.requestId,
          chatId: input.chatId,
          cwd: input.cwd,
          secrets: input.environment ? { env: input.environment } : undefined,
          secretValues: input.secretValues,
          request: input.request,
          runId: input.runId,
          browserHarnessControlLease: input.browserHarnessControlLease,
          browserHarnessRpc: input.browserHarnessRpc,
          radiusProductSkillPaths: input.radiusProductSkillPaths,
          radiusProductSkillPluginPaths: input.radiusProductSkillPluginPaths,
        }, input.sink)
      },
      steer: (input) => manager.steerTurn(input),
      abort: (input) => manager.abortTurn(input),
    },
    shutdownExternalProcess: async () => {
      await Promise.all([manager.shutdown(), appHtmlManager.shutdown()])
    },
  }
}
