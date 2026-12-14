import { APP_GENERATION_POLICY, AppContractError, type JsonObject } from '../../../shared/apps/contract'
import { appHtmlFailure, parseAppHtmlOutput } from '../../lib/agent-runtime/extensions/app-html'
import type { RuntimeManagedAgentExtension } from '../../lib/agent-runtime/extensions/types'
import type { AppHostPorts, AppGenerationStatus } from './runtime'

type Harness = Pick<RuntimeManagedAgentExtension, 'id' | 'metadata' | 'appHtml'>
export interface AppAgentHostOptions {
  /** Host registry only. Never supplied by app code or resolved from PATH. */
  listHarnesses(): Promise<readonly Harness[]>
}

/** Generic agent.run adapter. The app owns its workflow and selected harness
 * ID in user-approved instance configuration. The harness owns auth and the
 * agent loop; Apps never reads credentials or falls back to interactive chat. */
export function createAppAgentHost(options: AppAgentHostOptions): Pick<AppHostPorts, 'agentAvailable' | 'generationStatus' | 'generate'> {
  function selected(configuration: JsonObject, harnesses: readonly Harness[]): Harness | undefined {
    const id = configuration.agentHarnessId
    return typeof id === 'string' && id.length > 0 && id.length <= 200
      ? harnesses.find(harness => harness.id === id) : undefined
  }
  async function inspect(configuration: JsonObject): Promise<{ status: AppGenerationStatus; harness?: Harness }> {
    const harnesses = await options.listHarnesses()
    const agents = harnesses.map(h => ({ id: h.id, label: h.metadata?.label ?? h.id }))
    const harness = selected(configuration, harnesses)
    const base = { agents, selectedAgent: harness ? { id: harness.id, label: harness.metadata?.label ?? harness.id } : null }
    if (!harness) return { status: { ...base, available: false, unavailable: configuration.agentHarnessId
      ? 'The selected agent is no longer registered. Choose an agent in native Apps configuration; no fallback will run.'
      : 'Choose an agent in native Apps configuration (agentHarnessId). Its existing native sign-in will be used; the app never receives credentials.' } }
    if (harness.appHtml?.version !== 1 || !harness.appHtml.check || !harness.appHtml.subscriptionAuth) return { status: { ...base, available: false,
      unavailable: 'The selected agent does not support isolated app generation using subscription authentication.' } }
    try {
      await harness.appHtml.check({ ...APP_GENERATION_POLICY })
      return { harness, status: { ...base, available: true, unavailable: null } }
    } catch (error) {
      return { status: { ...base, available: false, unavailable: appHtmlFailure(error).error.message } }
    }
  }
  return {
    agentAvailable: true, // Port exists; per-instance readiness is checked below.
    generationStatus: async configuration => (await inspect(configuration)).status,
    async generate(input) {
      const cancelled = () => { if (input.signal.aborted) throw new AppContractError('CANCELLED', 'App generation was cancelled') }
      cancelled()
      // Recheck at execution, not only discovery/admission. Use the admitted
      // configuration snapshot, never the current foreground/default agent.
      const { status, harness } = await inspect(input.configuration ?? {})
      cancelled()
      if (!status.available || !harness?.appHtml) throw new AppContractError('CAPABILITY_UNAVAILABLE', status.unavailable ?? 'Selected agent is unavailable')
      if ((await options.listHarnesses()).find(h => h.id === harness.id) !== harness) throw new AppContractError('CAPABILITY_UNAVAILABLE', 'Selected agent changed before execution')
      cancelled()
      try {
        const output = await harness.appHtml.generate({ runId: input.runId, appId: input.appId,
          prompt: input.prompt, untrustedContext: input.context, scratchDirectory: input.scratchDirectory,
          ...(input.usageBudget ? { usageBudget: { ...input.usageBudget } } : { ...APP_GENERATION_POLICY }), signal: input.signal })
        cancelled()
        return parseAppHtmlOutput(output)
      } catch (error) {
        const safe = appHtmlFailure(error).error
        throw new AppContractError(safe.code, safe.message)
      }
    },
  }
}
