import test from 'node:test'
import assert from 'node:assert/strict'

import type { AgentPermissionRequest } from '@inspector/chat-core'
import type { BrowserShellChatStartRequest } from '../../src/shared/chat/contracts.ts'
import type {
  RuntimeAgentCanonicalEventInput,
  RuntimeAgentTurnSink,
} from '../../src/main/lib/agent-runtime/extensions/types.ts'
import { resolvePermissionReply } from '../../src/main/lib/agent-runtime/permission-router.ts'
import { ClaudeCodeSessionManager } from '../../src/main/lib/claude-code/session-manager.ts'
import { FakeSdkClient } from './fake-sdk-client.ts'

interface SinkRecorder {
  sink: RuntimeAgentTurnSink
  events: RuntimeAgentCanonicalEventInput[]
}

function recordingSink(): SinkRecorder {
  const recorder: SinkRecorder = {
    events: [],
    sink: {
      emitEvent: () => {},
      emitCanonicalEvents: (events) => {
        recorder.events.push(...events)
      },
      end: () => {},
    },
  }
  return recorder
}

function startRequest(args: {
  conversationId: string
  permissionMode?: string
}): BrowserShellChatStartRequest {
  return {
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    conversationId: args.conversationId,
    sessionId: `session-${args.conversationId}`,
    request: {
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'hello' }] }],
    },
    context: {
      identity: {},
      runtime: {
        model: 'claude-code/opus-4-8',
        chatMode: 'agent',
        permissionMode: args.permissionMode ?? 'manual',
        intelligenceLevel: 'high',
        speed: 'standard',
      },
    },
  } as unknown as BrowserShellChatStartRequest
}

interface CanUseTool {
  (
    toolName: string,
    input: Record<string, unknown>,
    options: { toolUseID: string; agentID?: string; signal?: AbortSignal },
  ): Promise<{ behavior: string; message?: string; updatedInput?: Record<string, unknown> }>
}

