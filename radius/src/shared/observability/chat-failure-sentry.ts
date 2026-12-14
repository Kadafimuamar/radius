import { diagnosticErrorCategory } from './agent-failure-category'
import * as agentErrorModule from '@inspector/chat-core/agent-error'

// chat-core is consumed as both CJS and ESM across Radius entrypoints.
const { getAgentErrorDetails } = (Reflect.get(agentErrorModule, 'default') ?? agentErrorModule) as typeof agentErrorModule

interface ChatFailureClient {
  captureException(error: Error, context: {
    level: 'error'
    fingerprint: string[]
    extra: Record<string, unknown>
    tags: Record<string, string>
  }): unknown
  metrics?: {
    count(name: string, value: number, options: { attributes: Record<string, string> }): unknown
  }
}

/** Keep request-specific identifiers from splitting the same underlying failure. */
function failureFingerprint(message: string): string {
  return message
    .replace(/https?:\/\/[^\s"'<>]+/gi, '<url>')
    .replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, '<id>')
    .replace(/\b(?:req|request|call|turn|thread|resp)[_-][\w-]{8,}\b/gi, '<id>')
    .replace(/(?:[A-Z]:[\\/]|\/(?:Users|home|tmp|private|var|opt|Applications)\/)[^\s"']+/gi, '<path>')
    .replace(/\s+/g, ' ')
    .slice(0, 2_000)
}

/**
 * Failures that are expected outcomes rather than Radius bugs. They are
 * surfaced in the chat UI and counted as `chat.expected_failure`, not captured
 * as Sentry errors. Returns the metric reason, or null when the failure should
 * be reported.
 *
 * - `content_filter`: the provider's safety filter stopped the response. Only
 *   that reason is matched; other stream disconnects are still reported.
 * - `codex_remote_config`: intentional product policy, e.g. trying to run a
 *   local-only Codex config/API key on another Mac.
 */
function expectedChatFailureReason(message: string): 'content_filter' | 'codex_remote_config' | null {
  if (/\breason:\s*content_filter\b/i.test(message)) {
    return 'content_filter'
  }
  if (/^This Codex chat uses (?:the model provider ".+" from the person's own Codex configuration|an API key saved in Radius), which Radius (?:cannot|does not) take to another Mac/i.test(message)) {
    return 'codex_remote_config'
  }
  return null
}

export function captureChatFailure(
  client: ChatFailureClient,
  stage: 'stream' | 'run',
  payload: Record<string, unknown>,
): void {
  // Both callbacks still run for metrics and UX, but main already reported this turn.
  if (payload.reportedRunId) return
  const details = getAgentErrorDetails(payload.errorMessage ?? payload.message)
  const code = details.code ?? (typeof payload.errorCode === 'string' ? payload.errorCode : undefined)
  const message = details.message ?? 'The agent stopped without providing an error message.'
  const expectedReason = expectedChatFailureReason(message)
  if (expectedReason) {
    // Stream and run callbacks both see the same failure; failureStage lets a
    // query count one of them.
    const attributes: Record<string, string> = { reason: expectedReason, failureStage: stage }
    for (const key of ['provider', 'model']) {
      if (typeof payload[key] === 'string') attributes[key] = payload[key]
    }
    client.metrics?.count('chat.expected_failure', 1, { attributes })
    return
  }
  if (payload.provider === 'claude-code') {
    // Before main accepts a turn (or when its reporter is unavailable), only
    // the stream callback captures the transport failure. Never send sessionKey.
    if (stage === 'run') return
    const failureCode = diagnosticErrorCategory(message)
    const duration = payload.durationBeforeFailMs
    client.captureException(new Error('Claude Code stream failed'), {
      level: 'error',
      tags: { component: 'chat', provider: 'claude-code', failureStage: stage, failureCode },
      fingerprint: ['chat-agent-error', 'claude-code', 'stream', failureCode],
      extra: typeof duration === 'number' && Number.isSafeInteger(duration) && duration >= 0
        ? { durationBeforeFailMs: duration } : {},
    })
    return
  }
  const error = new Error(message)
  error.name = details.type ?? (typeof payload.errorType === 'string' ? payload.errorType : 'AgentError')
  const tags: Record<string, string> = { component: 'chat', failureStage: stage, errorType: error.name }
  if (code) tags.errorCode = code
  for (const key of ['provider', 'model']) {
    if (typeof payload[key] === 'string') tags[key] = payload[key]
  }
  client.captureException(error, {
    level: 'error',
    // Both lifecycle callbacks describe the same cause. Do not group by their
    // fixed titles or the synthetic stack at this capture site.
    fingerprint: ['chat-agent-error', error.name, code ?? '', failureFingerprint(error.message)],
    tags,
    extra: payload,
  })
}
