import type { RadiusAgentHostBrowserHarnessContext } from '@shared/agent-runtime/agent-host-contracts'
import { browserHarnessToolResult, toolText } from './redaction.ts'
import { createBrowserHarnessRpcExecutor, type BrowserHarnessRpcEndpoint } from './rpc.ts'
import {
  createBrowserHarnessToolDefinitions,
  createFigmaBrowserToolDefinitions,
} from './tool-factory.ts'
import type { ToolDefinition, ToolResult, ToolResultContent } from './types.ts'
import { createChatInspectorTools } from './inspector-tools'

function executeBrowserHarnessToolWithContext(
  context: RadiusAgentHostBrowserHarnessContext,
): (method: string, params: Record<string, unknown> | undefined) => Promise<ToolResult> {
  return async (method, params) => {
    const { browserHarnessService } = await import('@main/features/browser-harness/rpc/browser-harness-service.ts')
    return browserHarnessToolResult(await browserHarnessService.handleRpc({
      method,
      params: {
        input: params || {},
        context,
      },
    }))
  }
}

export interface RadiusBrowserToolDefinitionOptions {
  // Endpoint of the main process's browser-harness RPC server. REQUIRED whenever the
  // tools execute outside the Electron main process (the external agent-harness worker
  // hosting codex/cursor): the in-process executor imports browser-harness-service,
  // which imports electron and cannot load in a plain Node process.
  rpc?: BrowserHarnessRpcEndpoint
}

export function createRadiusBrowserToolDefinitions(
  context: RadiusAgentHostBrowserHarnessContext,
  options?: RadiusBrowserToolDefinitionOptions,
): ToolDefinition[] {
  const executor = options?.rpc
    ? createBrowserHarnessRpcExecutor(options.rpc, () => ({ ...context }))
    : executeBrowserHarnessToolWithContext(context)
  return [
    ...createBrowserHarnessToolDefinitions(executor),
    ...createFigmaBrowserToolDefinitions(executor),
    ...createChatInspectorTools(executor),
  ]
}

export function imageUrlFromToolContent(content: ToolResultContent): string | null {
  if (
    content.type !== 'image' ||
    typeof content.mimeType !== 'string' ||
    typeof content.data !== 'string' ||
    !content.mimeType.startsWith('image/') ||
    !content.data.trim()
  ) {
    return null
  }
  if (/^data:/i.test(content.data)) return content.data
  return `data:${content.mimeType};base64,${content.data}`
}

export function textFromToolResult(result: ToolResult): string {
  const text = (result.content ?? [])
    .filter((content): content is ToolResultContent & { type: 'text'; text: string } =>
      content.type === 'text' && typeof content.text === 'string',
    )
    .map((content) => content.text)
    .join('\n')
    .trim()
  return text || toolText(result.details ?? result)
}
