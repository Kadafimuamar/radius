import type {
  AgentAssistantEvent,
  AgentContextEvent,
  AgentErrorEvent,
  AgentEvent,
  AgentResultEvent,
  AgentThinkingEvent,
  AgentToolCallEvent,
  ToolKind,
  ToolMetadata,
  ToolProtocol,
} from './types'

export const RADIUS_AGENT_EVENT_PROTOCOL = 'radius.agent.event' as const
export const RADIUS_AGENT_EVENT_VERSION = 1 as const

export type RadiusAgentEventProtocol = typeof RADIUS_AGENT_EVENT_PROTOCOL
export type RadiusAgentEventVersion = typeof RADIUS_AGENT_EVENT_VERSION

export type RadiusAgentEventType =
  | 'turn.started'
  | 'turn.completed'
  | 'turn.error'
  | 'message.started'
  | 'message.delta'
  | 'message.completed'
  | 'reasoning.started'
  | 'reasoning.summary.started'
  | 'reasoning.delta'
  | 'reasoning.completed'
  | 'tool.started'
  | 'tool.output.delta'
  | 'tool.completed'
  | 'file.patch.updated'
  | 'mcp.progress'
  | 'context.updated'
  | 'system.notice'

export type RadiusEventSource = string
export type RadiusItemStatus = 'inProgress' | 'completed' | 'error' | 'cancelled'

export interface RadiusAgentEventBase {
  protocol: RadiusAgentEventProtocol
  version: RadiusAgentEventVersion
  type: RadiusAgentEventType
  source: RadiusEventSource
  runId: string
  threadId: string
  turnId: string
  timestampMs: number
  raw?: unknown
}

export interface RadiusTurnStartedEvent extends RadiusAgentEventBase {
  type: 'turn.started'
}

export interface RadiusTurnCompletedEvent extends RadiusAgentEventBase {
  type: 'turn.completed'
  exitCode?: number
  result?: unknown
}

export interface RadiusTurnErrorEvent extends RadiusAgentEventBase {
  type: 'turn.error'
  error: {
    message: string
    code?: string
  }
}

export interface RadiusMessageStartedEvent extends RadiusAgentEventBase {
  type: 'message.started'
  itemId: string
  role: 'assistant'
}

export interface RadiusMessageDeltaEvent extends RadiusAgentEventBase {
  type: 'message.delta'
  itemId: string
  role: 'assistant'
  text: string
}

export interface RadiusMessageCompletedEvent extends RadiusAgentEventBase {
  type: 'message.completed'
  itemId: string
  role: 'assistant'
  text: string
}

export interface RadiusReasoningStartedEvent extends RadiusAgentEventBase {
  type: 'reasoning.started'
  itemId: string
  channel?: 'summary' | 'detail'
}

export interface RadiusReasoningSummaryStartedEvent extends RadiusAgentEventBase {
  type: 'reasoning.summary.started'
  itemId: string
  summaryIndex: number
}

export interface RadiusReasoningDeltaEvent extends RadiusAgentEventBase {
  type: 'reasoning.delta'
  itemId: string
  text: string
  channel: 'summary' | 'detail'
  summaryIndex?: number
  contentIndex?: number
}

export interface RadiusReasoningCompletedEvent extends RadiusAgentEventBase {
  type: 'reasoning.completed'
  itemId: string
}

export interface RadiusToolDescriptor {
  id: string
  name: string
  label: string
  kind: ToolKind
  protocol: ToolProtocol
  args?: Record<string, unknown>
  command?: string
  cwd?: string
  isExploreLike: boolean
  mcp?: {
    serverId: string
    toolName: string
  }
}

export interface RadiusToolStartedEvent extends RadiusAgentEventBase {
  type: 'tool.started'
  itemId: string
  tool: RadiusToolDescriptor
}

export interface RadiusToolOutputDeltaEvent extends RadiusAgentEventBase {
  type: 'tool.output.delta'
  itemId: string
  tool: RadiusToolDescriptor
  text: string
  stream?: 'stdout' | 'stderr' | 'log'
}

export interface RadiusToolCompletedEvent extends RadiusAgentEventBase {
  type: 'tool.completed'
  itemId: string
  tool: RadiusToolDescriptor
  status: Extract<RadiusItemStatus, 'completed' | 'error' | 'cancelled'>
  result?: unknown
}

