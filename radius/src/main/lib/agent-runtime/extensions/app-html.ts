import path from 'node:path'
import type {
  AgentHarnessProcessAppHtmlErrorCode,
  AgentHarnessProcessAppHtmlGenerateParams,
  AgentHarnessProcessAppHtmlGenerateResult,
  AgentHarnessProcessAppHtmlOutput,
  AgentHarnessProcessAppHtmlUnavailableReason,
  AgentHarnessProcessAppHtmlUsageBudget,
  AgentHarnessProcessAppHtmlPolicy,
} from '@shared/agent-runtime/agent-harness-process-protocol'

const MAX_INPUT_BYTES = 256 * 1024
const MAX_HTML_BYTES = 2 * 1024 * 1024
const messages: Record<AgentHarnessProcessAppHtmlErrorCode, string> = {
  CAPABILITY_UNAVAILABLE: 'The selected harness cannot provide restricted app HTML generation v1.',
  INVALID_REQUEST: 'Invalid app HTML generation request.',
  RUN_CONFLICT: 'An app HTML generation run with this ID is already active, or the worker is at capacity.',
  CANCELLED: 'App HTML generation was cancelled.',
  RUN_FAILED: 'App HTML generation failed.',
  DEADLINE_EXCEEDED: 'App HTML generation exceeded its wall-time limit.',
  LIMIT_EXCEEDED: 'App HTML generation exceeded its admitted limit.',
  EFFECT_UNKNOWN: 'App HTML execution stopped responding; native termination or effects could not be confirmed.',
  AUTH_REQUIRED: 'Reconnect the selected agent subscription in Radius Settings. No fallback account or API key was used.',
  USAGE_LIMIT_REACHED: 'The selected agent reported a usage limit. Try again after its allowance resets; no fallback account or API key was used.',
}

const unavailableMessages: Record<AgentHarnessProcessAppHtmlUnavailableReason, string> = {
  NATIVE_AUTH_REQUIRED: 'Connect the selected agent in Radius Settings before running this app. No agent was started.',
  NATIVE_USAGE_BUDGET_UNSUPPORTED: 'This legacy request requires a hard token/USD budget that the native runner cannot enforce, including in-flight inference. New subscription runs do not require such a budget. No native process was launched.',
  NATIVE_RUNTIME_UNVERIFIED: 'This Codex pin has no verified restricted-generation contract. No native process was launched.',
  NATIVE_PLATFORM_UNSUPPORTED: 'Restricted generation has no verified process isolation on this platform. No native process was launched.',
  WORKER_PROTOCOL_UNSUPPORTED: 'The selected worker does not support the requested restricted app generation and authentication policy.',
}

export class RuntimeAgentAppHtmlError extends Error {
  constructor(readonly code: AgentHarnessProcessAppHtmlErrorCode, readonly reason?: AgentHarnessProcessAppHtmlUnavailableReason) {
    super(code === 'CAPABILITY_UNAVAILABLE' && reason ? unavailableMessages[reason] : messages[code])
    this.name = code === 'CANCELLED' ? 'AbortError' : 'RuntimeAgentAppHtmlError'
  }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

export function parseAppHtmlRunId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200 || /\p{Cc}/u.test(value)) {
    throw new RuntimeAgentAppHtmlError('INVALID_REQUEST')
  }
  return value
}

export function parseAppHtmlGenerateParams(value: unknown): AgentHarnessProcessAppHtmlGenerateParams {
  const input = object(value)
  const keys = ['runId', 'appId', 'prompt', 'untrustedContext', 'scratchDirectory', 'usageBudget', 'authentication']
  if (Object.keys(input).length !== 6 || Object.keys(input).some((key) => !keys.includes(key))) {
    throw new RuntimeAgentAppHtmlError('INVALID_REQUEST')
  }
  const runId = parseAppHtmlRunId(input.runId)
  const appId = parseAppHtmlRunId(input.appId)
  const { prompt, untrustedContext, scratchDirectory } = input
  if (typeof prompt !== 'string' || !prompt.trim() || typeof untrustedContext !== 'string' ||
      Buffer.byteLength(prompt + untrustedContext, 'utf8') > MAX_INPUT_BYTES ||
      typeof scratchDirectory !== 'string' || scratchDirectory.length > 4096 ||
      /\p{Cc}/u.test(scratchDirectory) || !path.isAbsolute(scratchDirectory) ||
      path.normalize(scratchDirectory) !== scratchDirectory || scratchDirectory === path.parse(scratchDirectory).root) {
    throw new RuntimeAgentAppHtmlError('INVALID_REQUEST')
  }
  if (Object.hasOwn(input, 'authentication')) {
    if (input.authentication !== 'subscription' || Object.hasOwn(input, 'usageBudget')) throw new RuntimeAgentAppHtmlError('INVALID_REQUEST')
    return { runId, appId, prompt, untrustedContext, scratchDirectory, authentication: 'subscription' }
  }
  return { runId, appId, prompt, untrustedContext, scratchDirectory, usageBudget: parseAppHtmlUsageBudget(input.usageBudget) }
}

