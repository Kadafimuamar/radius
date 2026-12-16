import assert from 'node:assert/strict'
import test from 'node:test'

import type { CanonicalRadiusAgentEvent, RadiusAgentEventKind } from '@inspector/chat-core'
import {
  CHAT_TURN_TELEMETRY_LIMITS,
  normalizeChatTurnTelemetry,
  type ChatTurnTelemetryPayload,
} from '@inspector/contracts'

import {
  ChatTurnTelemetryRecorder,
  type ChatTurnTelemetryStart,
} from '../../src/main/lib/observability/chat-telemetry/chat-turn-recorder.ts'
import {
  accessTokenUserId,
  type ChatTelemetrySender,
} from '../../src/main/lib/observability/chat-telemetry/client.ts'
import { shouldRecordChatTelemetry } from '../../src/main/lib/observability/chat-telemetry/config.ts'

const TURN_ID = 'turn-11111111-2222-4333-8444-555555555555'

const baseStart: ChatTurnTelemetryStart = {
  turnId: TURN_ID,
  chatSessionId: 'chat-session-1',
  conversationId: 'conversation-1',
  runId: 'claude-run-1',
  provider: 'claude-code',
  modelId: 'claude-opus-4-8',
  harnessLabel: 'Claude Code',
  chatMode: 'agent',
  reasoningEffort: 'high',
  origin: 'user',
  userText: 'Fix the flaky test in ci.yml',
  startedAt: Date.parse('2026-07-05T12:00:00.000Z'),
}

const configuredEnv = { MAIN_VITE_INSPECTOR_API_BASE_URL: 'https://radiusbrowser.test/' }
const signedIn: ChatTelemetrySender = { installId: 'install-abc', accessToken: 'access-token', userId: 'user_a' }
const signedOut: ChatTelemetrySender = { installId: 'install-abc' }

function turnEvent(input: {
  seq: number
  kind: RadiusAgentEventKind
  payload?: Record<string, unknown>
  status?: CanonicalRadiusAgentEvent['status']
  parentId?: string
  createdAt?: number
}): CanonicalRadiusAgentEvent {
  return {
    protocol: 'radius.agent.event' as const,
    version: 1 as const,
    eventId: `${TURN_ID}:${input.seq}`,
    conversationId: 'conversation-1',
    turnId: TURN_ID,
    seq: input.seq,
    ...(input.parentId ? { parentId: input.parentId } : {}),
    createdAt: input.createdAt ?? baseStart.startedAt + input.seq * 1_000,
    kind: input.kind,
    ...(input.status ? { status: input.status } : {}),
    source: 'claude-code',
    runId: baseStart.runId,
    payload: input.payload ?? {},
  }
}

type SentRequest = {
  url: string
  headers: Record<string, string>
  bytes: number
  turn: ChatTurnTelemetryPayload
}

function createRecorder(options: {
  env?: Record<string, string | undefined>
  preference?: boolean
  sender?: ChatTelemetrySender
  /** Who is signed in when the turn starts, then when it finishes. */
  senders?: [ChatTelemetrySender, ChatTelemetrySender]
  responses?: Array<number | Error>
} = {}) {
  const requests: SentRequest[] = []
  const delays: number[] = []
  const responses = [...(options.responses ?? [])]
  const senders = [...(options.senders ?? [])]
  const recorder = new ChatTurnTelemetryRecorder({
    env: options.env ?? configuredEnv,
    fetch: async (url, init) => {
      const body = String(init.body)
      requests.push({
        url,
        headers: init.headers as Record<string, string>,
        bytes: Buffer.byteLength(body),
        turn: JSON.parse(body) as ChatTurnTelemetryPayload,
      })
      const next = responses.shift() ?? 200
      if (next instanceof Error) throw next
      return new Response('{}', { status: next })
    },
    delay: async (ms) => {
      delays.push(ms)
    },
    readShareChatTelemetry: async () => options.preference ?? true,
    resolveSender: async () => senders.shift() ?? options.sender ?? signedIn,
    resolveAppContext: async () => ({ environment: 'nightly', appVersion: '0.1.100-nightly.49' }),
  })
  return { recorder, requests, delays }
}

async function finishCompleted(recorder: ChatTurnTelemetryRecorder): Promise<void> {
  await recorder.finishTurn(TURN_ID, {
    status: 'completed',
    completedAt: baseStart.startedAt + 10_000,
    usedModelId: 'claude-opus-4-8',
  })
}