export interface RadiusFileChange {
  path: string
  kind: 'add' | 'modify' | 'delete'
  patch?: string
  linesAdded?: number
  linesRemoved?: number
}

export interface RadiusFilePatchUpdatedEvent extends RadiusAgentEventBase {
  type: 'file.patch.updated'
  itemId: string
  tool: RadiusToolDescriptor
  file: RadiusFileChange
}

export interface RadiusMcpProgressEvent extends RadiusAgentEventBase {
  type: 'mcp.progress'
  itemId: string
  tool: RadiusToolDescriptor
  message: string
}

export interface RadiusContextUpdatedEvent extends RadiusAgentEventBase {
  type: 'context.updated'
  usedTokens?: number
  maxTokens?: number
  inputTokens?: number
  outputTokens?: number
  cachedTokens?: number
}

export interface RadiusSystemNoticeEvent extends RadiusAgentEventBase {
  type: 'system.notice'
  level: 'info' | 'warning' | 'error'
  message: string
  display?: 'notice' | 'status'
  presentation?: 'stopped' | 'provider-backoff' | 'reconnecting' | 'steering'
  details?: Record<string, unknown>
}

export type RadiusAgentEvent =
  | RadiusTurnStartedEvent
  | RadiusTurnCompletedEvent
  | RadiusTurnErrorEvent
  | RadiusMessageStartedEvent
  | RadiusMessageDeltaEvent
  | RadiusMessageCompletedEvent
  | RadiusReasoningStartedEvent
  | RadiusReasoningSummaryStartedEvent
  | RadiusReasoningDeltaEvent
  | RadiusReasoningCompletedEvent
  | RadiusToolStartedEvent
  | RadiusToolOutputDeltaEvent
  | RadiusToolCompletedEvent
  | RadiusFilePatchUpdatedEvent
  | RadiusMcpProgressEvent
  | RadiusContextUpdatedEvent
  | RadiusSystemNoticeEvent

export function createRadiusAgentEventBase(
  input: Omit<RadiusAgentEventBase, 'protocol' | 'version'>,
): RadiusAgentEventBase {
  return {
    protocol: RADIUS_AGENT_EVENT_PROTOCOL,
    version: RADIUS_AGENT_EVENT_VERSION,
    ...input,
  }
}

export function projectRadiusAgentEventsToAgentEvents(events: RadiusAgentEvent[]): AgentEvent[] {
  return events.flatMap((event) => projectRadiusAgentEventToAgentEvents(event))
}

export function projectRadiusAgentEventToAgentEvents(event: RadiusAgentEvent): AgentEvent[] {
  switch (event.type) {
    case 'turn.started':
    case 'message.started':
    case 'reasoning.summary.started':
      return []

    case 'context.updated': {
      const context: AgentContextEvent = {
        type: 'context',
        subtype: 'updated',
        runId: event.runId,
        timestampMs: event.timestampMs,
        usedTokens: event.usedTokens,
        maxTokens: event.maxTokens,
        inputTokens: event.inputTokens,
        outputTokens: event.outputTokens,
        cachedTokens: event.cachedTokens,
        contextSource: 'provider',
        raw: event,
        __adapter: event.source,
      }
      return [context]
    }

    case 'turn.completed': {
      const result: AgentResultEvent = {
        type: 'result',
        runId: event.runId,
        timestampMs: event.timestampMs,
        exitCode: event.exitCode ?? 0,
        raw: event,
        __adapter: event.source,
      }
      return [result]
    }

    case 'turn.error': {
      const error: AgentErrorEvent = {
        type: 'error',
        runId: event.runId,
        timestampMs: event.timestampMs,
        message: event.error.message,
        raw: event,
        __adapter: event.source,
      }
      return [error]
    }

    case 'system.notice':
      return [{
        type: 'system',
        runId: event.runId,
        timestampMs: event.timestampMs,
        level: event.level,
        message: event.message,
        display: event.display,
        presentation: event.presentation,
        details: event.details,
        raw: event,
        __adapter: event.source,
      }]

    case 'message.delta': {
      if (!event.text || event.text.trim().toLowerCase() === 'none') return []
      const assistant: AgentAssistantEvent = {
        type: 'assistant',
        runId: event.runId,
        timestampMs: event.timestampMs,
        text: event.text,
        modelCallId: event.itemId,
        isFinal: false,
        raw: event,
        __adapter: event.source,
      }
      return [assistant]
    }

    case 'message.completed': {
      if (!event.text || event.text.trim().toLowerCase() === 'none') return []
      const assistant: AgentAssistantEvent = {
        type: 'assistant',
        runId: event.runId,
        timestampMs: event.timestampMs,
        text: event.text,
        modelCallId: event.itemId,
        isFinal: true,
        raw: event,
        __adapter: event.source,
      }
      return [assistant]
    }

    case 'reasoning.started': {
      const thinking: AgentThinkingEvent = {
        type: 'thinking',
        subtype: 'started',
        runId: event.runId,
        timestampMs: event.timestampMs,
        text: '',
        raw: event,
        __adapter: event.source,
      }
      return [thinking]
    }

    case 'reasoning.delta': {
      if (!event.text) return []
      const thinking: AgentThinkingEvent = {
        type: 'thinking',
        subtype: 'delta',
        runId: event.runId,
        timestampMs: event.timestampMs,
        text: event.text,
        raw: event,
        __adapter: event.source,
      }
      return [thinking]
    }

    case 'reasoning.completed':
      return []

    case 'tool.started':
      return [projectRadiusToolEvent(event, 'started')]

    case 'tool.output.delta': {
      if (!event.text) return []
      return [projectRadiusToolEvent(event, 'streaming', event.text)]
    }

    case 'file.patch.updated':
      return [projectRadiusFilePatchEvent(event)]

    case 'mcp.progress': {
      if (!event.message) return []
      return [projectRadiusToolEvent(event, 'streaming', event.message)]
    }

    case 'tool.completed':
      return [projectRadiusToolEvent(
        event,
        event.status === 'cancelled' ? 'cancelled' : 'completed',
        undefined,
        event.result,
      )]
  }
}