export function parseAppHtmlPolicy(value: unknown): AgentHarnessProcessAppHtmlPolicy {
  const input = object(value)
  if (Object.hasOwn(input, 'authentication')) {
    if (Object.keys(input).length !== 1 || input.authentication !== 'subscription') throw new RuntimeAgentAppHtmlError('INVALID_REQUEST')
    return { authentication: 'subscription' }
  }
  return parseAppHtmlUsageBudget(value)
}

export function parseAppHtmlUsageBudget(value: unknown): AgentHarnessProcessAppHtmlUsageBudget {
  const budget = object(value)
  if (Object.keys(budget).some((key) => !['maxTotalTokens', 'maxCostUsd'].includes(key)) ||
      !Number.isSafeInteger(budget.maxTotalTokens) || Number(budget.maxTotalTokens) <= 0 ||
      (Object.hasOwn(budget, 'maxCostUsd') && (typeof budget.maxCostUsd !== 'number' ||
        !Number.isFinite(budget.maxCostUsd) || budget.maxCostUsd <= 0))) {
    throw new RuntimeAgentAppHtmlError('INVALID_REQUEST')
  }
  return { maxTotalTokens: budget.maxTotalTokens as number,
    ...(typeof budget.maxCostUsd === 'number' ? { maxCostUsd: budget.maxCostUsd } : {}) }
}

export function parseAppHtmlOutput(value: unknown): AgentHarnessProcessAppHtmlOutput {
  const output = object(value)
  if (Object.keys(output).some((key) => key !== 'html' && key !== 'title') ||
      typeof output.html !== 'string' || !output.html.trim() ||
      Buffer.byteLength(output.html, 'utf8') > MAX_HTML_BYTES ||
      (output.title !== undefined && (typeof output.title !== 'string' || Buffer.byteLength(output.title, 'utf8') > 1024))) {
    throw new RuntimeAgentAppHtmlError('RUN_FAILED')
  }
  return { html: output.html, ...(typeof output.title === 'string' ? { title: output.title } : {}) }
}

export function appHtmlFailure(error: unknown): Extract<AgentHarnessProcessAppHtmlGenerateResult, { ok: false }> {
  const value = object(error)
  const code = value.name === 'AbortError' ? 'CANCELLED'
    : typeof value.code === 'string' && Object.hasOwn(messages, value.code)
      ? value.code as AgentHarnessProcessAppHtmlErrorCode : 'RUN_FAILED'
  // Native errors can include provider responses, paths or configuration. Never forward them.
  const reason = code === 'CAPABILITY_UNAVAILABLE' && typeof value.reason === 'string' && Object.hasOwn(unavailableMessages, value.reason)
    ? value.reason as AgentHarnessProcessAppHtmlUnavailableReason : undefined
  return { ok: false, error: { code, message: reason ? unavailableMessages[reason] : messages[code], ...(reason ? { reason } : {}) } }
}

export function unwrapAppHtmlResult(value: unknown): AgentHarnessProcessAppHtmlOutput {
  const result = object(value)
  if (result.ok === true) return parseAppHtmlOutput(result.output)
  const error = object(result.error)
  if (result.ok === false && typeof error.code === 'string' && Object.hasOwn(messages, error.code)) {
    const safe = appHtmlFailure(error).error
    throw new RuntimeAgentAppHtmlError(safe.code, safe.reason)
  }
  throw new RuntimeAgentAppHtmlError('RUN_FAILED')
}
