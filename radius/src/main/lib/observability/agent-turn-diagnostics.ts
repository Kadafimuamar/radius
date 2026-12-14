import { normalizeBrowserTelemetryTool } from '@inspector/contracts'
import { createHash } from 'node:crypto'

/** Diagnostics never contain prompts, arbitrary command arguments or output. */
export interface TurnRuntimeDiagnostic {
  kind: 'sdk.metadata' | 'sdk.received' | 'sdk.normalized' | 'sdk.delivered' | 'sdk.stderr' | 'sdk.error' | 'sdk.closed' | 'tool.pre-execution' | 'tool.result' | 'interrupt.requested'
  messageType?: string
  messageSubtype?: string
  resultIsError?: boolean
  canonicalCount?: number
  toolId?: string
  toolName?: string
  command?: unknown
  timeoutMs?: number
  background?: boolean
  errorCategory?: string
  exitCode?: number
  byteCount?: number
  runtimeVersion?: string
  heartbeat?: boolean
  hasParentTool?: boolean
}

/** Observability must never change tool permissions, delivery or settlement. */
export function emitTurnDiagnostic(emit: ((signal: TurnRuntimeDiagnostic) => void) | undefined, signal: TurnRuntimeDiagnostic): void {
  try { emit?.(signal) } catch { /* Keep diagnostics outside the execution contract. */ }
}

const MESSAGE_TYPES = new Set(['assistant', 'user', 'result', 'system', 'stream_event', 'tool_progress', 'tool_use_summary', 'rate_limit_event', 'auth_status'])
const SUBTYPES = new Set(['init', 'notification', 'informational', 'status', 'api_retry', 'task_started', 'task_progress', 'task_notification', 'task_updated', 'background_tasks_changed', 'hook_started', 'hook_progress', 'hook_response', 'control_request_progress', 'success', 'error_during_execution', 'error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries'])
const TOOLS = new Set(['MultiEdit', 'NotebookEdit', 'TaskStop', 'TodoWrite', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'CodexCommandExec', 'CodexApplyPatch', 'CodexMcpTool', 'CodexWebSearch', 'CodexPlan', 'Bash', 'Read', 'Write', 'Edit', 'Grep', 'Glob', 'Agent', 'Task', 'TaskOutput', 'WebFetch', 'WebSearch', 'Hook', 'Compaction', 'exec_command', 'write_stdin', 'browser_run', 'browser_navigate', 'browser_observe'])
const EXECUTABLES = new Set(['pnpm', 'npm', 'yarn', 'bun', 'node', 'python', 'python3', 'ruby', 'make', 'git', 'cargo', 'go', 'sleep', 'curl', 'wget', 'bash', 'sh', 'zsh', 'npx', 'pytest', 'vitest', 'jest', 'tsc', 'docker'])
const SUBCOMMANDS = new Set(['test', 'build', 'dev', 'start', 'install', 'ci', 'run', 'check', 'lint', 'status', 'diff', 'log', 'fetch', 'pull', 'push', 'checkout', 'exec', 'version', 'typecheck'])

export function diagnosticToolName(value: unknown): string {
  if (typeof value !== 'string') return 'unknown'
  const name = value.replace(/^.*[./]/, '')
  if (TOOLS.has(name)) return name
  const browser = normalizeBrowserTelemetryTool(name)
  return browser !== 'unknown' ? browser : value.startsWith('mcp__') ? 'mcp-tool' : 'other-tool'
}

export function diagnosticMessageType(value: unknown, subtype = false): string {
  return typeof value === 'string' && (subtype ? SUBTYPES : MESSAGE_TYPES).has(value) ? value : 'other'
}

export function diagnosticId(value: string): string {
  if (/^(?:(?:chat|turn|claude-run|codex-run)[:-])?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) return value
  return createHash('sha256').update(value).digest('hex').slice(0, 24)
}

export function diagnosticCommand(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const words = value.trim().split(/\s+/)
  const executable = words[0]
  if (!EXECUTABLES.has(executable)) return '[command omitted]'
  const subcommand = SUBCOMMANDS.has(words[1]) ? ` ${words[1]}` : ''
  return `${executable}${subcommand}${words.length > (subcommand ? 2 : 1) ? ' [arguments omitted]' : ''}`
}

export { boundedFailureCategory, diagnosticErrorCategory } from '../../../shared/observability/agent-failure-category'

export function diagnosticExitCode(error: unknown): number | undefined {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const value = /exited? (?:with )?(?:code|status)\s*[:=]?\s*(-?\d+)/i.exec(text)?.[1]
  const structured = typeof error === 'object' && error !== null && 'exitCode' in error ? error.exitCode : undefined
  const code = structured ?? Number(value)
  return typeof code === 'number' && Number.isInteger(code) && code >= -2147483648 && code <= 2147483647 ? code : undefined
}
