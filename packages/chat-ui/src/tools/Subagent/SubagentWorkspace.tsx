import * as React from 'react'
import { ArrowLeft, X } from 'lucide-react'
import { collectSubagents, type AgentRunEntry, type SubagentDetail, type SubagentSummary, type ReadSubagents } from '@inspector/chat-core'
import { ChatScrollableTranscript } from '../../shells/ChatScrollableTranscript'
import { SharedStreamingAgentItemRenderer } from '../../agent-items/SharedStreamingAgentItemRenderer'
import { SharedAgentItemRenderer } from '../../agent-items/SharedAgentItemRenderer'
import { ToolEventRenderer } from '../ToolEventRenderer'
import { ToolHostProvider, useToolHostContext } from '../ToolHostContext'
import { SubagentAvatar, SubagentContext } from './SubagentContext'
import './codex-subagents.css'

export interface SubagentWorkspaceProps {
  /** Null while a new parent surface is waiting for its first receipt. */
  conversationId: string | null
  runs: readonly AgentRunEntry[]
  isStreaming: boolean
  read: ReadSubagents
  children?: React.ReactNode
  /** Native split pages own their route; parent surfaces only request an open. */
  page?: { threadId: string | null }
  onOpen?: (threadId: string | null, name?: string) => void | Promise<unknown>
  onBack?: () => void
  renderSummary?: (agents: SubagentSummary[], open: (threadId: string) => void) => React.ReactNode
  /** Hosts reuse their ordinary chat surface for a native child conversation. */
  renderDetail?: (detail: SubagentDetail) => React.ReactNode
}