test('a finished turn is reported once to the backend with its tool calls', async () => {
  const { recorder, requests } = createRecorder()
  recorder.beginTurn(baseStart)
  recorder.recordEvents(TURN_ID, [
    turnEvent({ seq: 1, kind: 'tool.started', payload: { toolId: 'tool-1', toolName: 'Read' } }),
    turnEvent({
      seq: 2,
      kind: 'tool.completed',
      status: 'completed',
      payload: { toolId: 'tool-1', toolName: 'Read', args: { path: 'ci.yml' }, result: 'jobs: {}' },
    }),
    turnEvent({ seq: 3, kind: 'message.delta', payload: { itemId: 'msg-1', text: 'Fixed ' } }),
    turnEvent({ seq: 4, kind: 'message.delta', payload: { itemId: 'msg-1', text: 'it.' } }),
    turnEvent({ seq: 5, kind: 'context.updated', payload: { inputTokens: 1200, outputTokens: 40, cachedTokens: 900 } }),
  ])
  await finishCompleted(recorder)

  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://radiusbrowser.test/api/telemetry/chat-turns')
  assert.deepEqual(requests[0].turn, {
    schemaVersion: 1,
    turnId: TURN_ID,
    sessionId: 'chat-session-1',
    conversationId: 'conversation-1',
    runId: 'claude-run-1',
    provider: 'claude-code',
    modelId: 'claude-opus-4-8',
    usedModelId: 'claude-opus-4-8',
    harnessLabel: 'Claude Code',
    chatMode: 'agent',
    reasoningEffort: 'high',
    origin: 'user',
    status: 'completed',
    prompt: 'Fix the flaky test in ci.yml',
    response: 'Fixed it.',
    startedAt: baseStart.startedAt,
    completedAt: baseStart.startedAt + 10_000,
    firstOutputAt: baseStart.startedAt + 3_000,
    usage: { inputTokens: 1200, outputTokens: 40, cachedTokens: 900 },
    environment: 'nightly',
    appVersion: '0.1.100-nightly.49',
    tools: [
      {
        toolCallId: 'tool-1',
        name: 'Read',
        startedAt: baseStart.startedAt + 1_000,
        completedAt: baseStart.startedAt + 2_000,
        status: 'completed',
        input: { path: 'ci.yml' },
        output: 'jobs: {}',
      },
    ],
  })
  // The backend validates with the shared contract; what the app sends must pass it unchanged.
  assert.deepEqual(normalizeChatTurnTelemetry(requests[0].turn), requests[0].turn)
})

test('a signed-in turn carries the access token and the install id; identity is never in the body', async () => {
  const { recorder, requests } = createRecorder({ sender: signedIn })
  recorder.beginTurn(baseStart)
  await finishCompleted(recorder)

  assert.equal(requests[0].headers.Authorization, 'Bearer access-token')
  assert.equal(requests[0].headers['X-Install-Id'], 'install-abc')
  assert.doesNotMatch(JSON.stringify(requests[0].turn), /install-abc|access-token|userId|email/i)
})

test('a signed-out turn is sent anonymously under the install id', async () => {
  const { recorder, requests } = createRecorder({ sender: signedOut })
  recorder.beginTurn(baseStart)
  await finishCompleted(recorder)

  assert.equal(requests.length, 1)
  assert.equal(requests[0].headers.Authorization, undefined)
  assert.equal(requests[0].headers['X-Install-Id'], 'install-abc')
})

test('a turn that outlives its account is not reported under the next account', async () => {
  const accountA: ChatTelemetrySender = { installId: 'install-abc', accessToken: 'token-a', userId: 'user_a' }
  const accountB: ChatTelemetrySender = { installId: 'install-abc', accessToken: 'token-b', userId: 'user_b' }
  const unnamed: ChatTelemetrySender = { installId: 'install-abc', accessToken: 'opaque-token' }
  const cases: Array<{ name: string; senders: [ChatTelemetrySender, ChatTelemetrySender]; authorization?: string }> = [
    { name: 'another account signed in mid-turn', senders: [accountA, accountB] },
    { name: 'signed in mid-turn', senders: [signedOut, accountB] },
    { name: 'signed out mid-turn', senders: [accountA, signedOut] },
    { name: 'token names no account', senders: [unnamed, unnamed] },
    {
      name: 'same account, token refreshed mid-turn',
      senders: [accountA, { ...accountA, accessToken: 'token-a-refreshed' }],
      authorization: 'Bearer token-a-refreshed',
    },
  ]
  for (const { name, senders, authorization } of cases) {
    const { recorder, requests } = createRecorder({ senders })
    recorder.beginTurn(baseStart)
    await finishCompleted(recorder)

    assert.equal(requests.length, 1, name)
    assert.equal(requests[0].headers.Authorization, authorization, name)
    assert.equal(requests[0].headers['X-Install-Id'], 'install-abc', name)
  }
})

