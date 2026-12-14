// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
vi.mock('@lobehub/icons', () => ({ Claude: () => null }))
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { createCanonicalRadiusAgentEvent, RadiusAgentEventReducer } from '@inspector/chat-core'
import { SharedInterleavedExploreView, SharedStreamingAgentItemRenderer } from '@inspector/chat-ui/agent-items'
import { expandInterleavedWorkInArrivalOrder } from '../../../packages/chat-ui/src/shells/interleavedWorkOrder'
import { ClaudeCodeCanonicalEventNormalizer } from '../../src/main/lib/claude-code/claude-code-canonical-events'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

it.each(['reasoning.completed', 'turn.completed', 'turn.error'] as const)('clears silent thinking at %s before the stream disconnects', async end => {
  const reducer = new RadiusAgentEventReducer()
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    for (const kind of ['reasoning.started', end] as const) {
      const seq = kind === 'reasoning.started' ? 1 : 2
      const state = reducer.apply([createCanonicalRadiusAgentEvent({
        kind, source: 'claude-code', conversationId: 'chat', turnId: 'turn', runId: 'run', seq, createdAt: seq, payload: {},
        ...(kind === 'turn.completed' && { status: 'cancelled' as const }),
      })], { isStreaming: true })
      const item = state.agentRuns[0].items[0]
      await act(async () => root.render(<SharedStreamingAgentItemRenderer item={item} isStreaming renderTool={() => null} />))
      expect(container.textContent).toBe(seq === 1 ? 'Thinking' : '')
    }
  } finally {
    await act(async () => root.unmount())
  }
})