function toolMetadata(tool: RadiusToolDescriptor): ToolMetadata {
  return {
    kind: tool.kind,
    protocol: tool.protocol,
    isExploreLike: tool.isExploreLike,
    ...(tool.command ? { command: tool.command } : {}),
    ...(tool.mcp ? { mcp: tool.mcp } : {}),
  }
}

function projectRadiusToolEvent(
  event: RadiusToolStartedEvent | RadiusToolOutputDeltaEvent | RadiusToolCompletedEvent | RadiusMcpProgressEvent,
  subtype: AgentToolCallEvent['subtype'],
  streamingOutput?: string,
  result?: unknown,
): AgentToolCallEvent {
  return {
    type: 'tool_call',
    subtype,
    runId: event.runId,
    timestampMs: event.timestampMs,
    callId: event.itemId,
    toolName: event.tool.name,
    toolLabel: event.tool.label,
    args: event.tool.args,
    ...(streamingOutput ? { streamingOutput } : {}),
    ...(result === undefined ? {} : { result: toAgentToolResult(event.tool, result, event.type === 'tool.completed' ? event.status : undefined) }),
    raw: event,
    __adapter: event.source,
    tool: toolMetadata(event.tool),
  }
}

function projectRadiusFilePatchEvent(event: RadiusFilePatchUpdatedEvent): AgentToolCallEvent {
  return {
    type: 'tool_call',
    subtype: 'streaming',
    runId: event.runId,
    timestampMs: event.timestampMs,
    callId: event.itemId,
    toolName: event.tool.name,
    toolLabel: event.tool.label,
    args: { ...(event.tool.args ?? {}), path: event.file.path },
    streamingOutput: event.file.patch ?? '',
    raw: event,
    __adapter: event.source,
    tool: toolMetadata(event.tool),
  }
}

function toAgentToolResult(
  tool: RadiusToolDescriptor,
  result: unknown,
  status?: RadiusToolCompletedEvent['status'],
): AgentToolCallEvent['result'] {
  if (status && status !== 'completed') {
    return { error: result }
  }

  if (tool.protocol === 'bash' || tool.kind === 'terminal') {
    const text = typeof result === 'string'
      ? result
      : typeof result === 'object' && result
        ? String((result as { stdout?: unknown; output?: unknown }).stdout ?? (result as { output?: unknown }).output ?? '')
        : ''
    return {
      success: {
        command: tool.command ?? '',
        stdout: text,
        stderr: typeof result === 'object' && result ? String((result as { stderr?: unknown }).stderr ?? '') : '',
        exitCode: typeof result === 'object' && result && typeof (result as { exitCode?: unknown }).exitCode === 'number'
          ? (result as { exitCode: number }).exitCode
          : 0,
      },
    }
  }

  return { success: result }
}