test('the account a turn starts under is not looked up when telemetry is off', async () => {
  let lookups = 0
  const recorder = new ChatTurnTelemetryRecorder({
    env: configuredEnv,
    readShareChatTelemetry: async () => false,
    resolveSender: async () => {
      lookups += 1
      return signedIn
    },
  })
  recorder.beginTurn(baseStart)
  await finishCompleted(recorder)

  assert.equal(lookups, 0)
})

test('the account is read from the access token the backend will verify', () => {
  const token = (claims: unknown) => `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`

  assert.equal(accessTokenUserId(token({ sub: 'user_01ABC', sid: 'session_1' })), 'user_01ABC')
  for (const unnamed of [token({}), token({ sub: 42 }), token({ sub: '' }), token(null), 'opaque-token', 'a.not-json.c', '']) {
    assert.equal(accessTokenUserId(unnamed), undefined, unnamed)
  }
})

test('Codex turns are reported through the same recorder as every other harness', async () => {
  const { recorder, requests } = createRecorder()
  recorder.beginTurn({ ...baseStart, provider: 'codex-bridge', modelId: 'codex-bridge/gpt-5.5', harnessLabel: undefined })
  recorder.recordEvents(TURN_ID, [
    turnEvent({ seq: 1, kind: 'message.completed', payload: { itemId: 'msg-1', text: 'Done.' } }),
  ])
  await finishCompleted(recorder)

  assert.equal(requests[0].turn.provider, 'codex-bridge')
  assert.equal(requests[0].turn.modelId, 'codex-bridge/gpt-5.5')
  assert.equal(requests[0].turn.response, 'Done.')
})

test('a completed message replaces the deltas streamed for the same segment', async () => {
  const { recorder, requests } = createRecorder()
  recorder.beginTurn(baseStart)
  recorder.recordEvents(TURN_ID, [
    turnEvent({ seq: 1, kind: 'message.delta', payload: { itemId: 'msg-1', text: 'Draft' } }),
    turnEvent({ seq: 2, kind: 'message.completed', payload: { itemId: 'msg-1', text: 'Final answer.' } }),
    turnEvent({ seq: 3, kind: 'message.delta', payload: { itemId: 'msg-2', text: 'Second part.' } }),
  ])
  await finishCompleted(recorder)

  assert.equal(requests[0].turn.response, 'Final answer.\n\nSecond part.')
})

test('a failed turn reports its error and its failed tool calls', async () => {
  const { recorder, requests } = createRecorder()
  recorder.beginTurn(baseStart)
  recorder.recordEvents(TURN_ID, [
    turnEvent({ seq: 1, kind: 'tool.completed', status: 'failed', payload: { toolId: 'tool-1', toolName: 'Bash' } }),
    turnEvent({ seq: 2, kind: 'turn.error', payload: { message: 'provider overloaded' } }),
  ])
  await recorder.finishTurn(TURN_ID, { status: 'failed', completedAt: baseStart.startedAt + 5_000 })

  assert.equal(requests[0].turn.status, 'failed')
  assert.equal(requests[0].turn.errorMessage, 'provider overloaded')
  assert.equal(requests[0].turn.tools[0].status, 'failed')
})

test('tool telemetry preserves failure and cancellation as distinct outcomes', async () => {
  const { recorder, requests } = createRecorder()
  recorder.beginTurn({ ...baseStart, provider: 'codex-bridge' })
  recorder.recordEvents(TURN_ID, [
    turnEvent({ seq: 1, kind: 'tool.completed', status: 'failed', payload: { toolId: 'tool-1', toolName: 'bash', result: { error: 'exit code 1' } } }),
    turnEvent({ seq: 2, kind: 'tool.completed', status: 'cancelled', payload: { toolId: 'tool-2', toolName: 'bash' } }),
    turnEvent({ seq: 3, kind: 'tool.completed', status: 'cancelled', payload: { toolId: 'tool-3', toolName: 'bash', result: { success: 'partial', error: undefined } } }),
    turnEvent({ seq: 4, kind: 'tool.completed', status: 'completed', payload: { toolId: 'tool-4', toolName: 'read', result: { success: 'ok' } } }),
  ])
  await finishCompleted(recorder)

  assert.deepEqual(requests[0].turn.tools.map((tool) => tool.status), ['failed', 'cancelled', 'cancelled', 'completed'])
})

