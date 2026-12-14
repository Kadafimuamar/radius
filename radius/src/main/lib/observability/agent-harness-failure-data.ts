import type { TurnStallState } from './agent-turn-stall-monitor'
import { boundedFailureCategory, diagnosticErrorCategory, diagnosticExitCode, diagnosticId, diagnosticMessageType } from './agent-turn-diagnostics'
import type { BrowserShellChatEndPayload } from '@shared/chat/contracts'
import { selectHarnessFailureDetails } from '@shared/chat/harness-failure'

export interface HarnessFailureContext {
  requestId: string
  runId: string
  turnId: string
  conversationId: string
  provider: string
  model: string
}

export function buildHarnessFailureReport(payload: BrowserShellChatEndPayload, context: HarnessFailureContext) {
  if (payload.ok || payload.reason === 'aborted') return null
  const failure = selectHarnessFailureDetails(payload.harnessFailure)
  if (!failure) return null
  const { sqliteDiagnostics, ...terminalFailure } = failure
  const sqliteExtra: Record<string, unknown> = {}
  if (sqliteDiagnostics) {
    sqliteExtra.sqliteChildPid = sqliteDiagnostics.childPid
    sqliteExtra.sqliteHostPid = sqliteDiagnostics.hostPid
    for (const snapshot of sqliteDiagnostics.snapshots) {
      const prefix = snapshot.stage === 'startup-wait' ? 'sqliteStartup' : 'sqliteFailure'
      const { processes, files, ...metadata } = snapshot
      // Keep arrays at extra's top level: SDK default depth would collapse the
      // nested snapshot -> processes -> files structure before it reaches Relay.
      sqliteExtra[prefix] = metadata
      sqliteExtra[`${prefix}Processes`] = processes?.map((proc) => ({ ...proc, files: proc.files.join(',') }))
      sqliteExtra[`${prefix}Files`] = files
    }
  }
  return {
    message: failure.failureCode === 'sqlite_state_init_failed'
      ? 'Codex local SQLite initialization failed'
      : 'Codex app-server exited before turn completion',
    options: {
      level: 'error' as const,
      tags: {
        component: 'agent-harness-failure',
        provider: context.provider,
        failureCode: failure.failureCode,
        phase: failure.phase,
      },
      // Correlation comes from main's active turn, never the worker's extras.
      extra: { ...terminalFailure, ...sqliteExtra, ...context },
      fingerprint: ['agent-harness-failure', context.provider, failure.failureCode, failure.phase],
    },
  }
}

export interface ClaudeFailureContext {
  sdk: TurnStallState['sdk']
  durationMs: number
}

/** Only main's opaque run ID and bounded values may leave this boundary. */
export function buildClaudeFailureReport(payload: BrowserShellChatEndPayload, runId: string, { sdk, durationMs }: ClaudeFailureContext) {
  if (payload.ok || payload.reason === 'aborted') return null
  const category = boundedFailureCategory(sdk.errorCategory)
  const failureCode = category === 'unknown' ? diagnosticErrorCategory(payload.message) : category
  const resultSubtype = sdk.messageType === 'result' ? diagnosticMessageType(sdk.messageSubtype, true) : null
  const phase = resultSubtype ? 'result' : sdk.messageCount ? 'stream' : 'startup'
  return {
    message: 'Claude Code turn failed',
    options: {
      level: 'error' as const,
      tags: { component: 'agent-harness-failure', provider: 'claude-code', failureCode, phase },
      fingerprint: ['agent-harness-failure', 'claude-code', failureCode, phase],
      extra: {
        runId: diagnosticId(runId),
        durationMs: Math.max(0, durationMs),
        resultSubtype,
        resultIsError: resultSubtype && typeof sdk.resultIsError === 'boolean' ? sdk.resultIsError : null,
        exitCode: diagnosticExitCode({ exitCode: sdk.exitCode }) ?? diagnosticExitCode(payload.message) ?? null,
      },
    },
  }
}
