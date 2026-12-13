import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'

type MessageKey<M extends SDKMessage = SDKMessage> = M extends { type: 'system'; subtype: infer S extends string }
  ? `system/${S}` : M['type']

/** Audit of SDK 0.3.330. Partial means some payload semantics need separate work. */
export const CLAUDE_CODE_MESSAGE_COVERAGE = {
  assistant: 'partial: text, reasoning, tools, superseded-message retraction; usage_report is not rendered',
  user: 'partial: tool results; replay acknowledgements are not user rows',
  result: 'partial: turn completion and errors; cumulative cost/modelUsage not rendered',
  stream_event: 'normalized: incremental text, reasoning, tool arguments',
  tool_progress: 'normalized: elapsed tool activity',
  auth_status: 'partial: errors shown; authentication progress remains CLI-owned',
  rate_limit_event: 'normalized: warnings, denials, extra usage and limit scope',
  tool_use_summary: 'not-rendered: duplicates individual tool rows',
  prompt_suggestion: 'unsupported: no Claude next-prompt suggestion surface',
  conversation_reset: 'unsupported: remote worker transcript replacement',
  'system/init': 'partial: session identity and plugin errors; remaining metadata not rendered',
  'system/api_retry': 'normalized: nonterminal retry status',
  'system/control_request_progress': 'partial: retry status; control request owned by SDK',
  'system/model_refusal_fallback': 'normalized: notice, exact transcript retraction, original-prompt edit/retry',
  'system/model_refusal_no_fallback': 'normalized: notice and original-prompt edit/retry',
  'system/local_command_output': 'normalized: command output notice',
  'system/hook_started': 'normalized: hook tool row',
  'system/hook_progress': 'not-rendered: running hook already visible',
  'system/hook_response': 'normalized: hook outcome',
  'system/plugin_install': 'unsupported: no plugin-install progress surface',
  'system/task_started': 'normalized: task row and session registry',
  'system/task_updated': 'normalized: task label and status',
  'system/task_progress': 'normalized: live task activity',
  'system/task_notification': 'normalized: task completion and turn hold release',
  'system/background_tasks_changed': 'normalized: active membership reconciliation, ambient filtering, neutral row settlement and hold recovery',
  'system/thinking_tokens': 'normalized: starts thinking activity without rendering token counts',
  'system/session_state_changed': 'unsupported: remote session attention state',
  'system/session_writes_lost': 'not-rendered: native persistence warning emitted at process exit after the last result; retained in CLI stderr',
  'system/worker_shutting_down': 'unsupported: remote worker lifecycle',
  'system/commands_changed': 'unsupported: live slash-command catalog refresh',
  'system/notification': 'normalized: runtime notice',
  'system/files_persisted': 'not-rendered: remote file persistence bookkeeping',
  'system/memory_recall': 'not-rendered: recall bookkeeping',
  'system/elicitation_complete': 'not-rendered: SDK-managed MCP elicitation completion',
  'system/permission_denied': 'normalized: permission-rule denial notice',
  'system/mirror_error': 'unsupported: remote mirror failure',
  'system/informational': 'normalized: visible banners; transcript-only info suppressed',
  'system/compact_boundary': 'normalized: compaction completion',
  'system/status': 'partial: request activity and compaction; session permission mode remains manager-owned',
} satisfies Record<MessageKey, string>

/** Emitted by the live 2.1.286 CLI but absent from its exported SDKMessage union. */
export const CLAUDE_CODE_OBSERVED_MESSAGE_COVERAGE = {
  command_lifecycle: 'not-rendered: queued/started/completed input acknowledgements; result queue count owns turn completion',
} as const