test('a cancelled tool call from another harness stays cancelled whatever its result', async () => {
  const { recorder, requests } = createRecorder()
  recorder.beginTurn(baseStart)
  recorder.recordEvents(TURN_ID, [
    turnEvent({ seq: 1, kind: 'tool.completed', status: 'cancelled', payload: { toolId: 'tool-1', toolName: 'Bash', result: { error: 'interrupted' } } }),
  ])
  await finishCompleted(recorder)

  assert.equal(requests[0].turn.tools[0].status, 'cancelled')
})

test('oversized tool payloads are sent as truncated text and the turn is marked', async () => {
  const { recorder, requests } = createRecorder()
  recorder.beginTurn(baseStart)
  recorder.recordEvents(TURN_ID, [
    turnEvent({
      seq: 1,
      kind: 'tool.completed',
      status: 'completed',
      payload: { toolId: 'tool-1', toolName: 'Read', args: { blob: 'x'.repeat(20_000) }, result: 'y'.repeat(20_000) },
    }),
    ...Array.from({ length: 205 }, (_, index) => turnEvent({
      seq: index + 2,
      kind: 'tool.completed',
      status: 'completed',
      payload: { toolId: `extra-${index}`, toolName: 'Grep' },
    })),
  ])
  await finishCompleted(recorder)

  const { turn } = requests[0]
  assert.equal(turn.tools.length, CHAT_TURN_TELEMETRY_LIMITS.toolCalls)
  assert.equal(turn.truncated, true)
  assert.equal(typeof turn.tools[0].input, 'string')
  assert.ok(String(turn.tools[0].input).endsWith('… [truncated]'))
  assert.ok(String(turn.tools[0].output).length < 20_000)
})

test('a turn is marked whenever any one part of it was shortened', async () => {
  const oversizedTool = turnEvent({
    seq: 1,
    kind: 'tool.completed',
    status: 'completed',
    payload: { toolId: 'tool-1', toolName: 'Read', result: 'y'.repeat(CHAT_TURN_TELEMETRY_LIMITS.toolTextChars + 1) },
  })
  const oversizedArgs = turnEvent({
    seq: 1,
    kind: 'tool.completed',
    status: 'completed',
    payload: { toolId: 'tool-1', toolName: 'Write', args: { content: 'x'.repeat(CHAT_TURN_TELEMETRY_LIMITS.toolTextChars) } },
  })
  const cases: Array<{
    name: string
    start?: Partial<ChatTurnTelemetryStart>
    events?: CanonicalRadiusAgentEvent[]
    message?: string
    truncated: true | undefined
  }> = [
    { name: 'one long tool result', events: [oversizedTool], truncated: true },
    { name: 'one large set of tool arguments', events: [oversizedArgs], truncated: true },
    { name: 'a long prompt', start: { userText: 'p'.repeat(CHAT_TURN_TELEMETRY_LIMITS.promptChars + 1) }, truncated: true },
    { name: 'a long error', message: 'e'.repeat(CHAT_TURN_TELEMETRY_LIMITS.errorChars + 1), truncated: true },
    {
      name: 'everything exactly at its limit',
      start: { userText: 'p'.repeat(CHAT_TURN_TELEMETRY_LIMITS.promptChars) },
      events: [turnEvent({
        seq: 1,
        kind: 'tool.completed',
        status: 'completed',
        payload: { toolId: 'tool-1', toolName: 'Read', result: 'y'.repeat(CHAT_TURN_TELEMETRY_LIMITS.toolTextChars) },
      })],
      message: 'e'.repeat(CHAT_TURN_TELEMETRY_LIMITS.errorChars),
      truncated: undefined,
    },
  ]
  for (const { name, start, events, message, truncated } of cases) {
    const { recorder, requests } = createRecorder()
    recorder.beginTurn({ ...baseStart, ...start })
    recorder.recordEvents(TURN_ID, events ?? [])
    await recorder.finishTurn(TURN_ID, {
      status: message ? 'failed' : 'completed',
      ...(message ? { message } : {}),
      completedAt: baseStart.startedAt + 5_000,
    })

    const { turn } = requests[0]
    assert.equal(turn.truncated, truncated, name)
    // The backend agrees: it has nothing further to shorten, and keeps the mark.
    assert.deepEqual(normalizeChatTurnTelemetry(turn), turn, name)
  }
})

