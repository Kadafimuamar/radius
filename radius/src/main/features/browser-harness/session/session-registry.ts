import type {
  RadiusAgentHostBrowserHarnessContext,
  RadiusAgentHostBrowserHarnessControlLease,
} from '@shared/agent-runtime/agent-host-contracts'
import { agentTabOwnerId } from '@shared/tabs/agent-tabs'

import {
  AgentBrowserSession,
  type AgentBrowserSessionDeps,
  type AgentBrowserSessionDisposeReason,
} from './agent-browser-session.ts'

export const SESSION_IDLE_TTL_MS = 30 * 60 * 1000
export const SESSION_IDLE_SWEEP_INTERVAL_MS = 5 * 60 * 1000

type SessionEntry = {
  session: AgentBrowserSession
  scope: string
  conversation: string
}

function contextScope(context: RadiusAgentHostBrowserHarnessContext | undefined): string {
  const identity = context?.identity
  return (
    identity?.scopeId ??
    identity?.profileId ??
    identity?.projectPath ??
    identity?.persistenceRootPath ??
    'default'
  )
}

function contextConversation(context: RadiusAgentHostBrowserHarnessContext | undefined): string {
  const identity = context?.identity
  // Sessions are durable (30-min idle TTL), so the key must never collapse
  // unrelated conversations into one shared target. Without a conversation or
  // chat-session id, fall back to the turn lease, then to the hosting tab —
  // a scope-wide 'default' is the last resort for contexts with no identity
  // at all (e.g. no-turn claims with a bare targetId).
  const browserTabId = identity?.browserTabId
  const tabKey = browserTabId !== undefined && browserTabId !== null && String(browserTabId) !== ''
    ? `tab:${String(browserTabId)}`
    : null
  return (
    identity?.conversationId ??
    identity?.sessionId ??
    context?.controlLease?.requestId ??
    tabKey ??
    'default'
  )
}

/**
 * Owns every conversation's AgentBrowserSession. Sessions are created on first
 * browser tool use, keyed by scope + conversation, and disposed on
 * conversation close/delete (IPC signal), idle TTL, or app quit. This registry
 * — not any per-turn cache — is the lifetime anchor for target identity.
 */
export class AgentBrowserSessionRegistry {
  private readonly entries = new Map<string, SessionEntry>()
  private readonly createDeps: (context: RadiusAgentHostBrowserHarnessContext | undefined) => AgentBrowserSessionDeps
  private readonly idleTtlMs: number
  private sweepTimer: NodeJS.Timeout | null = null

  constructor(
    createDeps: (context: RadiusAgentHostBrowserHarnessContext | undefined) => AgentBrowserSessionDeps,
    options: { idleTtlMs?: number } = {},
  ) {
    this.createDeps = createDeps
    this.idleTtlMs = options.idleTtlMs ?? SESSION_IDLE_TTL_MS
  }

  for(context: RadiusAgentHostBrowserHarnessContext | undefined): AgentBrowserSession {
    const scope = contextScope(context)
    const conversation = contextConversation(context)
    const key = `${scope}::${conversation}`
    const existing = this.entries.get(key)
    if (existing && !existing.session.isDisposed()) {
      existing.session.touch()
      return existing.session
    }
    const session = new AgentBrowserSession(key, this.createDeps(context))
    this.entries.set(key, { session, scope, conversation })
    this.ensureSweepTimer()
    return session
  }

  /** Lookup without creating — for list-style operations that must not materialize pages. */
  peek(context: RadiusAgentHostBrowserHarnessContext | undefined): AgentBrowserSession | null {
    const key = `${contextScope(context)}::${contextConversation(context)}`
    const entry = this.entries.get(key)
    if (!entry || entry.session.isDisposed()) return null
    return entry.session
  }

  /** Restore only this owner's pages without closing tabs or creating a session. */
  async restorePagePresentationForOwner(lease: RadiusAgentHostBrowserHarnessControlLease): Promise<void> {
    const ownerId = agentTabOwnerId(lease)
    if (!ownerId) return
    const pages = [...this.entries.values()].flatMap(({ session }) => session.listPages()).filter(page => (
      page.rendererManaged && page.rendererOwnerId === ownerId
    ))
    // Start every clear before awaiting: each synchronously disarms its resize
    // listener, then waits for any in-flight viewport operation to finish.
    await Promise.all(pages.map(async page => {
      await page.clearDesktopViewport()
      await page.releaseBackgroundControl()
    }))
  }

  async disposeByConversation(
    scopeId: string | undefined,
    conversationId: string,
    reason: Extract<AgentBrowserSessionDisposeReason, 'conversation-closed' | 'conversation-deleted'>,
  ): Promise<void> {
    const matches = [...this.entries.entries()].filter(([, entry]) => (
      entry.conversation === conversationId && (scopeId === undefined || entry.scope === scopeId)
    ))
    for (const [key, entry] of matches) {
      this.entries.delete(key)
      await entry.session.dispose(reason).catch(() => undefined)
    }
  }

  async disposeAll(reason: AgentBrowserSessionDisposeReason): Promise<void> {
    const entries = [...this.entries.values()]
    this.entries.clear()
    this.stopSweepTimer()
    for (const entry of entries) {
      await entry.session.dispose(reason).catch(() => undefined)
    }
  }

  /** Exposed for tests; production runs it on the unref'd sweep interval. */
  async sweepIdle(now = Date.now()): Promise<number> {
    const idle = [...this.entries.entries()].filter(([, entry]) => (
      now - entry.session.lastUsedAt > this.idleTtlMs
    ))
    for (const [key, entry] of idle) {
      this.entries.delete(key)
      await entry.session.dispose('idle').catch(() => undefined)
    }
    if (this.entries.size === 0) this.stopSweepTimer()
    return idle.length
  }

  sessionCount(): number {
    return this.entries.size
  }

  private ensureSweepTimer(): void {
    if (this.sweepTimer) return
    this.sweepTimer = setInterval(() => {
      void this.sweepIdle()
    }, SESSION_IDLE_SWEEP_INTERVAL_MS)
    this.sweepTimer.unref?.()
  }

  private stopSweepTimer(): void {
    if (!this.sweepTimer) return
    clearInterval(this.sweepTimer)
    this.sweepTimer = null
  }
}
