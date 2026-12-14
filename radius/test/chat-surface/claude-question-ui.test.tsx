// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { createCanonicalRadiusAgentEvent, RadiusAgentEventReducer, type ToolItem } from '@inspector/chat-core'
import { QuestionPromptCard } from '../../../packages/chat-ui/src/tools/QuestionPrompt'
import { ToolHostProvider } from '../../../packages/chat-ui/src/tools/ToolHostContext'
import { createClaudeCodeCanUseTool } from '../../src/main/lib/claude-code/permissions'
import { ClaudeCodeCanonicalEventNormalizer } from '../../src/main/lib/claude-code/claude-code-canonical-events'
import { resolvePermissionReply } from '../../src/main/lib/agent-runtime/permission-router'
import type { RuntimeAgentCanonicalEventInput } from '../../src/main/lib/agent-runtime/extensions/types'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

it('routes Claude AskUserQuestion through the shared card and returns choice and free-text answers natively', async () => {
  const events: RuntimeAgentCanonicalEventInput[] = []
  const normalizer = new ClaudeCodeCanonicalEventNormalizer('claude-question-run')
  const handler = createClaudeCodeCanUseTool({
    browserToolNames: new Set(), getNormalizer: () => normalizer,
    getTaskDescription: () => undefined, leavePlanMode() {},
    getTurn: () => ({
      requestId: 'claude-question-request', runId: 'claude-question-run', modelId: 'claude-code/sonnet',
      autoApprove: true, planMode: false, permissionMode: 'auto-approve',
      sink: { emitEvent() {}, end() {}, emitCanonicalEvents: (batch) => { events.push(...batch) } },
    }),
  })
  const input = { questions: [
    { question: 'Which format?', header: 'Format', options: [{ label: 'Markdown' }, { label: 'JSON' }] },
    { question: 'Project nickname?', header: 'Nickname', options: [{ label: 'Alpha' }, { label: 'Beta' }] },
  ] }
  const abort = new AbortController()
  const pending = handler('AskUserQuestion', input, { toolUseID: 'ask-1', signal: abort.signal })
  const reducer = new RadiusAgentEventReducer()
  const runs = reducer.apply(events.map((event, index) => createCanonicalRadiusAgentEvent({
    ...event, conversationId: 'chat', turnId: 'turn', runId: 'claude-question-run', seq: index + 1, createdAt: index + 1,
  })), { isStreaming: true }).agentRuns
  const toolItems: ToolItem[] = []
  for (const run of runs) {
    for (const entry of run.items) {
      if (entry.kind === 'tool') toolItems.push(entry)
      else if (entry.kind === 'interleaved-explore' || entry.kind === 'explore') {
        for (const child of entry.items) {
          if (child.kind === 'tool') toolItems.push(child)
        }
      }
    }
  }
  const item = toolItems.find((entry) => entry.permissionRequest?.kind === 'question')!
  expect(item?.permissionRequest?.provider).toBe('claude-code')
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<ToolHostProvider value={{
      isGlobalStreaming: true, pendingMcpToolCalls: [], approvalMode: 'run_everything',
      onPermissionReply: (reply) => { expect(resolvePermissionReply(reply)).toBe(true) },
    }}><QuestionPromptCard item={item} /></ToolHostProvider>))
    expect(container.querySelector('[data-question-prompt-card]')).not.toBeNull()
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent?.includes('Markdown'))!.click()
    })
    const textarea = Array.from(container.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="Other answer"]')).at(-1)!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'Radius demo')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === 'Send')!.click()
    })
    expect(await pending).toEqual({ behavior: 'allow', updatedInput: { ...input, answers: {
      'Which format?': 'Markdown', 'Project nickname?': 'Radius demo',
    } } })
    expect(events.some((event) => event.kind === 'system.notice' && event.payload?.presentation === 'steering')).toBe(false)
  } finally {
    abort.abort()
    await act(async () => root.unmount())
    container.remove()
  }
})
