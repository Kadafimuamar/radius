import {
  buildRadiusCoreSurfaceUrl,
  mayHaveUrlScheme,
  parseRadiusCoreExtensionSurfaceUrl,
} from '../radius-core-surfaces'

const CHAT_URL_PREFIX = 'radius://chat/'
const CHAT_INITIAL_COMPOSER_FOCUS_QUERY_PARAM = 'radiusInitialComposerFocus'

export function buildChatPageUrl(chatId: string): string {
  const id = chatId.trim()
  const url = new URL(CHAT_URL_PREFIX)
  if (id) url.searchParams.set('id', id)
  return url.toString()
}

export function buildRadiusCoreChatPageUrl(chatId: string): string {
  const id = chatId.trim()
  return buildRadiusCoreSurfaceUrl('chat', {
    query: id ? { id } : {},
  }) ?? buildChatPageUrl(chatId)
}

export interface SubagentPageRoute {
  conversationId: string
  threadId: string | null
  name: string
}

/** Keep the parent id for scoped history access; the child never becomes a new conversation. */
export function buildSubagentPageUrl(conversationId: string, threadId: string | null, name?: string): string {
  const url = new URL(buildRadiusCoreChatPageUrl(conversationId))
  url.searchParams.set('subagent', threadId ?? '')
  if (threadId && name?.trim()) url.searchParams.set('subagentName', name.trim())
  return url.toString()
}

export function parseSubagentPageUrl(rawUrl: string | undefined | null): SubagentPageRoute | null {
  return parseChatPageRoute(rawUrl)?.subagent ?? null
}

/** Chrome needs the surface, conversation and optional child together. */
export function parseChatPageRoute(rawUrl: string | undefined | null): {
  chatId: string | null
  subagent: SubagentPageRoute | null
} | null {
  const url = parseChatPageUrlObject(rawUrl)
  if (!url) return null
  const chatId = chatIdFromUrl(url)
  if (!chatId || !url.searchParams.has('subagent')) return { chatId, subagent: null }
  const threadId = url.searchParams.get('subagent')?.trim() || null
  const name = threadId ? url.searchParams.get('subagentName')?.trim() || 'Subagent' : 'Subagents'
  return { chatId, subagent: { conversationId: chatId, threadId, name } }
}

/**
 * Parses a chat page URL (`radius://chat/...` or the core extension's chat
 * surface) with at most one `new URL`, and none for ordinary web URLs. Returns
 * a fresh URL the caller may mutate.
 */
function parseChatPageUrlObject(rawUrl: string | undefined | null): URL | null {
  if (!rawUrl) return null
  if (mayHaveUrlScheme(rawUrl, 'radius')) {
    try {
      const url = new URL(rawUrl)
      return url.protocol === 'radius:' && url.hostname === 'chat' ? url : null
    } catch {
      return null
    }
  }
  const surface = parseRadiusCoreExtensionSurfaceUrl(rawUrl)
  return surface?.surfaceName === 'chat' ? surface.url : null
}

function chatIdFromUrl(url: URL): string | null {
  return url.searchParams.get('id')?.trim() || null
}

export function parseChatPageUrl(rawUrl: string | undefined | null): string | null {
  const url = parseChatPageUrlObject(rawUrl)
  return url ? chatIdFromUrl(url) : null
}

export function isChatPageUrl(rawUrl: string | undefined | null): boolean {
  return parseChatPageUrlObject(rawUrl) !== null
}

export function withInitialChatComposerFocus(rawUrl: string): string {
  const url = parseChatPageUrlObject(rawUrl)
  if (!url) return rawUrl
  url.searchParams.set(CHAT_INITIAL_COMPOSER_FOCUS_QUERY_PARAM, '1')
  return url.toString()
}

export function hasInitialChatComposerFocus(rawUrl: string): boolean {
  return parseChatPageUrlObject(rawUrl)?.searchParams.get(CHAT_INITIAL_COMPOSER_FOCUS_QUERY_PARAM) === '1'
}

export function stripInitialChatComposerFocus(rawUrl: string): string {
  try {
    const url = new URL(rawUrl)
    url.searchParams.delete(CHAT_INITIAL_COMPOSER_FOCUS_QUERY_PARAM)
    return url.toString()
  } catch {
    return rawUrl
  }
}

// Compatibility for callers of the original Codex-only route helpers.
export const buildCodexSubagentPageUrl = buildSubagentPageUrl
export const parseCodexSubagentPageUrl = parseSubagentPageUrl
export type CodexSubagentPageRoute = SubagentPageRoute
