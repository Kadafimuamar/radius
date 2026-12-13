import type {
  AgentEventItem,
  InterleavedExploreItem,
  ToolItem,
} from '@inspector/chat-core'

function isValidInterleavedChild(child: InterleavedExploreItem['items'][number]): boolean {
  return Boolean(child && (
    child.kind === 'tool'
    || (child.kind === 'thinking-segment' && typeof child.text === 'string')
  ))
}

/**
 * Preserve arrival order for visible work without letting completed reasoning,
 * whose text is intentionally hidden by the UI, create empty layout boundaries
 * between otherwise adjacent tool rows.
 */
export function expandInterleavedWorkInArrivalOrder(item: AgentEventItem): AgentEventItem[] {
  if (item.kind !== 'interleaved-explore') return [item]

  // Older capped projections could contain empty kinds or missing text. Do not
  // let one malformed cached child take down the entire transcript.
  if (!item.items.every(isValidInterleavedChild)) {
    item = { ...item, items: item.items.filter(isValidInterleavedChild) }
  }

  // A live start is enough. Providers can omit reasoning text entirely.
  // Once a tool or assistant reply follows, keep the original group intact.
  const tail = item.items.at(-1)
  if (!item.isActive || tail?.kind !== 'thinking-segment' || tail.isComplete) return [item]

  const tools = item.items.filter((child): child is ToolItem => child.kind === 'tool')
  if (!tools.length) return [item]
  // A status-only marker yields to a live tool. An actual text segment
  // still owns its position when a background call outlives it.
  const text = tail.text.trim()
  if (!text && tools.some(tool => tool.status === 'started' || tool.status === 'streaming')) return [item]

  return [
    {
      // Preserve the disclosure (including its open state) across handoffs.
      ...item,
      items: tools,
      isActive: false,
    },
    {
      kind: 'thinking',
      key: `${item.key}-${tail.key}-thinking`,
      runId: item.runId,
      text,
      isComplete: false,
      startedAtMs: item.startedAtMs,
      completedAtMs: undefined,
    },
  ]
}
