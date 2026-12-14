import { boundedFailureCategory, diagnosticCommand, diagnosticMessageType, diagnosticToolName, type TurnRuntimeDiagnostic } from './agent-turn-diagnostics'

export const DEFAULT_TURN_STALL_THRESHOLD_MS = 90_000
const MAX_TIMELINE = 30
const MAX_TOOLS = 128

export interface PendingTurnTool {
  id: string
  progressGroupId: string | null
  alias: string
  name: string
  startedAt: number
  lastProgressAt: number
  approvalStartedAt: number | null
  approvalWaitMs: number
  lastSignalAt: number
  lastHeartbeatAt: number | null
  phase: 'requested' | 'pre-execution' | 'running' | 'result-received'
  canonicalStarted: boolean
  command: string | null
  timeoutMs: number | null
  background: boolean
  taskBacked: boolean
}

export interface TurnStallState {
  turnStartedAt: number
  lastActivityAt: number
  lastCanonicalAt: number
  lastActivityKind: string
  lastActivitySeq: number | null
  eventCount: number
  tools: Map<string, PendingTurnTool>
  permissions: Map<string, string | null>
  completedToolIds: Set<string>
  toolCounter: number
  omittedTools: number
  usedTokens: number | null
  reportedAt: number | null
  stallCount: number
  episode: { id: number; since: number; toolId: string | null; phase: string; toolName: string; classification: string; severity: 'info' | 'warning' } | null
  timeline: Array<Record<string, string | number | boolean | null>>
  sdk: { receivedAt: number | null; normalizedAt: number | null; deliveredAt: number | null; messageType: string | null; messageSubtype: string | null; resultIsError?: boolean; canonicalCount: number | null; deliveredCount: number | null; messageCount: number; stderrBytes: number; errorCategory: string | null; exitCode: number | null; state: 'unknown' | 'active' | 'error' | 'closed'; runtimeVersion: string | null }
  lastCheckAt: number
  checkDelayMs: number
  cancelRequestedAt: number | null
  terminal: boolean
  heartbeatCount: number
  lastHeartbeatAt: number | null
  lastHeartbeatGapMs: number | null
  maxHeartbeatGapMs: number
  lastEpisode: TurnStallState['episode']
}

export interface TurnStallContext {
  requestId: string
  turnId: string
  runId: string
  conversationId: string
  provider: string
  model: string
  runtimePhase?: string
  pendingPermissionCount?: number
  subscriberCount?: number
  hostDestroyed?: boolean
  browserControlActive?: boolean
}

export interface TurnStallReport {
  kind: 'stalled' | 'escalated' | 'recovered' | 'ended-stalled' | 'ended-after-recovery'
  silentMs: number
  at: number
  state: TurnStallState
  context: TurnStallContext
  resumedWith?: string
  endKind?: string
  outcome?: 'progressed' | 'completed' | 'failed' | 'cancelled' | 'disposed'
}
export type TurnStallReporter = (report: TurnStallReport) => void

export function createTurnStallState(now = Date.now()): TurnStallState {
  return {
    turnStartedAt: now, lastActivityAt: now, lastCanonicalAt: now,
    lastActivityKind: 'turn.started', lastActivitySeq: null, eventCount: 0,
    tools: new Map(), permissions: new Map(), completedToolIds: new Set(), toolCounter: 0, omittedTools: 0, usedTokens: null,
    reportedAt: null, stallCount: 0, episode: null, timeline: [],
    sdk: { receivedAt: null, normalizedAt: null, deliveredAt: null, messageType: null, messageSubtype: null, canonicalCount: null, deliveredCount: null, messageCount: 0, stderrBytes: 0, errorCategory: null, exitCode: null, state: 'unknown', runtimeVersion: null },
    lastCheckAt: now, checkDelayMs: 0, cancelRequestedAt: null, terminal: false,
    heartbeatCount: 0, lastHeartbeatAt: null, lastHeartbeatGapMs: null, maxHeartbeatGapMs: 0, lastEpisode: null,
  }
}

function remember(state: TurnStallState, now: number, entry: Record<string, string | number | boolean | null>): void {
  state.timeline.push({ offsetMs: Math.max(0, now - state.turnStartedAt), ...entry })
  if (state.timeline.length > MAX_TIMELINE) state.timeline.shift()
}

