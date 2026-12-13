import test from 'node:test'
import assert from 'node:assert/strict'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { ClaudeCodeCanonicalEventNormalizer } from '../../src/main/lib/claude-code/claude-code-canonical-events.ts'
import * as reducerModule from '../../../packages/chat-core/src/agent/radius-event-reducer.ts'
import * as canonicalModule from '../../../packages/chat-core/src/agent/canonical-radius-events.ts'
const { RadiusAgentEventReducer } = (Reflect.get(reducerModule, 'default') ?? reducerModule) as typeof reducerModule
const { createCanonicalRadiusAgentEvent } = (Reflect.get(canonicalModule, 'default') ?? canonicalModule) as typeof canonicalModule

test('retraction evicts exact streamed blocks and tool rows, survives replay, and preserves unrelated work', () => {
  const normalizer = new ClaudeCodeCanonicalEventNormalizer('run', true)
  const reducer = new RadiusAgentEventReducer()
  const journal: canonicalModule.CanonicalRadiusAgentEvent[] = []
  const send = (message: Record<string, unknown>) => {
    const inputs = normalizer.normalize(message as unknown as SDKMessage)
    const events = inputs.map((input) => createCanonicalRadiusAgentEvent({
      ...input, conversationId: 'c', turnId: 't', runId: 'run', seq: journal.length + 1 + inputs.indexOf(input),
    }))
    journal.push(...events)
    return reducer.apply(events, { isStreaming: true })
  }
  const stream = (event: Record<string, unknown>) => send({ type: 'stream_event', event })
  stream({ type: 'message_start', message: { id: 'api-message' } })
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'text' } })
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Keep this.' } })
  send({ type: 'assistant', uuid: 'keep-uuid', message: { id: 'api-message', content: [{ type: 'text', text: 'Keep this.' }] } })
  stream({ type: 'content_block_start', index: 1, content_block: { type: 'text' } })
  stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Withdraw this.' } })
  send({ type: 'assistant', uuid: 'withdraw-uuid', message: { id: 'api-message', content: [{ type: 'text', text: 'Withdraw this.' }] } })
  for (const id of ['tool-keep', 'tool-withdraw']) {
    send({ type: 'assistant', uuid: `call-${id}`, message: { id: `message-${id}`, content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: '/tmp/test' } }] } })
    send({ type: 'user', uuid: `result-${id}`, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'contents' }] } })
  }
  const fallback = { type: 'system', subtype: 'model_refusal_fallback', content: 'Retrying with fallback.', retracted_message_uuids: ['withdraw-uuid', 'result-tool-withdraw', 'unknown'] }
  let state = send(fallback)
  assert.equal(state.assistantText, 'Keep this.')
  assert.deepEqual(state.tools.map((tool) => tool.toolId), ['tool-keep'])
  state = send(fallback)
  assert.equal(state.assistantText, 'Keep this.')
  state = send({ type: 'assistant', uuid: 'fallback-answer', message: { id: 'fallback-api-message', content: [{ type: 'text', text: 'Replacement.' }] } })
  assert.ok(state.assistantText.includes('Replacement.'))
  assert.ok(!JSON.stringify(state.agentItems).includes('Withdraw this.'))
  const replay = new RadiusAgentEventReducer().apply(JSON.parse(JSON.stringify(journal)))
  assert.deepEqual(replay.agentItems, reducer.getState().agentItems)
  const outOfOrder = new RadiusAgentEventReducer()
  outOfOrder.apply(journal.slice(-3))
  assert.deepEqual(outOfOrder.apply(journal.slice(0, -3)).agentItems, replay.agentItems)
})

test('a local subagent refusal does not retract its parent agent or unrelated top-level text', () => {
  const normalizer = new ClaudeCodeCanonicalEventNormalizer('run', true)
  normalizer.normalize({ type: 'assistant', parent_tool_use_id: 'parent', uuid: 'subagent', message: { id: 'sub', content: [{ type: 'text', text: 'subagent partial' }] } } as unknown as SDKMessage)
  const events = normalizer.normalize({ type: 'system', subtype: 'model_refusal_fallback', scope: 'local', content: 'Local fallback', retracted_message_uuids: ['subagent'] } as unknown as SDKMessage)
  assert.equal(events.some((event) => event.kind === 'transcript.retracted'), false)
})

