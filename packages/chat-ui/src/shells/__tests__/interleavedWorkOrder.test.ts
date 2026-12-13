import assert from 'node:assert/strict'
import { describe, it } from 'vitest'

import type { InterleavedExploreItem, ToolItem } from '@inspector/chat-core'

import { expandInterleavedWorkInArrivalOrder } from '../interleavedWorkOrder'

function tool(key: string): ToolItem {
  return {
    kind: 'tool',
    key,
    runId: 'run-1',
    callId: `${key}-call`,
    label: `Ran ${key}`,
    status: 'completed',
    toolName: 'Bash',
  }
}

function interleaved(
  items: InterleavedExploreItem['items'],
  isActive: boolean,
): InterleavedExploreItem {
  return {
    kind: 'interleaved-explore',
    key: 'work-1',
    runId: 'run-1',
    items,
    isActive,
    startedAtMs: 1,
    completedAtMs: isActive ? undefined : 2,
  }
}

describe('expandInterleavedWorkInArrivalOrder', () => {
  it('ignores malformed cached children while preserving valid tools and live reasoning', () => {
    const before = tool('before')
    const reasoning = { kind: 'thinking-segment' as const, key: 'active-reasoning', text: 'working' }
    const valid = interleaved([before, reasoning], true)
    const corrupted = interleaved([
      before,
      { kind: '', key: '', status: '' },
      { kind: 'thinking-segment', key: 'missing-text' },
      reasoning,
      { kind: '', key: '' },
    ] as InterleavedExploreItem['items'], true)

    assert.deepEqual(expandInterleavedWorkInArrivalOrder(corrupted), expandInterleavedWorkInArrivalOrder(valid))
  })

  it('keeps tools in one group across completed reasoning that will not render', () => {
    const item = interleaved([
      tool('before'),
      { kind: 'thinking-segment', key: 'hidden-reasoning', text: 'private reasoning' },
      tool('after'),
    ], false)

    assert.deepEqual(expandInterleavedWorkInArrivalOrder(item), [item])
  })

  it('keeps tools in one group when later work makes earlier reasoning non-visible', () => {
    const item = interleaved([
      tool('before'),
      { kind: 'thinking-segment', key: 'hidden-reasoning', text: 'private reasoning' },
      tool('after'),
    ], true)

    assert.deepEqual(expandInterleavedWorkInArrivalOrder(item), [item])
  })

  it('keeps a live tool ahead of an empty thinking signal until the tool settles', () => {
    const active = { ...tool('slow'), status: 'streaming' as const }
    const tail = { kind: 'thinking-segment' as const, key: 'silent', text: '' }
    const item = interleaved([active, tool('fast'), tail], true)
    assert.deepEqual(expandInterleavedWorkInArrivalOrder(item), [item])
    const settled = interleaved([tool('slow'), tool('fast'), tail], true)
    assert.deepEqual(expandInterleavedWorkInArrivalOrder(settled).map(i => i.kind), ['interleaved-explore', 'thinking'])
    const history = interleaved(settled.items, false)
    assert.deepEqual(expandInterleavedWorkInArrivalOrder(history), [history])
  })

  it('preserves a live trailing Thinking row after completed tools', () => {
    const before = tool('before')
    const item = interleaved([
      before,
      { kind: 'thinking-segment', key: 'active-reasoning', text: 'private reasoning' },
    ], true)

    assert.deepEqual(expandInterleavedWorkInArrivalOrder(item), [
      {
        kind: 'interleaved-explore',
        key: item.key,
        runId: 'run-1',
        items: [before],
        isActive: false,
        startedAtMs: 1,
        completedAtMs: undefined,
      },
      {
        kind: 'thinking',
        key: 'work-1-active-reasoning-thinking',
        runId: 'run-1',
        text: 'private reasoning',
        isComplete: false,
        startedAtMs: 1,
        completedAtMs: undefined,
      },
    ])
  })
})