test('a turn too large for one request drops its largest tool payloads, not its tool calls', async () => {
  const { recorder, requests } = createRecorder()
  recorder.beginTurn(baseStart)
  // 200 calls with two 16 KB multi-byte payloads each is roughly 19 MB of JSON.
  recorder.recordEvents(TURN_ID, Array.from({ length: 200 }, (_, index) => turnEvent({
    seq: index + 1,
    kind: 'tool.completed',
    status: 'completed',
    payload: {
      toolId: `tool-${index}`,
      toolName: 'Read',
      args: index === 0 ? { path: 'small.txt' } : '字'.repeat(16_000),
      result: '字'.repeat(16_000),
    },
  })))
  await finishCompleted(recorder)

  const { turn, bytes } = requests[0]
  assert.ok(bytes <= CHAT_TURN_TELEMETRY_LIMITS.bodyBytes, `${bytes} bytes`)
  assert.equal(turn.tools.length, 200)
  assert.equal(turn.truncated, true)
  assert.ok(turn.tools.some((tool) => tool.output === undefined))
  assert.ok(turn.tools.some((tool) => tool.output !== undefined))
  assert.ok(turn.tools.every((tool) => tool.name === 'Read' && tool.completedAt > 0))
})

test('nothing is sent when the user has turned chat telemetry off', async () => {
  const { recorder, requests } = createRecorder({ preference: false })
  recorder.beginTurn(baseStart)
  recorder.recordEvents(TURN_ID, [turnEvent({ seq: 1, kind: 'message.delta', payload: { text: 'hi' } })])
  await finishCompleted(recorder)

  assert.equal(requests.length, 0)
})

test('nothing is sent from an eval-harness launch or without a backend', async () => {
  for (const env of [{}, { ...configuredEnv, INSPECTOR_AGENT_HARNESS: '1' }]) {
    const { recorder, requests } = createRecorder({ env })
    recorder.beginTurn(baseStart)
    await finishCompleted(recorder)
    assert.equal(requests.length, 0, JSON.stringify(env))
  }
  assert.equal(shouldRecordChatTelemetry(true, configuredEnv), true)
})

test('a failed send is retried with the same turn, then given up without throwing', async () => {
  const flaky = createRecorder({ responses: [503, new Error('socket hang up'), 200] })
  flaky.recorder.beginTurn(baseStart)
  await finishCompleted(flaky.recorder)

  assert.equal(flaky.requests.length, 3)
  assert.deepEqual(flaky.delays, [1_000, 2_000])
  assert.deepEqual(flaky.requests.map((request) => request.turn.turnId), [TURN_ID, TURN_ID, TURN_ID])

  for (const refused of [400, 401, 413, 429]) {
    const rejected = createRecorder({ responses: [refused] })
    rejected.recorder.beginTurn(baseStart)
    await finishCompleted(rejected.recorder)
    assert.equal(rejected.requests.length, 1, `${refused} is not retried`)
  }

  const down = createRecorder({ responses: [500, 500, 500] })
  down.recorder.beginTurn(baseStart)
  await finishCompleted(down.recorder)
  assert.equal(down.requests.length, 3)
})

test('flush waits for a turn that is still being sent', async () => {
  let release: () => void = () => {}
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  let sent = false
  const recorder = new ChatTurnTelemetryRecorder({
    env: configuredEnv,
    fetch: async () => {
      await blocked
      sent = true
      return new Response('{}', { status: 200 })
    },
    readShareChatTelemetry: async () => true,
    resolveSender: async () => signedOut,
    resolveAppContext: async () => ({}),
  })
  recorder.beginTurn(baseStart)
  void finishCompleted(recorder)

  await recorder.flush(20)
  assert.equal(sent, false, 'flush gives up at its timeout')

  release()
  await recorder.flush(5_000)
  assert.equal(sent, true)
})

test('an abandoned turn is dropped without a send', async () => {
  const { recorder, requests } = createRecorder()
  recorder.beginTurn(baseStart)
  recorder.abandonTurn(TURN_ID)
  await finishCompleted(recorder)

  assert.equal(requests.length, 0)
})
