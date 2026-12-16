import { ipcMain, net } from 'electron'

import {
  CHAT_TITLE_GENERATE_CHANNEL,
  type GenerateChatTitleRequest,
  type GenerateChatTitleResponse,
} from '@shared/chat/title-contracts'
import { getWorkOSAuthAccessToken, isWorkOSAuthConfigured } from '@main/lib/workos-auth'

const REMOTE_CHAT_TITLE_TIMEOUT_MS = 8_000

type RemoteChatTitleResponse = {
  title?: unknown
}

function cleanTitle(raw: string, maxLength: number): string | null {
  const title = raw
    .trim()
    .replace(/^["'`]+|["'`.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!title) return null
  return title.length > maxLength ? title.slice(0, maxLength).trim() : title
}

function getBackendBaseUrl(): string | null {
  if (process.env.RADIUS_REMOTE_CHAT_TITLE_ENABLED === '0' || !isWorkOSAuthConfigured()) return null
  const value = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env?.MAIN_VITE_INSPECTOR_API_BASE_URL?.trim()
  return value ? value.replace(/\/$/, '') : null
}

async function readRemoteChatTitleResponse(response: Response): Promise<RemoteChatTitleResponse> {
  try {
    return await response.json() as RemoteChatTitleResponse
  } catch {
    return {}
  }
}

async function generateRemoteChatTitle(
  request: GenerateChatTitleRequest,
  userMessage: string,
): Promise<string | null> {
  const backendBaseUrl = getBackendBaseUrl()
  if (!backendBaseUrl || !request.context) return null

  const accessToken = await getWorkOSAuthAccessToken()
  if (!accessToken) return null

  const response = await net.fetch(new URL('/api/chat-title', `${backendBaseUrl}/`).toString(), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      userMessage,
      maxLength: request.maxLength,
      conversationId: request.context.identity.conversationId,
    }),
    signal: AbortSignal.timeout(REMOTE_CHAT_TITLE_TIMEOUT_MS),
  })
  const body = await readRemoteChatTitleResponse(response)
  if (!response.ok) return null

  return typeof body.title === 'string'
    ? cleanTitle(body.title, request.maxLength ?? 50)
    : null
}

async function generateChatTitle(request: GenerateChatTitleRequest): Promise<GenerateChatTitleResponse> {
  const userMessage = request.userMessage.trim()
  if (!userMessage) return { title: null, error: 'Missing user message' }

  const context = request.context
  if (!context) return { title: null, error: 'Missing chat context' }

  const truncatedMessage = userMessage.length > 500 ? `${userMessage.slice(0, 500)}...` : userMessage
  try {
    const remoteTitle = await generateRemoteChatTitle(request, truncatedMessage)
    if (remoteTitle) return { title: remoteTitle }
  } catch {
    // The hosted title endpoint is an optimization. Keep tab naming available
    // even when auth, network, or the backend is temporarily unavailable.
  }

  // The renderer already tried the on-device Prompt API. Keep naming local
  // when the optional hosted service cannot supply a title.
  return { title: cleanTitle(truncatedMessage.split(/\s+/).slice(0, 6).join(' '), request.maxLength ?? 50) }
}

export function registerChatTitleHandlers(): void {
  ipcMain.handle(CHAT_TITLE_GENERATE_CHANNEL, (_event, request: GenerateChatTitleRequest) => {
    return generateChatTitle(request)
  })
}