async function waitUntil(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function questionInput(): Record<string, unknown> {
  return {
    questions: [
      {
        question: 'Which auth method should we use?',
        header: 'Auth',
        options: [
          { label: 'OAuth', description: 'Redirect-based login' },
          { label: 'API keys', description: 'Static keys in headers' },
        ],
      },
      {
        question: 'Which features do you want to enable?',
        header: 'Features',
        options: [
          { label: 'Sessions', description: 'Cookie sessions' },
          { label: 'Refresh tokens', description: 'Long-lived refresh' },
        ],
        multiSelect: true,
      },
    ],
  }
}

function pendingQuestionRequest(recorder: SinkRecorder): AgentPermissionRequest | null {
  const event = recorder.events.find((entry) => entry.kind === 'permission.requested')
  if (!event) return null
  const request = (event.payload as { request?: AgentPermissionRequest }).request
  return request ?? null
}

async function harnessWithTurn(args?: { permissionMode?: string; subagentPermissionTimeoutMs?: number }): Promise<{
  manager: ClaudeCodeSessionManager
  client: FakeSdkClient
  canUseTool: CanUseTool
  recorder: SinkRecorder
  request: BrowserShellChatStartRequest
  finish: () => Promise<void>
}> {
  const clients: FakeSdkClient[] = []
  const capturedOptions: Array<Record<string, unknown>> = []
  const manager = new ClaudeCodeSessionManager({
    createClient: (clientOptions) => {
      capturedOptions.push(clientOptions as unknown as Record<string, unknown>)
      const client = new FakeSdkClient()
      clients.push(client)
      return client
    },
    resolveNativeConfig: async () => ({ connected: true, mode: 'claude-config', env: {} }) as never,
    sessionStore: () => ({
      getClaudeSessionId: () => null,
      setClaudeSessionId: () => {},
      commitRefusalRetry: () => {},
    }),
    ...(args?.subagentPermissionTimeoutMs != null
      ? { subagentPermissionTimeoutMs: args.subagentPermissionTimeoutMs }
      : {}),
  })
  const recorder = recordingSink()
  const request = startRequest({ conversationId: `conv-${Math.random().toString(36).slice(2)}`, permissionMode: args?.permissionMode })
  const turn = manager.startTurn({
    requestId: request.requestId,
    chatId: request.sessionId,
    cwd: '/tmp',
    request,
    sink: recorder.sink,
  })
  await waitUntil(() => clients.length === 1 && clients[0].sent.length === 1)
  const canUseTool = (capturedOptions[0].sdkOptions as { canUseTool: CanUseTool }).canUseTool
  return {
    manager,
    client: clients[0],
    canUseTool,
    recorder,
    request,
    finish: async () => {
      clients[0].push({ type: 'result', subtype: 'success', is_error: false })
      // A registered background task holds the turn open past the result;
      // interrupt releases it (no-op when the turn already ended).
      await new Promise((resolve) => setTimeout(resolve, 25))
      manager.interruptTurn(request.requestId)
      await turn
      await manager.closeAll()
    },
  }
}

test('AskUserQuestion prompts the question card even under auto-approve', async () => {
  const harness = await harnessWithTurn({ permissionMode: 'auto-approve' })
  const input = questionInput()
  const pendingDecision = harness.canUseTool('AskUserQuestion', input, { toolUseID: 'ask-1' })
  await waitUntil(() => pendingQuestionRequest(harness.recorder) != null)

  const request = pendingQuestionRequest(harness.recorder)!
  assert.equal(request.kind, 'question')
  assert.equal(request.questions?.length, 2)
  assert.equal(request.questions?.[0]?.header, 'Auth')
  assert.deepEqual(request.decisions.map((decision) => decision.id), ['allow_once', 'deny'])
  assert.equal(request.summary, 'Which auth method should we use?')

  const answers = {
    'Which auth method should we use?': 'OAuth',
    'Which features do you want to enable?': 'Sessions, Refresh tokens',
  }
  resolvePermissionReply({
    requestId: harness.request.requestId,
    permissionId: request.permissionId,
    decision: 'allow_once',
    answers,
  })
  const decision = await pendingDecision
  assert.equal(decision.behavior, 'allow')
  assert.deepEqual(decision.updatedInput, { ...input, answers })
  await harness.finish()
})

test('a free-text reply resolves as deny with the user message', async () => {
  const harness = await harnessWithTurn()
  const pendingDecision = harness.canUseTool('AskUserQuestion', questionInput(), { toolUseID: 'ask-2' })
  await waitUntil(() => pendingQuestionRequest(harness.recorder) != null)
  const request = pendingQuestionRequest(harness.recorder)!

  resolvePermissionReply({
    requestId: harness.request.requestId,
    permissionId: request.permissionId,
    decision: 'deny',
    guidance: 'What are the tradeoffs between these?',
  })
  const decision = await pendingDecision
  assert.equal(decision.behavior, 'deny')
  assert.match(
    String(decision.message),
    /Instead of selecting an option, the user replied: "What are the tradeoffs between these\?"/,
  )
  await harness.finish()
})

test('skipping the questions resolves as a plain decline', async () => {
  const harness = await harnessWithTurn()
  const pendingDecision = harness.canUseTool('AskUserQuestion', questionInput(), { toolUseID: 'ask-3' })
  await waitUntil(() => pendingQuestionRequest(harness.recorder) != null)
  const request = pendingQuestionRequest(harness.recorder)!

  resolvePermissionReply({
    requestId: harness.request.requestId,
    permissionId: request.permissionId,
    decision: 'deny',
  })
  const decision = await pendingDecision
  assert.equal(decision.behavior, 'deny')
  assert.match(String(decision.message), /dismissed the questions to continue in chat/)
  await harness.finish()
})

test('an allow reply missing an answer collapses to a decline', async () => {
  const harness = await harnessWithTurn()
  const pendingDecision = harness.canUseTool('AskUserQuestion', questionInput(), { toolUseID: 'ask-4' })
  await waitUntil(() => pendingQuestionRequest(harness.recorder) != null)
  const request = pendingQuestionRequest(harness.recorder)!

  resolvePermissionReply({
    requestId: harness.request.requestId,
    permissionId: request.permissionId,
    decision: 'allow_once',
    answers: { 'Which auth method should we use?': 'OAuth' },
  })
  const decision = await pendingDecision
  assert.equal(decision.behavior, 'deny')
  assert.match(String(decision.message), /dismissed the questions to continue in chat/)
  await harness.finish()
})

test('an aborted turn declines a pending question', async () => {
  const harness = await harnessWithTurn()
  const controller = new AbortController()
  const pendingDecision = harness.canUseTool('AskUserQuestion', questionInput(), {
    toolUseID: 'ask-5',
    signal: controller.signal,
  })
  await waitUntil(() => pendingQuestionRequest(harness.recorder) != null)

  controller.abort()
  const decision = await pendingDecision
  assert.equal(decision.behavior, 'deny')
  assert.match(String(decision.message), /dismissed the questions to continue in chat/)
  await harness.finish()
})

test('subagent questions fail closed on the deadline with a resolution row', async () => {
  const harness = await harnessWithTurn({ subagentPermissionTimeoutMs: 50 })
  harness.client.push({
    type: 'system',
    subtype: 'task_started',
    task_id: 'agent-q-1',
    tool_use_id: 'agent-launch-q',
    description: 'survey repo',
    task_type: 'local_agent',
  })
  await waitUntil(() => harness.recorder.events.some((event) => event.kind === 'tool.started'))

  const decision = await harness.canUseTool('AskUserQuestion', questionInput(), {
    toolUseID: 'ask-sub-1',
    agentID: 'agent-q-1',
  })
  assert.equal(decision.behavior, 'deny')
  assert.match(String(decision.message), /did not answer the question in time/)

  const request = pendingQuestionRequest(harness.recorder)
  assert.ok(request?.summary.includes('Background agent'), 'question card carries subagent attribution')
  assert.ok(request?.summary.includes('survey repo'))
  const resolution = harness.recorder.events.find((event) =>
    event.kind === 'tool.completed' && String(event.payload?.label).startsWith('Denied (no answer)'))
  assert.ok(resolution, 'the pending card is closed out explicitly')
  assert.equal(resolution?.payload?.toolId, 'ask-sub-1')
  await harness.finish()
})

test('malformed AskUserQuestion input falls through to the generic permission path', async () => {
  const harness = await harnessWithTurn({ permissionMode: 'auto-approve' })
  // No options on the question: unusable for the card, so the generic
  // path applies — auto-approve allows it with the input unchanged.
  const input = { questions: [{ question: 'Broken?', header: 'Broken' }] }
  const decision = await harness.canUseTool('AskUserQuestion', input, { toolUseID: 'ask-6' })
  assert.equal(decision.behavior, 'allow')
  assert.deepEqual(decision.updatedInput, input)
  assert.equal(pendingQuestionRequest(harness.recorder), null, 'no question card was emitted')
  await harness.finish()
})
