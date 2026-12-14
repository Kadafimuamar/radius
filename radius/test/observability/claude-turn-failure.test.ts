import assert from 'node:assert/strict'
import test from 'node:test'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { claudeMessageDiagnostic } from '../../src/main/lib/claude-code/turn-diagnostics'
import { createTurnStallState, noteTurnDiagnostic } from '../../src/main/lib/observability/agent-turn-stall-monitor'
import { buildClaudeFailureReport } from '../../src/main/lib/observability/agent-harness-failure-data'
import { diagnosticErrorCategory, diagnosticExitCode } from '../../src/main/lib/observability/agent-turn-diagnostics'
import { captureChatFailure } from '../../src/shared/observability/chat-failure-sentry'

const runId = 'claude-run-12345678-1234-4321-abcd-123456789abc'
const failed = { ok: false, reason: 'error' as const, message: 'secret user text /Users/person/private' }

test('short Claude failure retains structured assistant category across a success subtype error result', () => {
  const state = createTurnStallState(0)
  noteTurnDiagnostic(state, claudeMessageDiagnostic({ type: 'assistant', error: 'rate_limit' } as SDKMessage))
  noteTurnDiagnostic(state, claudeMessageDiagnostic({ type: 'result', subtype: 'success', is_error: true } as SDKMessage))
  noteTurnDiagnostic(state, { kind: 'sdk.error', errorCategory: 'unknown' })
  const report = buildClaudeFailureReport(failed, runId, { sdk: state.sdk, durationMs: 2727 })!
  assert.equal(report.options.tags.failureCode, 'rate-limit')
  assert.deepEqual(report.options.extra, { runId, durationMs: 2727, resultSubtype: 'success', resultIsError: true, exitCode: null })
  assert.equal(JSON.stringify(report).includes('secret'), false)
  assert.ok(!report.options.fingerprint.includes(runId))
  for (const stage of ['stream', 'run'] as const) {
    captureChatFailure({ captureException: () => assert.fail('duplicate report') }, stage, { reportedRunId: runId })
  }
})

test('unknown SDK fields and arbitrary IDs cannot become labels, message or extras', () => {
  const { sdk } = createTurnStallState()
  Object.assign(sdk, { messageType: 'result', messageSubtype: 'secret', errorCategory: 'secret', exitCode: Infinity })
  const context = { sdk, durationMs: 10 }
  const report = buildClaudeFailureReport(failed, 'secret', context)!
  assert.equal(report.options.tags.failureCode, 'unknown')
  assert.equal(report.options.extra.resultSubtype, 'other')
  assert.equal(report.options.extra.exitCode, null)
  assert.doesNotMatch(JSON.stringify(report), /secret|Users/)
  assert.equal(buildClaudeFailureReport({ ok: true }, runId, context), null)
  assert.equal(buildClaudeFailureReport({ ok: false, reason: 'aborted' }, runId, context), null)
})

test('process errors retain bounded exit codes, and connection errors remain distinct', () => {
  const state = createTurnStallState()
  const error = Object.assign(new Error('process exited with code 12'), { exitCode: 12 })
  noteTurnDiagnostic(state, { kind: 'sdk.error', errorCategory: diagnosticErrorCategory(error), exitCode: diagnosticExitCode(error) })
  const report = buildClaudeFailureReport(failed, runId, { sdk: state.sdk, durationMs: 600 })!
  assert.equal(report.options.tags.failureCode, 'process-exit')
  assert.equal(report.options.extra.exitCode, 12)
  assert.equal(diagnosticErrorCategory('ECONNREFUSED'), 'network')
  assert.equal(diagnosticErrorCategory('HTTP 401'), 'authentication')
  assert.equal(diagnosticErrorCategory('HTTP 429'), 'rate-limit')
  assert.equal(diagnosticExitCode('exited with code 9'), 9)
})

test('renderer-only Claude failure reports once without paths, prompts or error text', () => {
  const events: unknown[] = []
  const client = { captureException: (error: Error, context: unknown) => events.push([error.message, context]) }
  const payload = { provider: 'claude-code', errorMessage: 'HTTP 401 secret', message: 'secret', sessionKey: '/Users/private', durationBeforeFailMs: 72 }
  captureChatFailure(client, 'stream', payload)
  captureChatFailure(client, 'run', payload)
  assert.equal(events.length, 1)
  assert.match(JSON.stringify(events), /authentication/)
  assert.doesNotMatch(JSON.stringify(events), /secret|Users|private|401/)
  assert.equal(diagnosticErrorCategory('received 429 tokens'), 'unknown')
})

test('the installed Sentry SDK and production sanitizer preserve the two distinct run IDs', async () => {
  const { createRequire } = await import('node:module')
  const { sanitizeSentryEvent } = await import('@inspector/observability')
  const sdkRequire = createRequire(createRequire(import.meta.url).resolve('@sentry/electron/main'))
  const Sentry = sdkRequire('@sentry/node') as typeof import('@sentry/electron/main')
  const events: Array<{ extra?: Record<string, unknown> }> = []
  Sentry.init({
    dsn: 'https://public@sentry.invalid/1',
    defaultIntegrations: false,
    beforeSend: sanitizeSentryEvent,
    transport: () => ({
      send: async envelope => {
        for (const [header, payload] of envelope[1]) {
          if (header.type === 'event') events.push(payload as typeof events[number])
        }
        return { statusCode: 200 }
      },
      flush: async () => true,
    }),
  })
  try {
    const ids = [runId, runId.replace('12345678-', '87654321-')]
    for (const id of ids) {
      const report = buildClaudeFailureReport(failed, id, { sdk: createTurnStallState().sdk, durationMs: 2000 })!
      Sentry.captureMessage(report.message, report.options)
      for (const stage of ['stream', 'run'] as const) captureChatFailure(Sentry, stage, { reportedRunId: id })
    }
    await Sentry.flush(5000)
    assert.deepEqual(events.map(event => event.extra?.runId).sort(), ids)
    assert.doesNotMatch(JSON.stringify(events.map(event => event.extra)), /secret|private/)
  } finally {
    await Sentry.close()
  }
})
