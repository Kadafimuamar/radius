const FAILURE_CATEGORIES = new Set([
  'rate-limit', 'timeout', 'disconnected', 'authentication', 'billing', 'model-unavailable',
  'not-found', 'process-exit', 'network', 'overloaded', 'server-error', 'invalid-request', 'output-limit',
])

export function boundedFailureCategory(value: unknown): string {
  return typeof value === 'string' && FAILURE_CATEGORIES.has(value) ? value : 'unknown'
}

export function diagnosticErrorCategory(error: unknown): string {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (/rate.?limit|(?:^|\b(?:HTTP|status|API error)[: ]+)429\b|too many requests/i.test(text)) return 'rate-limit'
  if (/timed?\s*out|ETIMEDOUT/i.test(text)) return 'timeout'
  if (/ECONNRESET|EPIPE|disconnected|connection closed/i.test(text)) return 'disconnected'
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|fetch failed|network error/i.test(text)) return 'network'
  if (/unauthorized|authentication|invalid.*api.?key|(?:^|\b(?:HTTP|status|API error)[: ]+)40[13]\b/i.test(text)) return 'authentication'
  if (/overloaded_error|(?:^|\b(?:HTTP|status|API error)[: ]+)529\b/i.test(text)) return 'overloaded'
  if (/server_error|(?:^|\b(?:HTTP|status|API error)[: ]+)50[0234]\b/i.test(text)) return 'server-error'
  if (/credit balance|billing|insufficient.*credit/i.test(text)) return 'billing'
  if (/model.*(?:not found|not available|not exist)/i.test(text)) return 'model-unavailable'
  if (/ENOENT|not found/i.test(text)) return 'not-found'
  if (/process.*exit|SIG(?:TERM|KILL|ABRT)/i.test(text)) return 'process-exit'
  return 'unknown'
}
