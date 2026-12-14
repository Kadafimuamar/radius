import type { McpAppToolCallResult } from '@inspector/chat-core/mcp-apps'
import type { VisualizationAssetDescriptor, VisualizationSnapshot } from '@inspector/chat-core/visualization'

/**
 * Derive the frame-scoped `/asset/<assetId>` URL from a `radius-visualization://<token>/preview` URL.
 */
export function buildFrameAssetUrl(frameUrl: string | null, assetId: string): string | null {
  if (!frameUrl) return null
  try {
    const url = new URL(frameUrl)
    if (!url.protocol || !url.host) return null
    return `${url.protocol}//${url.host}/asset/${encodeURIComponent(assetId)}`
  } catch {
    return null
  }
}

/**
 * Rewrite resolved local file references inside a skill UI's JSON data payload
 * to same-origin `radius-visualization://<token>/asset/<assetId>` URLs.
 */
export function rewriteSkillAssetsInData(
  value: unknown,
  assets: Record<string, VisualizationAssetDescriptor> | undefined,
  frameUrl: string | null,
): { data: unknown; assetUrls: Record<string, string> } {
  if (!assets || Object.keys(assets).length === 0) return { data: value, assetUrls: {} }
  const urlByOriginalPath = new Map<string, string>()
  const assetUrls: Record<string, string> = {}
  for (const descriptor of Object.values(assets)) {
    const resolved = buildFrameAssetUrl(frameUrl, descriptor.assetId)
    if (!resolved) continue
    urlByOriginalPath.set(descriptor.originalPath, resolved)
    assetUrls[descriptor.originalPath] = resolved
  }
  if (urlByOriginalPath.size === 0) return { data: value, assetUrls }

  const visit = (node: unknown, depth: number): unknown => {
    if (depth > 16 || node === null || node === undefined) return node
    if (typeof node === 'string') return urlByOriginalPath.get(node) ?? node
    if (Array.isArray(node)) return node.map(item => visit(item, depth + 1))
    if (typeof node === 'object') {
      const record = node as Record<string, unknown>
      if (typeof record.$file === 'string' && Object.keys(record).length === 1) {
        return urlByOriginalPath.get(record.$file) ?? record.$file
      }
      const next: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(record)) {
        next[key] = visit(entry, depth + 1)
      }
      return next
    }
    return node
  }

  return { data: visit(value, 0), assetUrls }
}

export function buildMcpAppInitialPayloads(
  snapshot: VisualizationSnapshot,
  frameUrl: string | null,
): { toolInput: Record<string, unknown>; toolResult: McpAppToolCallResult } {
  if (snapshot.kind === 'skill-ui') {
    const { data, assetUrls } = rewriteSkillAssetsInData(snapshot.data, snapshot.assets, frameUrl)
    const argsRecord = data && typeof data === 'object' && !Array.isArray(data)
      ? data as Record<string, unknown>
      : { items: data }
    return {
      toolInput: argsRecord,
      toolResult: {
        content: [{ type: 'text', text: JSON.stringify(data) }],
        structuredContent: argsRecord,
        ...(Object.keys(assetUrls).length > 0 ? { _meta: { assets: assetUrls } } : {}),
      },
    }
  }
  return {
    toolInput: snapshot.toolInput ?? {},
    toolResult: snapshot.toolResult ?? { content: [] },
  }
}

export function extractMcpUiMessageText(params: unknown): string | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null
  const record = params as Record<string, unknown>
  if (record.role !== undefined && record.role !== 'user') return null
  const content = record.content
  if (typeof content === 'string') return content.trim() || null
  const blocks = Array.isArray(content) ? content : content ? [content] : []
  const texts: string[] = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    const entry = block as Record<string, unknown>
    if (entry.type === 'text' && typeof entry.text === 'string' && entry.text.trim()) {
      texts.push(entry.text)
    }
  }
  const joined = texts.join('\n').trim()
  if (!joined || joined.length > 16000) return null
  return joined
}