function copyState(state: TurnStallState): TurnStallState {
  return { ...state, tools: new Map([...state.tools].map(([id, tool]) => [id, { ...tool }])), permissions: new Map(state.permissions), completedToolIds: new Set(state.completedToolIds), sdk: { ...state.sdk }, timeline: state.timeline.map((e) => ({ ...e })), episode: state.episode && { ...state.episode } }
}

function publish(state: TurnStallState, context: TurnStallContext, report: TurnStallReporter, now: number, fields: Pick<TurnStallReport, 'kind' | 'outcome' | 'resumedWith' | 'endKind'>): void {
  try {
    report({ ...fields, at: now, silentMs: Math.max(0, now - (state.episode?.since ?? state.lastActivityAt)), state: copyState(state), context: { ...context } })
  } catch { /* Reporting must never interrupt delivery or settlement. */ }
}

function toolFor(state: TurnStallState, id: string, name: unknown, now: number): PendingTurnTool | undefined {
  let tool = state.tools.get(id)
  if (!tool && state.completedToolIds.has(id)) return undefined
  if (!tool && state.tools.size < MAX_TOOLS) {
    tool = { id, progressGroupId: null, alias: `tool-${++state.toolCounter}`, name: diagnosticToolName(name), startedAt: now, approvalStartedAt: null, approvalWaitMs: 0, lastProgressAt: now, lastSignalAt: now, lastHeartbeatAt: null, phase: 'requested', canonicalStarted: false, command: null, timeoutMs: null, background: false, taskBacked: false }
    state.tools.set(id, tool)
  } else if (!tool) state.omittedTools += 1
  return tool
}

function updateToolArgs(tool: PendingTurnTool, args: Record<string, unknown>): void {
  const command = diagnosticCommand(args.command ?? args.cmd)
  if (command) tool.command = command
  if (typeof args.timeout === 'number' && Number.isFinite(args.timeout) && args.timeout >= 0) tool.timeoutMs = args.timeout
  if (typeof args.run_in_background === 'boolean') tool.background = args.run_in_background
}

/** A separate channel: SDK traffic must not impersonate completed agent work. */
export function noteTurnDiagnostic(state: TurnStallState, signal: TurnRuntimeDiagnostic, now = Date.now()): void {
  if (state.terminal) return
  const sdk = state.sdk
  if (signal.kind === 'interrupt.requested') state.cancelRequestedAt = now
  if (signal.runtimeVersion && /^\d+\.\d+\.\d+$/.test(signal.runtimeVersion)) sdk.runtimeVersion = signal.runtimeVersion
  if (signal.kind === 'sdk.received') {
    sdk.receivedAt = now
    sdk.messageCount += 1
    sdk.messageType = diagnosticMessageType(signal.messageType)
    sdk.messageSubtype = signal.messageSubtype ? diagnosticMessageType(signal.messageSubtype, true) : null
    sdk.state = 'active'
    sdk.resultIsError = signal.messageType === 'result' && typeof signal.resultIsError === 'boolean' ? signal.resultIsError : undefined
    // Claude may send a structured assistant error just before a generic result.
    if (signal.messageType === 'assistant') sdk.errorCategory = signal.errorCategory ? boundedFailureCategory(signal.errorCategory) : null
  } else if (signal.kind === 'sdk.normalized') {
    sdk.normalizedAt = now
    sdk.canonicalCount = Math.max(0, Math.min(10000, signal.canonicalCount ?? 0))
  } else if (signal.kind === 'sdk.delivered') {
    sdk.deliveredAt = now
    sdk.deliveredCount = Math.max(0, Math.min(10000, signal.canonicalCount ?? 0))
  } else if (signal.kind === 'sdk.stderr') {
    sdk.stderrBytes += Math.max(0, signal.byteCount ?? 0)
  } else if (signal.kind === 'sdk.error') {
    sdk.state = 'error'
    const category = boundedFailureCategory(signal.errorCategory)
    if (!sdk.errorCategory || sdk.errorCategory === 'unknown' || sdk.messageType !== 'result') sdk.errorCategory = category
    sdk.exitCode = typeof signal.exitCode === 'number' && Number.isInteger(signal.exitCode) ? signal.exitCode : null
  } else if (signal.kind === 'sdk.closed') sdk.state = 'closed'
  if (signal.toolId && (signal.kind === 'tool.pre-execution' || signal.kind === 'tool.result')) {
    const tool = toolFor(state, signal.toolId, signal.toolName, now)
    if (tool) {
      tool.phase = signal.kind === 'tool.pre-execution' ? 'pre-execution' : 'result-received'
      tool.lastSignalAt = now
      updateToolArgs(tool, { command: signal.command, timeout: signal.timeoutMs, run_in_background: signal.background })
    }
  }
  if (signal.kind === 'sdk.received' && signal.toolId) {
    const tool = state.tools.get(signal.toolId)
    if (tool) {
      tool.lastSignalAt = now
      if (signal.heartbeat) {
        tool.lastHeartbeatAt = now
        if (tool.phase !== 'result-received') tool.phase = 'running'
      }
    }
  }
  // Count deltas without allowing them to evict the entire lifecycle timeline.
  if (!['sdk.normalized', 'sdk.delivered', 'sdk.stderr'].includes(signal.kind) && (signal.kind !== 'sdk.received' || !['stream_event', 'tool_progress'].includes(signal.messageType ?? ''))) {
    remember(state, now, { kind: signal.kind, messageType: diagnosticMessageType(signal.messageType), subtype: signal.messageSubtype ? diagnosticMessageType(signal.messageSubtype, true) : null, tool: signal.toolId ? state.tools.get(signal.toolId)?.alias ?? null : null, errorCategory: sdk.errorCategory })
  }
}

