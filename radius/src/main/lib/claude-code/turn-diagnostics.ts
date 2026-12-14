import type { HookCallback, Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import {
  diagnosticErrorCategory,
  emitTurnDiagnostic,
  type TurnRuntimeDiagnostic,
} from '../observability/agent-turn-diagnostics'

/** Compose passive hooks without changing user hooks or permission decisions. */
export function withClaudeTurnDiagnostics(options: Options, emit: (signal: TurnRuntimeDiagnostic) => void): Options {
  // Agent/Task calls are replaced by child lifecycle receipts with different IDs.
  // Their hook IDs cannot be settled by canonical tool completion.
  const hook: HookCallback = async (input) => {
    if (!input.agent_id && (input.hook_event_name === 'PreToolUse' || input.hook_event_name === 'PostToolUse' || input.hook_event_name === 'PostToolUseFailure') && !['ToolSearch', 'Agent', 'Task'].includes(input.tool_name)) {
      const args = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input as Record<string, unknown> : {}
      emitTurnDiagnostic(emit, {
        kind: input.hook_event_name === 'PreToolUse' ? 'tool.pre-execution' : 'tool.result',
        toolId: input.tool_use_id,
        toolName: input.tool_name,
        command: args.command,
        timeoutMs: typeof args.timeout === 'number' ? args.timeout : undefined,
        background: typeof args.run_in_background === 'boolean' ? args.run_in_background : undefined,
        ...(input.hook_event_name === 'PostToolUseFailure' ? { errorCategory: diagnosticErrorCategory(input.error) } : {}),
      })
    }
    return {}
  }
  return {
    ...options,
    hooks: {
      ...options.hooks,
      PreToolUse: [...(options.hooks?.PreToolUse ?? []), { hooks: [hook] }],
      PostToolUse: [...(options.hooks?.PostToolUse ?? []), { hooks: [hook] }],
      PostToolUseFailure: [...(options.hooks?.PostToolUseFailure ?? []), { hooks: [hook] }],
    },
    stderr: (data) => {
      emitTurnDiagnostic(emit, { kind: 'sdk.stderr', byteCount: Buffer.byteLength(data) })
      options.stderr?.(data)
    },
  }
}

function assistantFailureCategory(code: string): string {
  switch (code) {
    case 'authentication_failed':
    case 'cloud_credential_error':
    case 'oauth_org_not_allowed': return 'authentication'
    case 'billing_error': return 'billing'
    case 'rate_limit': return 'rate-limit'
    case 'model_not_found': return 'model-unavailable'
    case 'server_error': return 'server-error'
    case 'invalid_request': return 'invalid-request'
    case 'max_output_tokens': return 'output-limit'
    case 'overloaded': return 'overloaded'
    default: return 'unknown'
  }
}

export function claudeMessageDiagnostic(message: SDKMessage): TurnRuntimeDiagnostic {
  return {
    kind: 'sdk.received',
    messageType: message.type,
    ...(message.type === 'result' ? { resultIsError: message.is_error } : {}),
    ...(message.type === 'assistant' && message.error ? { errorCategory: assistantFailureCategory(message.error) } : {}),
    messageSubtype: 'subtype' in message ? message.subtype : undefined,
    // Bash heartbeats can use a task ID and put the original call in parent.
    // The transcript intentionally suppresses these; retain their liveness here.
    ...(message.type === 'tool_progress' ? { toolId: message.parent_tool_use_id || message.tool_use_id, heartbeat: message.heartbeat === true, hasParentTool: Boolean(message.parent_tool_use_id) } : {}),
    ...(message.type === 'system' && message.subtype === 'init' ? { runtimeVersion: message.claude_code_version } : {}),
  }
}
