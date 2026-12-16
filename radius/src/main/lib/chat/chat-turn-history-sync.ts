import type { ChatMessage, ChatMessagePart } from '@inspector/contracts'
import type { AgentEvent, CanonicalRadiusAgentEvent } from '@inspector/chat-core'
import * as canonicalEventsModule from '@inspector/chat-core/agent/canonical-radius-events'
const { visibleCanonicalRadiusEvents } = (Reflect.get(canonicalEventsModule, 'default') ?? canonicalEventsModule) as typeof canonicalEventsModule
import type {
  BrowserShellChatEndPayload,
  BrowserShellChatTurnStartRequest,
} from '@shared/chat/contracts'

import {
  SqliteChatHistoryStore,
  type SqliteChatHistoryMessage,
} from './chat-history-store.ts'

let defaultStore: SqliteChatHistoryStore | null = null

const CHAT_HISTORY_TRANSCRIPT_PROJECTION_VERSION = 1
const CHAT_HISTORY_ASSISTANT_TEXT_MODE = 'final-visible-segment'

function getDefaultStore(): SqliteChatHistoryStore {
  defaultStore ??= new SqliteChatHistoryStore()
  return defaultStore
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function eventSegmentId(event: CanonicalRadiusAgentEvent): string {
  return typeof event.payload.itemId === 'string'
    ? event.payload.itemId
    : event.parentId ?? event.eventId
}

function finalAssistantSegmentFromEvents(events: CanonicalRadiusAgentEvent[]): { text: string; runId: string } | null {
  const order: string[] = []
  const seen = new Set<string>()
  const finalText = new Map<string, string>()
  const deltaText = new Map<string, string[]>()
  const runIds = new Map<string, string>()

  for (const event of visibleCanonicalRadiusEvents(events)) {
    if (event.kind !== 'message.delta' && event.kind !== 'message.completed') continue
    const key = eventSegmentId(event)
    if (!seen.has(key)) {
      seen.add(key)
      order.push(key)
    }
    const text = typeof event.payload.text === 'string' ? event.payload.text : ''
    if (!text) continue
    runIds.set(key, event.runId)
    if (event.kind === 'message.completed') {
      finalText.set(key, text)
      continue
    }
    const chunks = deltaText.get(key) ?? []
    chunks.push(text)
    deltaText.set(key, chunks)
  }

  // Persist the final visible assistant segment, not every interim preamble.
  // Rich history puts earlier assistant text beside its tool activity inside
  // Worked; concatenating those segments into the durable lightweight message
  // creates a wall of text that later collapses when rich projection arrives.
  for (let index = order.length - 1; index >= 0; index -= 1) {
    const key = order[index]
    const text = (finalText.get(key) ?? (deltaText.get(key) ?? []).join('')).trim()
    const runId = runIds.get(key)
    if (text && runId !== undefined) return { text, runId }
  }
  return null
}

export function chatTurnCompletion(events: CanonicalRadiusAgentEvent[]): NonNullable<BrowserShellChatEndPayload['completion']> {
  return {
    reply: finalAssistantSegmentFromEvents(events),
    hasFileChanges: events.some(event => event.kind === 'file.patch.updated'),
  }
}

function sanitizeAgentEventForHistory(event: AgentEvent): AgentEvent | null {
  if (event.type === 'thinking' || event.type === 'context' || event.type === 'assistant') return null
  const copy = cloneJson(event)
  delete copy.raw
  delete copy.__adapter
  return copy
}

function sanitizeDataPartForHistory(part: Extract<ChatMessagePart, { type: `data-${string}` }>): ChatMessagePart | null {
  if (part.type !== 'data-normalizedAgentEvent') return cloneJson(part)
  const data = part.data as AgentEvent | undefined
  if (!data || typeof data !== 'object') return null
  const sanitized = sanitizeAgentEventForHistory(data)
  return sanitized ? { ...cloneJson(part), data: sanitized } : null
}

function sanitizePartForHistory(part: ChatMessagePart): ChatMessagePart | null {
  if (!part || typeof part !== 'object') return null
  const type = (part as { type?: unknown }).type
  if (typeof type === 'string' && type.startsWith('data-')) {
    return sanitizeDataPartForHistory(part as Extract<ChatMessagePart, { type: `data-${string}` }>)
  }
  return cloneJson(part)
}

function sanitizeMessageForHistory(message: ChatMessage): ChatMessage | null {
  if (message.role !== 'user' && message.role !== 'assistant') return null
  const parts = (message.parts ?? [])
    .map(sanitizePartForHistory)
    .filter((part): part is ChatMessagePart => part !== null)
  if (parts.length === 0) return null
  return {
    ...cloneJson(message),
    parts,
  }
}

function historyMessagesFromRequest(request: BrowserShellChatTurnStartRequest): ChatMessage[] {
  return (request.request.historyMessages ?? request.request.messages ?? [])
    .map((message) => sanitizeMessageForHistory(message))
    .filter((message): message is ChatMessage => message !== null)
}

function sqliteMessagesFromChatMessages(messages: ChatMessage[]): SqliteChatHistoryMessage[] {
  return messages.map((message) => {
    const copy = cloneJson(message)
    const sqliteMessage: SqliteChatHistoryMessage = {
      id: copy.id,
      role: copy.role,
      parts: copy.parts,
    }
    if (copy.metadata !== undefined) sqliteMessage.metadata = copy.metadata
    if (copy.createdAt !== undefined) sqliteMessage.createdAt = copy.createdAt
    return sqliteMessage
  })
}

function eventPartsFromCanonicalEvents(events: CanonicalRadiusAgentEvent[]): ChatMessagePart[] {
  return visibleCanonicalRadiusEvents(events)
    .flatMap((event) => agentEventsFromCanonicalEvent(event))
    .map(sanitizeAgentEventForHistory)
    .filter((event): event is AgentEvent => event !== null)
    .map((event) => ({
      type: 'data-normalizedAgentEvent',
      data: event,
    }))
}

function stringPayload(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function agentEventsFromCanonicalEvent(event: CanonicalRadiusAgentEvent): AgentEvent[] {
  const base = {
    runId: event.runId,
    timestampMs: event.createdAt,
  }
  if (event.kind === 'turn.error') {
    return [{
      ...base,
      type: 'error',
      message: stringPayload(event.payload.message, 'Agent turn failed.'),
      ...(event.payload.details && typeof event.payload.details === 'object' && !Array.isArray(event.payload.details)
        ? { details: event.payload.details as Record<string, unknown> }
        : {}),
    }]
  }
  if (event.kind === 'system.notice') {
    return [{
      ...base,
      type: 'system',
      level: event.payload.level === 'warning' || event.payload.level === 'error'
        ? event.payload.level
        : 'info',
      message: stringPayload(event.payload.message),
      display: event.payload.display === 'status' ? 'status' : 'notice',
      ...(event.payload.presentation === 'stopped'
        || event.payload.presentation === 'provider-backoff'
        || event.payload.presentation === 'reconnecting'
        ? { presentation: event.payload.presentation }
        : {}),
      ...(event.payload.details && typeof event.payload.details === 'object' && !Array.isArray(event.payload.details)
        ? { details: event.payload.details as Record<string, unknown> }
        : {}),
    }]
  }
  if (event.kind === 'tool.started' || event.kind === 'tool.output.delta' || event.kind === 'tool.completed') {
    return [{
      ...base,
      type: 'tool_call',
      subtype: event.kind === 'tool.started'
        ? 'started'
        : event.kind === 'tool.completed'
          ? event.status === 'cancelled'
            ? 'cancelled'
            : 'completed'
          : 'streaming',
      callId: stringPayload(event.payload.toolId, event.parentId ?? event.eventId),
      toolName: stringPayload(event.payload.toolName, 'tool'),
      toolLabel: stringPayload(event.payload.label, stringPayload(event.payload.toolName, 'Running tool')),
      args: event.payload.args as Record<string, unknown> | undefined,
      ...(event.kind === 'tool.output.delta'
        ? { streamingOutput: stringPayload(event.payload.text) }
        : {}),
      ...(event.kind === 'tool.completed'
        ? { result: event.payload.result }
        : {}),
    }]
  }
  if (event.kind === 'permission.requested') {
    return [{
      ...base,
      type: 'tool_call',
      subtype: 'pending',
      callId: stringPayload(event.payload.toolId, stringPayload(event.payload.permissionId, event.eventId)),
      toolName: stringPayload(event.payload.toolName, 'permission'),
      toolLabel: 'Permission requested',
      args: {
        permissionRequest: event.payload.request,
      },
      requiresApproval: true,
    }]
  }
  return []
}

function completedAssistantMessage(
  request: BrowserShellChatTurnStartRequest,
  events: CanonicalRadiusAgentEvent[],
  end: BrowserShellChatEndPayload,
): ChatMessage | null {
  const segment = end.completion ? end.completion.reply : finalAssistantSegmentFromEvents(events)
  const parts: ChatMessagePart[] = []
  if (segment) parts.push({ type: 'text', text: segment.text })
  parts.push(...eventPartsFromCanonicalEvents(events))
  if (!end.ok && parts.length === 0 && end.message) {
    parts.push({
      type: 'data-normalizedAgentEvent',
      data: {
        type: 'error',
        runId: request.requestId,
        message: end.message,
      },
    })
  }
  if (parts.length === 0) return null
  return {
    id: `assistant-${request.requestId}`,
    role: 'assistant',
    parts,
    metadata: {
      createdAt: Date.now(),
      provider: request.context.runtime.provider,
      model: request.context.runtime.model,
      ...(segment ? { runId: segment.runId } : {}),
      radiusTranscriptProjection: {
        version: CHAT_HISTORY_TRANSCRIPT_PROJECTION_VERSION,
        assistantTextMode: CHAT_HISTORY_ASSISTANT_TEXT_MODE,
      },
    },
  }
}

export async function persistChatTurnStartedHistory(
  request: BrowserShellChatTurnStartRequest,
  store: SqliteChatHistoryStore = getDefaultStore(),
): Promise<void> {
  const messages = historyMessagesFromRequest(request)
  if (messages.length === 0) return
  await store.save({
    scopeId: request.context.identity.scopeId,
    sessionId: request.context.identity.sessionId,
    persistenceRootPath: request.context.identity.persistenceRootPath,
    state: {
      messages: sqliteMessagesFromChatMessages(messages),
      persistence: { updatedAt: Date.now() },
    },
  })
}

export async function persistChatTurnCompletedHistory(
  request: BrowserShellChatTurnStartRequest,
  events: CanonicalRadiusAgentEvent[],
  end: BrowserShellChatEndPayload,
  store: SqliteChatHistoryStore = getDefaultStore(),
  acceptedSteers: readonly ChatMessage[] = [],
): Promise<void> {
  const messages = historyMessagesFromRequest(request)
  for (const steer of acceptedSteers) {
    const saved = sanitizeMessageForHistory(steer)
    if (saved) messages.push(saved)
  }
  const assistantMessage = completedAssistantMessage(request, events, end)
  if (assistantMessage) messages.push(assistantMessage)
  if (messages.length === 0) return
  await store.save({
    scopeId: request.context.identity.scopeId,
    sessionId: request.context.identity.sessionId,
    persistenceRootPath: request.context.identity.persistenceRootPath,
    state: {
      messages: sqliteMessagesFromChatMessages(messages),
      persistence: { updatedAt: Date.now() },
    },
  })
}