function beginApproval(state: TurnStallState, permissionId: string, toolId: string | null, now: number): void {
  if (!state.permissions.has(permissionId) && state.permissions.size >= MAX_TOOLS) return
  state.permissions.set(permissionId, toolId)
  const tool = toolId ? state.tools.get(toolId) : undefined
  if (tool && tool.approvalStartedAt === null) tool.approvalStartedAt = now
}

function finishApproval(state: TurnStallState, permissionId: string, now: number): void {
  const id = state.permissions.get(permissionId)
  if (!state.permissions.delete(permissionId)) return
  const tool = id ? state.tools.get(id) : undefined
  if (tool && id && ![...state.permissions.values()].includes(id)) {
    if (tool.approvalStartedAt !== null) tool.approvalWaitMs += Math.max(0, now - tool.approvalStartedAt)
    tool.approvalStartedAt = null
    tool.lastProgressAt = now
  }
}

interface ActivityEvent { kind: string; source?: string; seq?: number; status?: string; payload?: Record<string, unknown> }

export function noteTurnActivity(state: TurnStallState, event: ActivityEvent, context: TurnStallContext, report: TurnStallReporter, now = Date.now()): void {
  if (state.terminal) return
  if (event.kind === 'turn.heartbeat') {
    const gap = Math.max(0, now - (state.lastHeartbeatAt ?? state.turnStartedAt))
    state.heartbeatCount += 1
    state.lastHeartbeatAt = now
    state.lastHeartbeatGapMs = gap
    state.maxHeartbeatGapMs = Math.max(state.maxHeartbeatGapMs, gap)
    return // A Radius timer is scheduling evidence, not provider liveness.
  }
  const payload = event.payload ?? {}
  const id = typeof payload.toolId === 'string' ? payload.toolId : null
  const previous = id ? state.tools.get(id) : undefined
  if (event.kind === 'turn.completed' || event.kind === 'turn.error') {
    const outcome = state.cancelRequestedAt !== null || event.status === 'cancelled' || payload.reason === 'aborted' ? 'cancelled'
      : event.kind === 'turn.error' || event.status === 'failed' ? 'failed' : 'completed'
    endTurnStall(state, context, report, outcome, now)
    return
  }
  // Same-ID starts are metadata/elapsed-label updates, not new executions.
  const hasOutput = [payload.text, payload.delta, payload.output].some((value) => typeof value === 'string' && value.length > 0)
  // Native child lifecycle receipts have no corresponding tool.started row.
  const childActivity = ((event.source === 'claude-code' && payload.toolName === 'ClaudeSubagentActivity')
    || (event.source === 'codex-bridge' && payload.toolName === 'CodexSubagentActivity'))
    && (payload.tool as { kind?: string } | undefined)?.kind === 'subagent'
  const newChildActivity = childActivity && id !== null && !state.completedToolIds.has(id)
  const meaningful = event.kind === 'tool.started' ? (!previous?.canonicalStarted || previous.name === 'CodexPlan') && !(id && state.completedToolIds.has(id))
    : (event.kind === 'tool.completed' && (!id || Boolean(previous) || newChildActivity)) || (event.kind === 'tool.output.delta' && hasOutput)
      || /^(?:message|reasoning)\.(?:started|delta|completed)$/.test(event.kind)
  const episodeTool = state.episode?.toolId ? state.tools.get(state.episode.toolId) : undefined
  const matchesEpisode = state.episode?.toolId === null || (id !== null && id === state.episode?.toolId)
    || (previous?.progressGroupId !== null && previous?.progressGroupId !== undefined && previous.progressGroupId === episodeTool?.progressGroupId)
  if (state.episode && meaningful && matchesEpisode) {
    publish(state, context, report, now, { kind: 'recovered', resumedWith: event.kind, outcome: event.kind === 'tool.completed' ? (event.status === 'failed' ? 'failed' : event.status === 'cancelled' ? 'cancelled' : 'completed') : 'progressed' })
    state.lastEpisode = state.episode && { ...state.episode }
    state.reportedAt = null
    state.episode = null
  }
  if (event.kind === 'tool.started' && id) {
    const tool = toolFor(state, id, payload.toolName, now)
    if (tool) {
      if (tool.canonicalStarted && tool.name === 'CodexPlan') tool.lastProgressAt = now
      tool.canonicalStarted = true
      tool.lastSignalAt = now
      if (event.source === 'codex-bridge' && payload.toolName === 'CodexCommandExec' && typeof payload.progressGroupId === 'string') {
        tool.progressGroupId = payload.progressGroupId
      }
      if (tool.name === 'unknown') tool.name = diagnosticToolName(payload.toolName)
      if (payload.args && typeof payload.args === 'object') updateToolArgs(tool, payload.args as Record<string, unknown>)
      if ((payload.tool as { background?: boolean } | undefined)?.background) tool.taskBacked = true
      // Plan review can block a tool without a separate permission event.
      if (event.status === 'blocked') beginApproval(state, `tool:${id}`, id, now)
      else finishApproval(state, `tool:${id}`, now)
    }
  } else if (event.kind === 'tool.completed' && id) {
    state.tools.delete(id)
    for (const [permission, toolId] of state.permissions) if (toolId === id) state.permissions.delete(permission)
    state.completedToolIds.add(id)
    if (state.completedToolIds.size > MAX_TOOLS) {
      const oldest = state.completedToolIds.values().next().value
      if (oldest) state.completedToolIds.delete(oldest)
    }
  }
  else if (event.kind === 'tool.output.delta' && previous && hasOutput) {
    // Codex keeps compound-command output on one row, but all action rows
    // describe that same execution. Do not let a silent sibling row warn.
    for (const tool of state.tools.values()) {
      if (tool === previous || (previous.progressGroupId !== null && tool.progressGroupId === previous.progressGroupId)) {
        tool.lastProgressAt = now
        tool.lastSignalAt = now
      }
    }
  }
  const permissionId = typeof payload.permissionId === 'string' ? payload.permissionId : id
  if (event.kind === 'permission.requested' && permissionId) beginApproval(state, permissionId, id, now)
  if ((event.kind === 'permission.resolved' || event.kind === 'permission.expired') && permissionId) {
    finishApproval(state, permissionId, now)
    state.lastActivityAt = now
  }
  if (event.kind === 'context.updated' && typeof payload.usedTokens === 'number') state.usedTokens = payload.usedTokens
  state.lastCanonicalAt = now
  state.eventCount += 1
  if (meaningful) {
    state.lastActivityAt = now
    state.lastActivityKind = event.kind
    state.lastActivitySeq = typeof event.seq === 'number' ? event.seq : state.lastActivitySeq
  }
  if (['tool.started', 'tool.completed', 'system.notice', 'permission.requested', 'permission.resolved', 'permission.expired'].includes(event.kind) && !(event.kind === 'tool.started' && previous)) {
    remember(state, now, { kind: event.kind, tool: previous?.alias ?? (id ? state.tools.get(id)?.alias ?? null : null) })
  }
}

