import type { JsonSchema } from '../browser-use/types.ts'

export const WebSearchParams: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['query'],
  properties: {
    query: { type: 'string', description: 'Search query for current and factual information from the web.' },
    maxResults: { type: 'number', description: 'Maximum number of results to return. Defaults to 5.' },
  },
}

function sanitizeObjectInput(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {}
}

export function prepareWebSearchArguments(input: unknown): Record<string, unknown> {
  const candidate = typeof input === 'string' ? { query: input } : sanitizeObjectInput(input)
  const prepared: Record<string, unknown> = {
    query: typeof candidate.query === 'string' ? candidate.query.trim() : '',
  }
  if (typeof candidate.maxResults === 'number' && Number.isFinite(candidate.maxResults)) {
    prepared.maxResults = candidate.maxResults
  }
  return prepared
}
