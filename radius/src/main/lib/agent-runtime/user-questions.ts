// Provider-agnostic "ask the user a question" primitive.
//
// A question prompt is a blocking interaction that rides the existing
// permission lifecycle: the harness emits a `permission.requested`
// canonical event whose request carries `kind: 'question'` plus the
// questions, the renderer shows the question card instead of the
// approval card, and the reply arrives through the same permission
// router with an `answers` map (or as a deny whose guidance is the
// user's free-text "chat about it" message).
//
// Any harness can reuse
// this by: generating a permissionId, calling
// `buildQuestionPermissionRequest`, emitting the request through its
// turn sink, awaiting `awaitPermissionDecision` with
// `QUESTION_PROMPT_DECISIONS`, and mapping the result via
// `mapQuestionReply`. Declare the `'questions.radius-ui'` capability in
// the harness manifest.

import type {
  AgentPermissionDecisionOption,
  AgentPermissionRequest,
  AgentQuestion,
  AgentQuestionOption,
} from '@inspector/chat-core'

import type { PermissionDecisionResult } from './permission-router'

/**
 * Decisions a question card advertises. The router collapses unknown
 * ids to `'deny'`, so a stale renderer can never fabricate an answer.
 */
export const QUESTION_PROMPT_DECISIONS: AgentPermissionDecisionOption[] = [
  { id: 'allow_once', label: 'Submit answers' },
  { id: 'deny', label: 'Chat about it' },
]

/**
 * Parse an AskUserQuestion-shaped input into validated questions.
 * Returns null when the shape is unusable, so callers can fall back to
 * their generic permission path instead of prompting with a broken card.
 */
export function parseAgentQuestions(input: Record<string, unknown>): AgentQuestion[] | null {
  const rawQuestions = input.questions
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null
  const questions: AgentQuestion[] = []
  for (const raw of rawQuestions) {
    if (typeof raw !== 'object' || raw === null) return null
    const entry = raw as Record<string, unknown>
    const question = typeof entry.question === 'string' ? entry.question.trim() : ''
    const header = typeof entry.header === 'string' ? entry.header.trim() : ''
    if (!question || !header) return null
    if (!Array.isArray(entry.options) || entry.options.length === 0) return null
    const options: AgentQuestionOption[] = []
    for (const rawOption of entry.options) {
      if (typeof rawOption !== 'object' || rawOption === null) return null
      const optionEntry = rawOption as Record<string, unknown>
      const label = typeof optionEntry.label === 'string' ? optionEntry.label.trim() : ''
      if (!label) return null
      options.push({
        label,
        description: typeof optionEntry.description === 'string' ? optionEntry.description : undefined,
      })
    }
    questions.push({
      question,
      header,
      options,
      multiSelect: entry.multiSelect === true,
    })
  }
  return questions
}

/** Build the request object a question prompt emits to the renderer. */
export function buildQuestionPermissionRequest(args: {
  permissionId: string
  requestId: string
  provider: AgentPermissionRequest['provider']
  questions: AgentQuestion[]
  /** Card headline; defaults to the first question's text. */
  summary?: string
}): AgentPermissionRequest {
  return {
    permissionId: args.permissionId,
    requestId: args.requestId,
    provider: args.provider,
    summary: args.summary ?? args.questions[0]?.question ?? 'The agent has a question',
    decisions: QUESTION_PROMPT_DECISIONS,
    kind: 'question',
    questions: args.questions,
  }
}

export type QuestionReplyOutcome =
  | { type: 'answered'; answers: Record<string, string> }
  /** The user typed a free-text reply instead of answering. */
  | { type: 'chat'; text: string }
  | { type: 'declined' }

export function agentQuestionAnswerKey(question: AgentQuestion): string {
  return question.answerKey?.trim() || question.question
}

/**
 * Map a router decision into a question outcome. `'answered'` requires
 * an answer for every question key (the card enforces this; a stale or
 * hand-crafted reply that misses one collapses to `'declined'`).
 */
export function mapQuestionReply(
  result: PermissionDecisionResult,
  questions: AgentQuestion[],
): QuestionReplyOutcome {
  if (result.decision === 'deny') {
    const text = result.guidance?.trim()
    return text ? { type: 'chat', text } : { type: 'declined' }
  }
  const answers = result.answers ?? {}
  const complete = questions.every((question) => {
    const answer = answers[agentQuestionAnswerKey(question)]
    return typeof answer === 'string' && answer.trim().length > 0
  })
  if (!complete) return { type: 'declined' }
  return { type: 'answered', answers }
}