export function formatSubagentModel(model?: string, effort?: string): string {
  const name = model?.replace(/^gpt-/i, 'GPT-').replace(/-(astra|sol|terra|luna)$/i, (_, family: string) => ` ${family[0].toUpperCase()}${family.slice(1)}`)
    .replace(/^claude-(\w+)-(\d+)(?:-(\d+))?.*$/i, (_, family: string, major: string, minor?: string) => `Claude ${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ''}`)
  const label = effort ? ({ minimal: 'Minimal', low: 'Light', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' } as Record<string, string>)[effort] ?? effort : undefined
  return [name, label].filter(Boolean).join(' · ')
}

const renderNothing = () => null
function ChildTranscript({ detail }: { detail: SubagentDetail }) {
  const host = useToolHostContext()
  const running = detail.status === 'running'
  const users = React.useMemo(() => detail.runs.map(run => ({ key: `child-${run.key}`, turnIndex: run.turnIndex, messageIndex: run.turnIndex, text: '' })), [detail.runs])
  const value = React.useMemo(() => ({ ...host, isGlobalStreaming: running,
    // A read-only child pane must not answer a parent permission or plan.
    onPermissionReply: undefined, onPlanReply: undefined,
  }), [host, running])
  return <ToolHostProvider value={value}>
    <div className="codex-subagent-transcript"><ChatScrollableTranscript userMessageEntries={users} agentRunEntries={detail.runs}
      renderUserMessage={renderNothing} renderAgentItem={(item, isLast) => <SharedStreamingAgentItemRenderer
        item={item} isStreaming={isLast && running}
        renderTool={tool => <ToolEventRenderer item={tool} />}
        renderExplore={item => <>{item.items.map(tool => <ToolEventRenderer key={tool.key} item={tool} />)}</>}
        renderFallback={(item, streaming) => item.kind === 'tool' ? <ToolEventRenderer item={item} /> : <SharedAgentItemRenderer item={item} isStreaming={streaming} />}
      />}
      isStreaming={running} isAwaitingAgentEvent={running && detail.runs.every(run => run.items.length === 0)}
      suppressEmptyState scrollToBottomOnMount containOffscreenTurnGroups={false} /></div>
  </ToolHostProvider>
}

function ageLabel(timestamp: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (seconds < 60) return 'just now'
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
  return `${Math.floor(seconds / 86400)}d ago`
}

/** Surface-local selection; the parent and its composer stay mounted in both views. */
export function SubagentWorkspace({ conversationId, runs, isStreaming, read, children, page, onOpen, onBack, renderSummary, renderDetail }: SubagentWorkspaceProps) {
  const fallback = React.useMemo(() => collectSubagents(runs), [runs])
  const [selection, setSelection] = React.useState<{ conversationId: string; threadId: string | null } | null>(null)
  const selected = conversationId ? page ?? (selection?.conversationId === conversationId ? selection : null) : null
  const [openError, setOpenError] = React.useState<{ conversationId: string; message: string } | null>(null)
  const [snapshot, setSnapshot] = React.useState<{ conversationId: string; agents: SubagentSummary[]; detail?: SubagentDetail; error?: string } | null>(null)
  const [retry, setRetry] = React.useState(0)
  // Reset only workspace-owned state on a route change. Keying the workspace
  // would also remount its parent transcript and composer at first acceptance.
  const [previousConversationId, setPreviousConversationId] = React.useState(conversationId)
  if (previousConversationId !== conversationId) {
    setPreviousConversationId(conversationId)
    setSelection(null)
    setOpenError(null)
    setSnapshot(null)
    setRetry(0)
  }
  const snapshotForConversation = snapshot?.conversationId === conversationId ? snapshot : null
  const agents = React.useMemo(() => {
    const merged = new Map(fallback.map(agent => [agent.threadId, agent]))
    for (const agent of snapshotForConversation?.agents ?? []) {
      const receipt = merged.get(agent.threadId)
      merged.set(agent.threadId, receipt && receipt.updatedAt > agent.updatedAt ? { ...agent, ...receipt } : agent)
    }
    return [...merged.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }, [fallback, snapshotForConversation])
  const open = React.useCallback((threadId: string | null) => {
    if (!conversationId) return
    if (!onOpen) { setSelection({ conversationId, threadId }); return }
    setOpenError(null)
    void Promise.resolve().then(() => onOpen(threadId, agents.find(child => child.threadId === threadId)?.name))
      .catch(() => setOpenError({ conversationId, message: 'Could not open the subagent tab. Try again.' }))
  }, [conversationId, onOpen, agents])
  const selectedId = selected?.threadId
  const detail = selectedId && snapshotForConversation?.detail?.threadId === selectedId ? snapshotForConversation.detail : undefined
  const agent = agents.find(child => child.threadId === selectedId)
  const hasReceipts = fallback.length > 0
  const isPage = page !== undefined

  React.useEffect(() => {
    if (!conversationId) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function refresh() {
      if (cancelled || !conversationId) return
      if (document.hidden) { timer = setTimeout(refresh, 1000); return }
      // A native child tab is mounted independently of its parent's next turn.
      // Keep observing after completion, including across transient read errors.
      let keepRefreshing = isStreaming || isPage
      try {
        const result = await read({ conversationId, ...(selectedId ? { threadId: selectedId } : {}) })
        if (cancelled) return
        const error = result.ok ? selectedId && !result.detail ? 'This subagent transcript has not been captured yet.' : undefined : result.error ?? 'Could not load subagents.'
        setSnapshot(previous => ({ conversationId, agents: result.agents,
          detail: result.detail ?? (previous?.detail && previous.conversationId === conversationId && previous.detail.threadId === selectedId
            ? { ...previous.detail, messaging: { supported: false, reason: error } } : undefined), error }))
        keepRefreshing ||= result.agents.some(child => child.status === 'running')
      } catch (error) {
        if (!cancelled) setSnapshot(previous => {
          const message = error instanceof Error ? error.message : 'Could not load subagents.'
          return { conversationId, agents: previous?.conversationId === conversationId ? previous.agents : [],
            // Poll failures must not unmount the selected child's composer or
            // reset its focus/draft. Disable send until the next good read.
            detail: previous?.detail && previous.conversationId === conversationId && previous.detail.threadId === selectedId
              ? { ...previous.detail, messaging: { supported: false, reason: message } } : undefined,
            error: message }
        })
      } finally {
        if (!cancelled && keepRefreshing) timer = setTimeout(refresh, 1000)
      }
    }
    void refresh()
    return () => { cancelled = true; clearTimeout(timer) }
  }, [conversationId, isStreaming, hasReceipts, read, selectedId, retry, isPage])

  const active = agents.filter(child => child.status === 'running')
  const done = agents.filter(child => child.status === 'completed')
  const stopped = agents.filter(child => child.status === 'failed' || child.status === 'interrupted')
  const hasSummary = !selected && active.length + done.length > 0
  const list = (children: SubagentSummary[]) => children.map(child => <button type="button" key={child.threadId}
    className="codex-subagent-list-row" onClick={() => open(child.threadId)}>
    <SubagentAvatar threadId={child.threadId} size={24} /><span>{child.name}</span>
    <span className="codex-subagent-age">{child.status === 'failed' ? 'Failed' : child.status === 'interrupted' ? 'Interrupted' : ageLabel(child.updatedAt)}</span>
  </button>)

  return <SubagentContext.Provider value={open}>
    <div className="codex-subagent-workspace" data-subagent-page={page ? 'true' : undefined} data-subagents-open={selected ? 'true' : 'false'}>
      {selected ? <section className={page && selectedId && renderDetail
        ? 'flex min-h-0 min-w-0 flex-1 flex-col' : 'codex-subagent-pane'} aria-label="Subagents">
        {!selectedId || !renderDetail ? <header className="codex-subagent-pane-header"><span>Subagents</span>{!page ? <button type="button" aria-label="Close Subagents" onClick={() => setSelection(null)}><X size={16} /></button> : null}</header> : null}
        {selectedId ? <>
          {!renderDetail ? <header className="codex-subagent-detail-header">
            <button type="button" aria-label="Back to subagents" onClick={() => onBack ? onBack() : conversationId && setSelection({ conversationId, threadId: null })}><ArrowLeft size={16} /></button>
            <SubagentAvatar threadId={selectedId} size={20} /><span>{agent?.name ?? 'Subagent'}</span>
            <span className="codex-subagent-model">{[agent?.agentType, formatSubagentModel(agent?.model, agent?.reasoningEffort)].filter(Boolean).join(' · ')}</span>
          </header> : null}
          {detail ? renderDetail ? renderDetail(detail) : detail.runs.length ? <ChildTranscript key={selectedId} detail={detail} /> : null : null}
          {snapshotForConversation?.error || detail?.error ? <div className="codex-subagent-notice" role="status">
            {snapshotForConversation?.error ?? detail?.error}<button type="button" onClick={() => setRetry(value => value + 1)}>Retry</button>
          </div> : !detail?.runs.length && !renderDetail ? <div className="codex-subagent-notice" role="status">{agent?.status === 'running' ? 'Working' : detail ? 'No messages' : 'Loading subagent…'}</div> : !detail ? <div className="codex-subagent-notice" role="status">Loading subagent…</div> : null}
        </> : <div className="codex-subagent-list">
          <h2>Active · {active.length}</h2>{active.length ? list(active) : <p>No active subagents</p>}
          <h2>Done · {done.length}</h2>{list(done)}
          {stopped.length ? <><h2>Stopped · {stopped.length}</h2>{list(stopped)}</> : null}
        </div>}
      </section> : null}
      {!page ? <div className="codex-subagent-parent" data-custom-summary={renderSummary ? 'true' : undefined} data-has-subagent-summary={!renderSummary && hasSummary ? 'true' : undefined}>
        <div className="codex-subagent-parent-content">{children}</div>
        {renderSummary?.(agents, open)}
        {!renderSummary && hasSummary ? <aside className="codex-subagent-summary-anchor"><button type="button" className="codex-subagent-summary" aria-label="Open subagents"
          onClick={() => open(null)}>
          <span>Subagents</span><span className="codex-subagent-summary-counts">
            <span className="codex-subagent-avatars">{(active.length ? active : done).slice(0, 3).map(child => <SubagentAvatar key={child.threadId} threadId={child.threadId} />)}</span>
            <span>{active.length ? `${active.length} working` : `${done.length} done`}</span>
            {active.length && done.length ? <span className="codex-subagent-done-count">{done.length} done</span> : null}
          </span>
        </button></aside> : null}
      </div> : null}
      {openError?.conversationId === conversationId ? <div className="codex-subagent-notice" role="alert">{openError?.message}</div> : null}
    </div>
  </SubagentContext.Provider>
}

export { SubagentWorkspace as CodexSubagentWorkspace }
export type CodexSubagentWorkspaceProps = SubagentWorkspaceProps
