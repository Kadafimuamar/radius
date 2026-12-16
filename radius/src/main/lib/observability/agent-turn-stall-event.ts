import { diagnosticId } from './agent-turn-diagnostics'
import { stallPhase, type TurnStallReport } from './agent-turn-stall-monitor'

/** Pure, bounded and content-free payload used by production and the live probe. */
export function buildTurnStallEvent(report: TurnStallReport) {
  const { state, context, at } = report
  const phase = state.episode?.phase ?? stallPhase(state)
  const provider = ['claude-code', 'codex', 'codex-bridge', 'cursor'].includes(context.provider) ? context.provider : 'other'
  const classification = state.episode?.classification ?? 'unknown'
  const toolName = state.episode?.toolName ?? 'none'
  const outcome = report.outcome ?? 'pending'
  const open = report.kind === 'stalled' || report.kind === 'escalated'
  const age = (time: number | null) => time === null ? null : Math.max(0, at - time)
  const pendingTools = [...state.tools.values()].slice(0, 16).map((tool) => ({
    id: tool.alias, name: tool.name, phase: tool.phase, commandSummary: tool.command,
    ageMs: age(tool.startedAt), progressAgeMs: age(tool.lastProgressAt), signalAgeMs: age(tool.lastSignalAt),
    heartbeatAgeMs: age(tool.lastHeartbeatAt),
    timeoutMs: tool.timeoutMs, requestedBackground: tool.background, taskBacked: tool.taskBacked,
  }))
  return {
    message: open
      ? `${classification === 'tool-running-without-output' ? 'Agent tool quiet with live heartbeats' : 'Agent has no observable progress'} (${provider}, ${phase}, ${toolName})`
      : `Agent stall outcome: ${outcome} (${provider}, ${phase}, ${toolName})`,
    level: open ? state.episode?.severity ?? 'warning' : outcome === 'failed' ? 'warning' as const : 'info' as const,
    fingerprint: ['agent-turn-stall-v2', provider, phase, toolName, classification, open ? 'started' : 'outcome'],
    tags: { component: 'agent-turn-stall', diagnosticSchema: '2', provider, stallPhase: phase, stalledTool: toolName, classification, outcome },
    extra: {
      schemaVersion: 2,
      episodeStage: report.kind,
      requestId: diagnosticId(context.requestId), turnId: diagnosticId(context.turnId),
      runId: diagnosticId(context.runId), conversationId: diagnosticId(context.conversationId),
      modelId: diagnosticId(context.model), episodeId: `${diagnosticId(context.runId)}:${state.episode?.id ?? state.stallCount}`,
      observedAt: new Date(at).toISOString(), phase, classification, outcome,
      noProgressMs: report.silentMs, turnAgeMs: age(state.turnStartedAt),
      lastCanonicalAgeMs: age(state.lastCanonicalAt), lastProgressKind: state.lastActivityKind,
      lastProgressSeq: state.lastActivitySeq, canonicalEventCount: state.eventCount,
      // Keep numeric context usage outside Sentry's credential-key scrubber.
      contextUsageCount: state.usedTokens,
      pendingToolCount: state.tools.size, pendingPermissionCount: state.permissions.size,
      omittedToolCount: Math.max(0, state.tools.size - pendingTools.length) + state.omittedTools,
      runtimePhase: context.runtimePhase, subscriberCount: context.subscriberCount,
      hostDestroyed: context.hostDestroyed, browserControlActive: context.browserControlActive,
      heartbeatCount: state.heartbeatCount, heartbeatAgeMs: age(state.lastHeartbeatAt),
      lastHeartbeatGapMs: state.lastHeartbeatGapMs, maxHeartbeatGapMs: state.maxHeartbeatGapMs,
      heartbeatSource: 'radius-timer',
      pendingTools, triggerTool: state.episode?.toolId ? state.tools.get(state.episode.toolId)?.alias ?? null : null,
      sdk: { ...state.sdk, receivedAgeMs: age(state.sdk.receivedAt), normalizedAgeMs: age(state.sdk.normalizedAt), deliveredAgeMs: age(state.sdk.deliveredAt) },
      heartbeatDelayMs: state.checkDelayMs, timeline: state.timeline,
      cancelRequestedAgeMs: age(state.cancelRequestedAt),
      resumedWith: report.resumedWith ?? null,
    },
  }
}
