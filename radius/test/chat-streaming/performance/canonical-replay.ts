import type { CanonicalRadiusAgentEvent, RadiusAgentEventKind } from '@inspector/chat-core'
import { validateChatLoad, type ChatLoad } from './workloads.ts'

// Checked-in synthetic trace shape, not a recording of a user's private session.
// The provider is replaced; consumers receive the production canonical protocol.
export const TRACE_VERSION = 'synthetic-message-and-tool-v2-full-completion'
const EPOCH = 1_800_000_000_000

/** Journal normalization may reorder object keys, but must not lose values. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
}

export function canonicalEvent(turnId: string, conversationId: string, seq: number,
  kind: RadiusAgentEventKind, payload: Record<string, unknown> = {}): CanonicalRadiusAgentEvent {
  return { protocol: 'radius.agent.event', version: 1, eventId: `${turnId}:${seq}`,
    conversationId, turnId, runId: turnId, seq, createdAt: EPOCH + seq,
    source: 'pi', kind, payload }
}

export function historyEvents(index: number, load: ChatLoad): CanonicalRadiusAgentEvent[] {
  const turn = `history-${index}`, conversation = `conversation-${index % load.conversations}`
  const event = (seq: number, kind: RadiusAgentEventKind, payload: Record<string, unknown> = {}) =>
    canonicalEvent(turn, conversation, seq, kind, payload)
  return [event(1, 'turn.started'),
    event(2, 'message.delta', { itemId: 'answer', text: `History ${index}\n` + 'x'.repeat(load.historyTextChars) }),
    event(3, 'tool.started', { toolId: 'tool', toolName: 'Read', args: { path: '/synthetic/fixture.txt' } }),
    event(4, 'tool.output.delta', { toolId: 'tool', text: 'Synthetic tool output\n'.repeat(50) }),
    event(5, 'tool.completed', { toolId: 'tool', toolName: 'Read' }),
    event(6, 'message.completed', { itemId: 'answer', text: `History ${index}\n` + 'x'.repeat(load.historyTextChars) }), event(7, 'turn.completed')]
}

export interface ScheduledBatch { dueMs: number; events: CanonicalRadiusAgentEvent[] }

/** Lazy event generation; retain only the final message text required by the protocol. */
export function* replayBatches(load: ChatLoad): Generator<ScheduledBatch> {
  validateChatLoad(load)
  const ticks = load.durationSeconds * load.updatesPerSecondPerStream
  const answers: string[][] = Array.from({ length: load.concurrentStreams }, () => [])
  for (let tick = 0; tick <= ticks + 1; tick++) {
    const events: CanonicalRadiusAgentEvent[] = []
    for (let stream = 0; stream < load.concurrentStreams; stream++) {
      const event = (seq: number, kind: RadiusAgentEventKind, payload: Record<string, unknown> = {}) =>
        canonicalEvent(`live-${stream}`, `conversation-${stream}`, seq, kind, payload)
      if (tick === 0) events.push(event(1, 'turn.started'), event(2, 'tool.started', { toolId: 'tool', toolName: 'Read' }))
      else if (tick <= ticks) {
        const text = `${stream}:${tick}:` + 'y'.repeat(load.deltaTextChars)
        if (tick % 4 !== 0) answers[stream].push(text)
        events.push(event(tick + 2,
          tick % 4 === 0 ? 'tool.output.delta' : 'message.delta',
          { ...(tick % 4 === 0 ? { toolId: 'tool' } : { itemId: 'answer' }), text }))
      }
      else events.push(event(ticks + 3, 'tool.completed', { toolId: 'tool', toolName: 'Read' }),
        event(ticks + 4, 'message.completed', { itemId: 'answer', text: answers[stream].join('') }), event(ticks + 5, 'turn.completed'))
    }
    yield { dueMs: Math.min(tick, ticks) * 1000 / load.updatesPerSecondPerStream, events }
  }
}

export type ReplayStep = ({ kind: 'stream' } & ScheduledBatch)
  | { kind: 'viewport'; dueMs: number; index: number }

/** Merge independent clocks. Slow streams must not batch or delay viewport work. */
export function* replaySchedule(load: ChatLoad): Generator<ReplayStep> {
  const batches = replayBatches(load)
  let batch = batches.next(), viewportIndex = 0
  while (!batch.done || viewportIndex * 125 < load.durationSeconds * 1000) {
    const streamDue = batch.done ? Infinity : batch.value.dueMs
    const viewportDue = viewportIndex * 125 < load.durationSeconds * 1000 ? viewportIndex * 125 : Infinity
    if (!batch.done && streamDue <= viewportDue) {
      yield { kind: 'stream', ...batch.value }
      batch = batches.next()
    } else {
      yield { kind: 'viewport', dueMs: viewportDue, index: viewportIndex++ }
    }
  }
}