test('thinking-only partials retain their wire UUID association even when aggregates emit no text', () => {
  const normalizer = new ClaudeCodeCanonicalEventNormalizer('run', true)
  const send = (message: Record<string, unknown>) => normalizer.normalize(message as unknown as SDKMessage)
  send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'thinking-message' } } })
  send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } })
  send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Synthetic test reasoning' } } })
  send({ type: 'assistant', uuid: 'thinking-uuid', message: { id: 'thinking-message', content: [{ type: 'thinking', thinking: 'Synthetic test reasoning' }] } })
  const events = send({ type: 'system', subtype: 'model_refusal_fallback', content: 'Fallback', retracted_message_uuids: ['thinking-uuid'] })
  assert.deepEqual(events[0].payload?.targets, [{ kind: 'reasoning', id: 'thinking-message' }])
})

test('a request before message_start owns one retractable marker independent of the previous message', () => {
  const normalizer = new ClaudeCodeCanonicalEventNormalizer('run', true)
  const send = (message: Record<string, unknown>) => normalizer.normalize(message as unknown as SDKMessage)
  const request = { type: 'system', subtype: 'status', status: 'requesting', uuid: 'request' }
  send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'prior' } } })
  assert.deepEqual(send({ ...request, parent_tool_use_id: 'nested' }), [])
  const events = send(request)
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'reasoning.started')
  assert.equal(events[0].raw, undefined)
  const id = events[0].payload?.itemId
  assert.ok(id && id !== 'prior')
  assert.deepEqual(send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'new' } } }), [])
  assert.deepEqual(send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } }), [])
  assert.deepEqual(send({ type: 'system', subtype: 'thinking_tokens', estimated_tokens_delta: 4 }), [])
  send({ type: 'assistant', uuid: 'partial', message: { id: 'new', content: [{ type: 'thinking' }] } })
  const fallback = send({ type: 'system', subtype: 'model_refusal_fallback', content: 'Retrying', retracted_message_uuids: ['partial'] })
  assert.deepEqual(fallback[0].payload?.targets, [{ kind: 'reasoning', id }])
  const retry = send({ ...request, uuid: 'retry' })
  assert.equal(retry[0].kind, 'reasoning.started')
  assert.notEqual(retry[0].payload?.itemId, id)
})

test('replacement frames retract superseded messages immediately and the final audit is idempotent', () => {
  const normalizer = new ClaudeCodeCanonicalEventNormalizer('run', false)
  const send = (message: Record<string, unknown>) => normalizer.normalize(message as unknown as SDKMessage)
  send({ type: 'assistant', uuid: 'partial', message: { id: 'partial-api', content: [{ type: 'text', text: 'Partial answer' }] } })
  const replacement = send({ type: 'assistant', uuid: 'replacement', supersedes: ['partial'], message: { id: 'replacement-api', content: [{ type: 'text', text: 'Final answer' }] } })
  assert.equal(replacement[0].kind, 'transcript.retracted')
  assert.deepEqual(replacement[0].payload?.targets, [{ kind: 'message', id: 'partial-api' }])
  assert.ok(replacement.some((event) => event.kind === 'message.completed' && event.payload?.text === 'Final answer'))
  const audit = send({ type: 'system', subtype: 'model_refusal_fallback', retracted_message_uuids: ['partial'], content: 'Fallback' })
  assert.equal(audit.some((event) => event.kind === 'transcript.retracted'), false)
  assert.deepEqual(send({ type: 'assistant', uuid: 'partial', message: { id: 'partial-api', content: [{ type: 'text', text: 'Partial answer' }] } }), [])
})

test('tombstoned background launch results still identify their deferred tool row', () => {
  const normalizer = new ClaudeCodeCanonicalEventNormalizer('run', false)
  const send = (message: Record<string, unknown>) => normalizer.normalize(message as unknown as SDKMessage)
  send({ type: 'assistant', uuid: 'call', message: { id: 'call-api', content: [{ type: 'tool_use', id: 'bash-id', name: 'Bash', input: { command: 'sleep 1' } }] } })
  send({ type: 'system', subtype: 'task_started', task_id: 'task', tool_use_id: 'bash-id', task_type: 'local_bash', description: 'Wait' })
  const launch = send({ type: 'user', uuid: 'launch-result', message: { content: [{ type: 'tool_result', tool_use_id: 'bash-id', content: 'Running in background' }] } })
  assert.equal(launch.some((event) => event.kind === 'tool.completed'), false)
  const retraction = send({ type: 'system', subtype: 'model_refusal_fallback', retracted_message_uuids: ['launch-result'], content: 'Fallback' })
  assert.ok((retraction[0].payload?.targets as Array<{ id: string }>).some((target) => target.id === 'bash-id'))
})