it.each([false, true])('hands a read off to thinking, the preview filename and reply (preceding command: %s)', async precedingCommand => {
  vi.useFakeTimers()
  const adapter = new ClaudeCodeCanonicalEventNormalizer('run', true, '/project')
  const reducer = new RadiusAgentEventReducer()
  const container = document.createElement('div')
  const root = createRoot(container)
  let seq = 0
  const render = async (message: unknown, isStreaming = true) => {
    const events = adapter.normalize(message as SDKMessage)
    const state = reducer.apply(events.map(event => createCanonicalRadiusAgentEvent({
      ...event, conversationId: 'chat', turnId: 'turn', runId: 'run', seq: ++seq, createdAt: seq,
    })), { isStreaming })
    const items = state.agentRuns.flatMap(run => run.items.flatMap(expandInterleavedWorkInArrivalOrder))
    await act(async () => root.render(items.map(item => (
      <SharedStreamingAgentItemRenderer key={item.key} item={item} isStreaming={isStreaming} renderTool={() => null} />
    ))))
  }
  const stream = (event: object) => render({ type: 'stream_event', event })
  const thinking = { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }
  const header = () => container.querySelector('[data-streaming-style-part="interleaved-header"]')
  const shimmers = () => container.querySelectorAll('[data-streaming-style-part="thinking-shimmer"]')
  try {
    await stream(thinking)
    expect(container.textContent).toBe('Thinking')
    // Replay a short command followed by a 35 ms image read in the same group.
    if (precedingCommand) {
      await render({ type: 'assistant', message: { content: [
        { type: 'tool_use', name: 'Bash', id: 'b', input: { command: 'printf hello' } },
      ] } })
      expect(header()?.textContent).toBe('Running printf hello')
      await act(async () => { vi.advanceTimersByTime(57) })
      await render({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', content: 'hello' }] } })
      await act(async () => { vi.advanceTimersByTime(395) })
    }
    await render({ type: 'assistant', message: { content: [
      { type: 'tool_use', name: 'Read', id: 'r', input: { file_path: '/project/photo.png' } },
    ] } })
    expect(header()?.textContent).toBe(precedingCommand ? 'Ran printf hello' : 'Reading photo.png')
    expect(shimmers()).toHaveLength(0)
    await act(async () => { vi.advanceTimersByTime(35) })
    await render({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r', content: 'done' }] } })
    expect(header()?.textContent).toBe(precedingCommand ? 'Ran printf hello' : 'Read photo.png')
    expect(header()?.getAttribute('style')).toBeFalsy()
    await render({ type: 'system', subtype: 'status', status: 'requesting', uuid: 'after-read' })
    expect(shimmers()).toHaveLength(1)
    if (precedingCommand) {
      expect(header()?.textContent).toBe('Explored 1 file, ran 1 command')
      await act(async () => { vi.advanceTimersByTime(1000) })
      expect(header()?.textContent).toBe('Explored 1 file, ran 1 command')
    }
    const pending = shimmers()[0]
    await stream({ type: 'message_start', message: { id: 'next' } })
    await stream(thinking)
    expect(shimmers()[0]).toBe(pending)
    await stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } })
    await stream({ type: 'content_block_stop', index: 0 })
    await stream({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'Write', id: 'w' } })
    const fragment = (partial_json: string) => stream({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json } })
    await fragment('{"file_path":"/project/rep')
    expect(shimmers()).toHaveLength(1)
    expect(header()?.textContent).not.toMatch(/Reading|Preparing/)
    const history = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    await act(async () => history.click())
    expect(history.getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('photo.png')
    if (precedingCommand) expect(container.textContent).toContain('printf hello')
    await fragment('ort.md","content":"')
    expect(container.querySelector('button[aria-expanded]')).toBe(history)
    expect(history.getAttribute('aria-expanded')).toBe('true')
    expect(shimmers()).toHaveLength(0)
    expect(header()?.textContent).toContain('Writing')
    expect(header()?.textContent).toContain('report.md')
    await render({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w', content: 'done' }] } })
    await render({ type: 'system', subtype: 'status', status: 'requesting', uuid: 'after-write' })
    expect(shimmers()).toHaveLength(1)
    await stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Done' } })
    expect(shimmers()).toHaveLength(0)
    await stream(thinking)
    expect(shimmers()).toHaveLength(1)
    await render({ type: 'result' }, false)
    expect(shimmers()).toHaveLength(0)
  } finally {
    await act(async () => root.unmount())
    vi.useRealTimers()
  }
})

it.each(['Write', 'Edit'])('updates a single Claude %s row before the body finishes', async (name) => {
  const adapter = new ClaudeCodeCanonicalEventNormalizer('run', true, '/project')
  const reducer = new RadiusAgentEventReducer()
  const container = document.createElement('div')
  const root = createRoot(container)
  let seq = 0
  const render = async (message: unknown) => {
    const events = adapter.normalize(message as SDKMessage)
    const state = reducer.apply(events.map(event => createCanonicalRadiusAgentEvent({
      ...event, conversationId: 'chat', turnId: 'turn', runId: 'run', seq: ++seq, createdAt: seq,
    })), { isStreaming: true })
    const group = state.agentRuns[0]?.items[0]
    if (!group && seq === 0) return events
    if (group?.kind !== 'interleaved-explore') throw new Error('Expected a live tool group')
    expect(group.items).toHaveLength(1)
    await act(async () => root.render(<SharedInterleavedExploreView item={group} isStreaming />))
    return events
  }
  const stream = (type: string, fields = {}) => render({ type: 'stream_event', event: { type, index: 0, ...fields } })
  const fragment = (partial_json: string) => stream('content_block_delta', { delta: { type: 'input_json_delta', partial_json } })
  const tool = { type: 'tool_use', name, id: 'write-1' }
  const field = name === 'Write' ? 'content' : 'new_string'
  const input = { file_path: '/project/new file.ts', [field]: 'new text', ...(name === 'Edit' ? { old_string: 'before' } : {}) }
  try {
    expect(await stream('content_block_start', { content_block: { ...tool, input: {} } })).toEqual([])
    expect(await fragment('{"file_path":"/project/new fi')).toEqual([])
    expect(container.childNodes).toHaveLength(0)
    const preview = await fragment('le.ts","' + field + '":"new ')
    expect(preview).toHaveLength(1)
    expect(preview[0]?.payload?.args).toEqual({ file_path: input.file_path })
    expect(preview[0]?.raw).toBeUndefined()
    expect(container.textContent).toContain(name === 'Write' ? 'Writing' : 'Editing')
    expect(container.textContent).toContain('new file.ts')
    expect(container.textContent).not.toContain('Created')
    expect(await fragment(name === 'Write' ? 'text"}' : 'text","old_string":"before"}')).toEqual([])
    const started = await stream('content_block_stop')
    expect(started[0]?.payload?.args).toEqual(input)
    expect(await render({ type: 'assistant', message: { id: 'message', content: [{ ...tool, input }] } })).toEqual([])
    const completed = await render({ type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: tool.id, content: 'done' },
    ] } })
    expect(completed.filter(e => e.kind === 'file.patch.updated')).toHaveLength(1)
    expect(container.textContent).toContain(name === 'Write' ? 'Created' : 'Edited')
    expect(container.textContent).toContain('new file.ts')
  } finally {
    await act(async () => root.unmount())
  }
})
