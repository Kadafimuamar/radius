import { parseHostedSearchEvents, readResponseText } from './sse.ts'
import { createHostedSearchRequest, resolveHostedSearchTransport } from './transport.ts'
import { webSearchResultsFromEvents } from './results.ts'
import type { ToolContext, ToolResult, ToolUpdate } from '../browser-use/types.ts'

const DEFAULT_RETRY_DELAYS_MS = [250, 750, 1750] as const

export function webSearchToolResult(value: unknown): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    details: value,
  }
}

function errorCauseSummary(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  const cause = (error as { cause?: unknown }).cause
  if (!cause) return ''
  if (typeof cause === 'string') return cause
  if (typeof cause === 'object') {
    const code = typeof (cause as { code?: unknown }).code === 'string' ? (cause as { code: string }).code : ''
    const message = typeof (cause as { message?: unknown }).message === 'string' ? (cause as { message: string }).message : ''
    if (code && message && !message.includes(code)) return `${code}: ${message}`
    return message || code || ''
  }
  return String(cause)
}

export function formatWebSearchError(error: unknown): Error {
  const base = error instanceof Error ? error.message : String(error)
  const cause = errorCauseSummary(error)
  if (!cause || base.includes(cause)) {
    return error instanceof Error ? error : new Error(base)
  }
  const wrapped = new Error(`${base} (${cause})`)
  if (error instanceof Error && error.cause !== undefined) {
    ;(wrapped as Error & { cause?: unknown }).cause = error.cause
  }
  return wrapped
}

export function isRetryableWebSearchError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false
  if (error instanceof Error && error.name === 'AbortError') return false
  const text = `${error instanceof Error ? error.message : String(error)} ${errorCauseSummary(error)}`.toLowerCase()
  return (
    text.includes('fetch failed')
    || text.includes('terminated')
    || text.includes('econnreset')
    || text.includes('etimedout')
    || text.includes('epipe')
    || text.includes('eai_again')
    || text.includes('enotfound')
    || text.includes('und_err_')
    || text.includes('socket')
    || text.includes('tls')
    || text.includes('network')
  )
}

function isRetryableWebSearchStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function executeHostedWebSearch(
  query: string,
  maxResults: number,
  signal: AbortSignal | undefined,
  onUpdate: ToolUpdate | undefined,
  ctx: ToolContext | undefined,
): Promise<ToolResult> {
  if (!query) throw new Error('web_search expects a non-empty query.')
  if (typeof fetch !== 'function') throw new Error('web_search requires a runtime with fetch support.')
  const transport = resolveHostedSearchTransport(ctx)
  const body = createHostedSearchRequest(query, maxResults, transport.modelId)
  const serializedBody = JSON.stringify(body)
  const retryDelays = Array.isArray((ctx as { webSearchRetryDelaysMs?: unknown } | undefined)?.webSearchRetryDelaysMs)
    ? ((ctx as { webSearchRetryDelaysMs: number[] }).webSearchRetryDelaysMs)
    : DEFAULT_RETRY_DELAYS_MS
  if (onUpdate) onUpdate({ query, results: [] })

  const maxAttempts = retryDelays.length + 1
  let responseText: string | null = null
  let lastError: unknown = null

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const headers: Record<string, string> = attempt > 0
      ? { ...transport.headers, connection: 'close' }
      : transport.headers

    let candidate: Response
    try {
      candidate = await fetch(transport.url, {
        method: 'POST',
        headers,
        body: serializedBody,
        signal,
      })
    } catch (error) {
      lastError = error
      if (attempt < retryDelays.length && isRetryableWebSearchError(error, signal)) {
        const formatted = formatWebSearchError(error)
        console.warn(`[web-search] transient transport failure (attempt ${attempt + 1}/${maxAttempts}): ${formatted.message}; retrying in ${retryDelays[attempt]}ms`)
        await sleepWithAbort(retryDelays[attempt], signal)
        if (signal?.aborted) break
        continue
      }
      throw formatWebSearchError(error)
    }

    if (!candidate.ok) {
      const message = await readResponseText(candidate)
      const httpError = new Error('OpenAI web_search request failed with status ' + candidate.status + (message ? ': ' + message : ''))
      if (attempt < retryDelays.length && !signal?.aborted && isRetryableWebSearchStatus(candidate.status)) {
        lastError = httpError
        console.warn(`[web-search] transient HTTP ${candidate.status} (attempt ${attempt + 1}/${maxAttempts}), retrying in ${retryDelays[attempt]}ms`)
        await sleepWithAbort(retryDelays[attempt], signal)
        if (signal?.aborted) break
        continue
      }
      throw httpError
    }

    try {
      responseText = await candidate.text()
      break
    } catch (error) {
      lastError = error
      if (attempt < retryDelays.length && isRetryableWebSearchError(error, signal)) {
        const formatted = formatWebSearchError(error)
        console.warn(`[web-search] stream read interrupted (attempt ${attempt + 1}/${maxAttempts}): ${formatted.message}; retrying in ${retryDelays[attempt]}ms`)
        await sleepWithAbort(retryDelays[attempt], signal)
        if (signal?.aborted) break
        continue
      }
      throw formatWebSearchError(error)
    }
  }

  if (responseText === null) {
    throw formatWebSearchError(lastError ?? new Error('web_search request failed'))
  }

  const collected = webSearchResultsFromEvents(parseHostedSearchEvents(responseText), maxResults)
  const value = {
    query,
    results: collected.results,
    total_results: collected.results.length,
    content: collected.text,
    actions: collected.actions,
    sources: collected.sources,
  }
  if (onUpdate) onUpdate(value)
  return webSearchToolResult(value)
}
