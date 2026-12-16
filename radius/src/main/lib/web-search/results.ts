export interface WebSearchResult {
  title: string
  url: string
  snippet: string
}

export interface WebSearchExtraction {
  text: string
  actions: unknown[]
  sources: unknown[]
  results: WebSearchResult[]
}

export function clampWebSearchMaxResults(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 5
  return Math.max(1, Math.min(10, Math.floor(value)))
}

export function normalizeWebSearchSource(source: unknown): WebSearchResult | null {
  if (!source || typeof source !== 'object') return null
  const record = source as Record<string, unknown>
  const nested = record.source && typeof record.source === 'object' ? (record.source as Record<string, unknown>) : record
  const url =
    typeof nested.url === 'string'
      ? nested.url
      : typeof nested.uri === 'string'
        ? nested.uri
        : ''
  if (!url) return null
  const titleSource = typeof nested.title === 'string' && nested.title.trim() ? nested.title.trim() : url
  const snippetSource =
    typeof nested.snippet === 'string'
      ? nested.snippet
      : typeof nested.text === 'string'
        ? nested.text
        : typeof nested.description === 'string'
          ? nested.description
          : ''
  return {
    title: titleSource,
    url,
    snippet: snippetSource,
  }
}

export function pushUniqueResult(results: WebSearchResult[], result: WebSearchResult | null): void {
  if (!result || !result.url || results.some((item) => item.url === result.url)) return
  results.push({
    title: result.title || result.url,
    url: result.url,
    snippet: result.snippet || '',
  })
}

export function parseJsonSearchResults(text: string): WebSearchResult[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  const candidates: string[] = [trimmed]
  const fence = String.fromCharCode(96).repeat(3)
  const fenced = trimmed.match(new RegExp(fence + '(?:json)?\\s*([\\s\\S]*?)' + fence, 'i'))
  if (fenced && fenced[1]) candidates.push(fenced[1].trim())
  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(trimmed.slice(firstBrace, lastBrace + 1))
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown
      const rawResults = Array.isArray(parsed)
        ? (parsed as unknown[])
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { results?: unknown }).results)
          ? ((parsed as { results: unknown[] }).results)
          : []
      return rawResults.map(normalizeWebSearchSource).filter((value): value is WebSearchResult => Boolean(value))
    } catch {
      // Try the next candidate.
    }
  }
  return []
}

export function webSearchResultsFromEvents(events: unknown[], maxResults: number): WebSearchExtraction {
  let text = ''
  const annotations: unknown[] = []
  const sources: unknown[] = []
  const actions: unknown[] = []

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const record = event as Record<string, unknown>
    if (record.type === 'response.output_text.delta' && typeof record.delta === 'string') {
      text += record.delta
    }
    if (record.type === 'response.output_item.done' && record.item && typeof record.item === 'object') {
      const item = record.item as Record<string, unknown>
      if (item.type === 'web_search_call') {
        if (item.action) actions.push(item.action)
        const action = item.action && typeof item.action === 'object' ? (item.action as Record<string, unknown>) : {}
        const itemSources = Array.isArray(action.sources) ? (action.sources as unknown[]) : []
        sources.push(...itemSources)
      }
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content as unknown[]) {
          if (!part || typeof part !== 'object') continue
          const partRecord = part as Record<string, unknown>
          if (partRecord.type === 'output_text' && typeof partRecord.text === 'string') text = partRecord.text
          if (Array.isArray(partRecord.annotations)) annotations.push(...(partRecord.annotations as unknown[]))
        }
      }
    }
  }

  const results: WebSearchResult[] = []
  for (const result of parseJsonSearchResults(text)) pushUniqueResult(results, result)
  for (const annotation of annotations) {
    if (!annotation || typeof annotation !== 'object') continue
    const record = annotation as Record<string, unknown>
    if (record.type !== 'url_citation') continue
    const url = typeof record.url === 'string' ? record.url : ''
    if (!url) continue
    const start = typeof record.start_index === 'number' ? record.start_index : -1
    const end = typeof record.end_index === 'number' ? record.end_index : -1
    pushUniqueResult(results, {
      title: typeof record.title === 'string' && record.title ? record.title : url,
      url,
      snippet: start >= 0 && end > start ? text.slice(start, end) : '',
    })
  }
  for (const source of sources) pushUniqueResult(results, normalizeWebSearchSource(source))

  return {
    text,
    actions,
    sources,
    results: results.slice(0, maxResults),
  }
}