/** Emits the outcome even when no subsequent error carries a breadcrumb. */
export function endTurnStall(state: TurnStallState, context: TurnStallContext, report: TurnStallReporter, outcome: NonNullable<TurnStallReport['outcome']>, now = Date.now()): void {
  if (state.terminal) return
  if (state.episode) publish(state, context, report, now, { kind: 'ended-stalled', endKind: outcome, outcome })
  else if (state.lastEpisode) {
    state.episode = state.lastEpisode
    publish(state, context, report, now, { kind: 'ended-after-recovery', endKind: outcome, outcome })
  }
  state.terminal = true
  state.reportedAt = null
  state.episode = null
}

export function checkTurnStall(state: TurnStallState, context: TurnStallContext, report: TurnStallReporter, now = Date.now(), thresholdMs = DEFAULT_TURN_STALL_THRESHOLD_MS): boolean {
  state.checkDelayMs = Math.max(0, now - state.lastCheckAt - 15_000)
  state.lastCheckAt = now
  if (state.terminal) return false
  // If only the host knows about a prompt, avoid misclassifying its wait.
  if (!state.permissions.size && (context.pendingPermissionCount ?? 0) > 0) return false
  const waitingTools = new Set(state.permissions.values())
  const candidates = [...state.tools.values()].filter((candidate) => !waitingTools.has(candidate.id)).sort((a, b) => silenceStart(a) - silenceStart(b))
  if (state.episode) {
    const tool = state.episode.toolId ? state.tools.get(state.episode.toolId) : undefined
    const urgent = candidates.find((candidate) => now - silenceStart(candidate) >= thresholdMs && !expectedQuietTool(candidate, now, thresholdMs))
    const resultSettling = tool?.phase === 'result-received' && now - tool.lastSignalAt < thresholdMs
    if (state.episode.severity === 'info' && urgent && (!resultSettling || urgent !== tool)) {
      state.episode.severity = 'warning'
      state.episode.toolId = urgent.id
      state.episode.toolName = urgent.name
      state.episode.since = silenceStart(urgent)
      state.episode.classification = urgent.phase === 'result-received' ? 'tool-result-not-settled' : 'tool-deadline-or-heartbeat-exceeded'
      publish(state, context, report, now, { kind: 'escalated' })
      return true
    }
    return false
  }
  const tool = candidates.find((candidate) => now - silenceStart(candidate) >= thresholdMs && !expectedQuietTool(candidate, now, thresholdMs)) ?? candidates[0]
  // A visible approval prompt requires user input, not stall escalation.
  if (!tool && state.permissions.size > 0) return false
  const since = tool ? silenceStart(tool) : state.lastActivityAt
  if (now - since < thresholdMs) return false
  state.reportedAt = now
  state.stallCount += 1
  const sdkSilent = state.sdk.receivedAt === null ? 'unknown' : now - state.sdk.receivedAt >= thresholdMs ? 'silent' : 'active'
  const expected = tool && expectedQuietTool(tool, now, thresholdMs)
  state.episode = { id: state.stallCount, since, toolId: tool?.id ?? null, phase: stallPhase(state), toolName: tool?.name ?? 'none', severity: expected ? 'info' : 'warning', classification: expected ? 'tool-running-without-output' : tool ? (tool.phase === 'result-received' ? 'tool-result-not-settled' : `tool-no-progress-sdk-${sdkSilent}`) : `no-progress-sdk-${sdkSilent}` }
  publish(state, context, report, now, { kind: 'stalled' })
  return true
}

function silenceStart(tool: PendingTurnTool): number {
  return tool.phase === 'result-received' ? Math.max(tool.lastProgressAt, tool.lastSignalAt) : tool.lastProgressAt
}

function expectedQuietTool(tool: PendingTurnTool, now: number, thresholdMs: number): boolean {
  return tool.phase === 'running' && tool.timeoutMs !== null && tool.timeoutMs > 0
    && now <= tool.startedAt + tool.approvalWaitMs + tool.timeoutMs + 15_000
    && tool.lastHeartbeatAt !== null && now - tool.lastHeartbeatAt < thresholdMs
}

export function stallPhase(state: TurnStallState, context?: TurnStallContext): 'permission' | 'tool' | 'model' | 'first-response' {
  if (state.permissions.size || (context?.pendingPermissionCount ?? 0) > 0) return 'permission'
  if (state.tools.size) return 'tool'
  return state.eventCount === 0 ? 'first-response' : 'model'
}
