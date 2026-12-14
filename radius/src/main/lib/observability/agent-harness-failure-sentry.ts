import type { BrowserShellChatEndPayload } from '@shared/chat/contracts'
import {
  buildClaudeFailureReport,
  buildHarnessFailureReport,
  type ClaudeFailureContext,
  type HarnessFailureContext,
} from './agent-harness-failure-data.ts'
import { withSentryMain } from './sentry-runtime'

export function reportHarnessFailureToSentry(
  payload: BrowserShellChatEndPayload,
  context: HarnessFailureContext,
  claude?: ClaudeFailureContext,
): string | undefined {
  try {
    if (claude) {
      const report = buildClaudeFailureReport(payload, context.runId, claude)
      if (!report) return
      return withSentryMain((Sentry) => {
        Sentry.captureMessage(report.message, report.options)
        return report.options.extra.runId
      })
    }
    const report = buildHarnessFailureReport(payload, context)
    if (!report) return
    withSentryMain((Sentry) => Sentry.captureMessage(report.message, report.options))
  } catch {
    // Telemetry must not prevent the error from reaching chat or its journal.
  }
  return undefined
}
