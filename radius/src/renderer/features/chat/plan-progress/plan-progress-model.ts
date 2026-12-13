import type {
  AgentRunEntry,
  RadiusReducedPlanProgress,
  ToolItem,
} from '@inspector/chat-core'
import { projectTranscriptTools } from '../lib/project-transcript-tools'

export type PlanProgressStatus = 'completed' | 'pending' | 'in_progress' | 'cancelled'

export interface PlanProgressStep {
  id: string
  content: string
  status: PlanProgressStatus
}

export interface ActivePlanProgress {
  key: string
  steps: PlanProgressStep[]
  totalCount: number
  completedCount: number
  currentStepIndex: number
}

export interface PlanProgressState {
  activePlan: ActivePlanProgress | null
  transcriptAgentRuns: AgentRunEntry[]
}

const PLAN_PROGRESS_STATUS_ALIASES: Readonly<Record<string, PlanProgressStatus>> = {
  TODO_STATUS_COMPLETED: 'completed',
  completed: 'completed',
  TODO_STATUS_IN_PROGRESS: 'in_progress',
  inProgress: 'in_progress',
  in_progress: 'in_progress',
  TODO_STATUS_CANCELLED: 'cancelled',
  cancelled: 'cancelled',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeStatus(value: unknown): PlanProgressStatus {
  return typeof value === 'string'
    ? PLAN_PROGRESS_STATUS_ALIASES[value] ?? 'pending'
    : 'pending'
}

function planPayload(item: ToolItem): {
  todos: unknown[]
  totalCount?: unknown
} | null {
  const toolName = item.toolName?.toLowerCase() ?? ''
  const isPlanTool = item.tool?.kind === 'todos'
    || toolName === 'codexplan'
    || toolName === 'todowrite'
    || toolName === 'todoread'
  if (!isPlanTool || !isRecord(item.payload)) return null

  const args = isRecord(item.payload.args) ? item.payload.args : {}
  const result = isRecord(item.payload.result) ? item.payload.result : {}
  const success = isRecord(result.success) ? result.success : {}
  const todos = Array.isArray(success.todos)
    ? success.todos
    : Array.isArray(args.todos)
      ? args.todos
      : null
  if (!todos || todos.length === 0) return null

  return {
    todos,
    totalCount: success.totalCount ?? args.totalCount,
  }
}

export function planProgressFromToolItem(item: ToolItem): ActivePlanProgress | null {
  const payload = planPayload(item)
  if (!payload) return null

  const steps = payload.todos.flatMap<PlanProgressStep>((value, index) => {
    if (!isRecord(value)) return []
    const content = typeof value.content === 'string'
      ? value.content.trim()
      : typeof value.step === 'string'
        ? value.step.trim()
        : ''
    if (!content) return []
    return [{
      id: typeof value.id === 'string' && value.id.trim()
        ? value.id
        : `${item.key}-step-${index}`,
      content,
      status: normalizeStatus(value.status),
    }]
  })
  if (steps.length === 0) return null

  const explicitTotal = Number(payload.totalCount)
  const totalCount = Number.isFinite(explicitTotal) && explicitTotal > 0
    ? Math.max(steps.length, explicitTotal)
    : steps.length
  const completedCount = steps.filter((step) => step.status === 'completed').length
  const inProgressIndex = steps.findIndex((step) => step.status === 'in_progress')
  const nextPendingIndex = steps.findIndex((step) => step.status === 'pending')
  const currentStepIndex = inProgressIndex >= 0
    ? inProgressIndex
    : nextPendingIndex >= 0
      ? nextPendingIndex
      : steps.length - 1

  return {
    key: item.key,
    steps,
    totalCount,
    completedCount,
    currentStepIndex,
  }
}

function activePlanFromReducedState(
  plans: RadiusReducedPlanProgress[],
  activeTurnId: string | null,
): ActivePlanProgress | null {
  if (!activeTurnId) return null
  for (let index = plans.length - 1; index >= 0; index -= 1) {
    const plan = plans[index]
    if (plan.turnId !== activeTurnId) continue
    return {
      key: plan.key,
      steps: plan.steps,
      totalCount: plan.totalCount,
      completedCount: plan.completedCount,
      currentStepIndex: plan.currentStepIndex,
    }
  }
  return null
}

function turnGroupIndex(run: AgentRunEntry): number {
  return run.origin === 'agent' ? (run.parentTurnIndex ?? run.turnIndex) : run.turnIndex
}

function latestPlanForActiveTurn(
  agentRuns: AgentRunEntry[],
  activeTurnIndex: number,
  activeTurnId: string | null,
): ActivePlanProgress | null {
  for (let runIndex = agentRuns.length - 1; runIndex >= 0; runIndex -= 1) {
    const run = agentRuns[runIndex]
    const belongsToActiveTurn = activeTurnId
      ? run.turnId === activeTurnId
      : turnGroupIndex(run) === activeTurnIndex
    if (!belongsToActiveTurn) continue
    for (let itemIndex = run.items.length - 1; itemIndex >= 0; itemIndex -= 1) {
      const item = run.items[itemIndex]
      if (item.kind !== 'tool') continue
      const plan = planProgressFromToolItem(item)
      if (plan) return plan
    }
  }

  return null
}

export function derivePlanProgressState(
  agentRuns: AgentRunEntry[],
  activeTurnIndex: number | null,
  activeTurnId: string | null = null,
  reducedPlans: RadiusReducedPlanProgress[] = [],
): PlanProgressState {
  const toolIdsByTurn = new Map(reducedPlans.map(plan => [plan.turnId, new Set(plan.contributingToolIds)]))
  const transcriptAgentRuns = projectTranscriptTools(agentRuns, (tool, run) => {
    if (run.turnId && toolIdsByTurn.get(run.turnId)?.has(tool.callId)) return null
    return planProgressFromToolItem(tool) ? null : tool
  }, { includeThinking: false })

  const reducedActivePlan = activePlanFromReducedState(reducedPlans, activeTurnId)

  return {
    activePlan: reducedActivePlan ?? (activeTurnIndex === null
      ? null
      : latestPlanForActiveTurn(agentRuns, activeTurnIndex, activeTurnId)),
    transcriptAgentRuns,
  }
}
