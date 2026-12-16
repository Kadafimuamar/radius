import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { CODEX_BRIDGE_API_KEY_CREDENTIAL_SOURCE } from '@shared/codex/codex-bridge-runtime'
import type { ToolDefinition } from '@main/lib/browser-use/types.ts'
import { HOSTED_WEB_SEARCH_TOOL_DEFINITION } from '@main/lib/web-search/web-search-tool.ts'

import type { CodexBridgeResolvedNativeConfig } from './native-config.ts'

/** Dynamic tools that only read, so plan mode keeps them callable. */
export const CODEX_PLAN_MODE_DYNAMIC_TOOLS: ReadonlySet<string> = new Set([HOSTED_WEB_SEARCH_TOOL_DEFINITION.name])

/** A search that has not answered by now is abandoned. Typical calls take under 10s. */
export const CODEX_WEB_SEARCH_TIMEOUT_MS = 60_000

async function readApiKey(nativeConfig: CodexBridgeResolvedNativeConfig): Promise<string | null> {
  const fromEnv = nativeConfig.env[nativeConfig.apiKeyEnvVar]?.trim()
  if (fromEnv) return fromEnv
  try {
    const auth = JSON.parse(await readFile(path.join(nativeConfig.homePath, 'auth.json'), 'utf8')) as Record<string, unknown>
    const fromAuth = auth[nativeConfig.apiKeyEnvVar]
    return typeof fromAuth === 'string' && fromAuth.trim() ? fromAuth.trim() : null
  } catch {
    return null
  }
}

/**
 * The provider's Responses endpoint: `/responses` appended to the base URL's
 * path, keeping any query string (Azure configs carry `?api-version=...`).
 */
export function codexResponsesUrl(baseUrl: string): string | null {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/responses`
  return url.toString()
}

/**
 * A `web_search` dynamic tool for Codex runs on an API-key provider (the Azure
 * lane). Codex does not hand its own hosted web search to gpt-6.1-sol or
 * gpt-5.6-sol on that lane: it declares their tools in-band and leaves search
 * out, although the provider's Responses API serves it. The agent therefore
 * had no search at all (0 calls in 250 tasks on
 * fleet-250-1111-gpt61sol-900s-r1). This registers Radius's existing search
 * tool against the same endpoint and key the run already uses.
 *
 * Codex takes dynamic tools on `thread/start` only, so a conversation started
 * before this tool existed keeps its original tool list when resumed; search
 * reaches new conversations.
 *
 * RADIUS_CODEX_WEB_SEARCH=0 turns it off.
 */
export async function createCodexApiKeyWebSearchToolDefinition(
  nativeConfig: CodexBridgeResolvedNativeConfig,
  currentModelId: () => string,
): Promise<ToolDefinition | null> {
  if (nativeConfig.env.RADIUS_CODEX_WEB_SEARCH === '0') return null
  if (nativeConfig.credentialSource !== CODEX_BRIDGE_API_KEY_CREDENTIAL_SOURCE) return null
  const url = nativeConfig.providerBaseUrl ? codexResponsesUrl(nativeConfig.providerBaseUrl) : null
  if (!url) return null
  const apiKey = await readApiKey(nativeConfig)
  if (!apiKey) return null
  const isAzure = /azure/i.test(`${nativeConfig.providerId} ${url}`)
  const headers: Record<string, string> = {
    ...(isAzure ? { 'api-key': apiKey } : { Authorization: `Bearer ${apiKey}` }),
    accept: 'text/event-stream',
    'content-type': 'application/json',
  }
  return {
    ...HOSTED_WEB_SEARCH_TOOL_DEFINITION,
    execute: async (toolCallId, params, signal, onUpdate) => {
      const deadline = AbortSignal.timeout(CODEX_WEB_SEARCH_TIMEOUT_MS)
      const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
      const result = await HOSTED_WEB_SEARCH_TOOL_DEFINITION.execute(
        toolCallId,
        params,
        combined,
        onUpdate,
        { hostedSearchTransport: { url, modelId: currentModelId(), headers } },
      )
      // The stream reader swallows a body read that is cut short, so a search
      // interrupted after its headers arrived would come back as an empty
      // success and the agent would take "no results" as the answer.
      if (combined.aborted) {
        throw new Error(deadline.aborted
          ? `web_search timed out after ${CODEX_WEB_SEARCH_TIMEOUT_MS / 1000}s. Try again or narrow the query.`
          : 'web_search was cancelled.')
      }
      return result
    },
  }
}
