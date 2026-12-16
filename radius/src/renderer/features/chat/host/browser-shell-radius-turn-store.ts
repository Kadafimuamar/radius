import type { BrowserShellChatEndPayload } from '@shared/chat/contracts'

type Listener = () => void
type TurnCompletedListener = (completion: BrowserShellRadiusTurnCompletion) => void

export interface BrowserShellRadiusTurnSnapshot {
  version: number
  scopeId: string
  sessionId: string
  activeTurnId: string | null
  activeRequestId: string | null
  activeTurnIndex: number | null
  isStreaming: boolean
  end: BrowserShellChatEndPayload | null
}

export interface BrowserShellRadiusTurnCompletion {
  scopeId: string
  sessionId: string
  conversationId: string
  projectPath: string | null
  turnId: string
  turnIndex: number
  hasFileChanges: boolean
}

interface StoredTurn {
  conversationId: string
  projectPath: string | null
  index: number
  startedAt: number
}

interface SessionStore {
  snapshot: BrowserShellRadiusTurnSnapshot
  listeners: Set<Listener>
  // A local stop clears the visible slot while main finalizes its worktree diff.
  turns: Map<string, StoredTurn>
}

export interface BeginBrowserShellRadiusTurnInput {
  scopeId: string
  sessionId: string
  turnId: string
  requestId: string
  activeTurnIndex: number
  conversationId: string
  projectPath: string | null
}

export interface EndBrowserShellRadiusTurnInput {
  scopeId: string
  sessionId: string
  turnId: string
  end: BrowserShellChatEndPayload
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

function createEmptySnapshot(scopeId: string, sessionId: string): BrowserShellRadiusTurnSnapshot {
  return {
    version: 0,
    scopeId,
    sessionId,
    activeTurnId: null,
    activeRequestId: null,
    activeTurnIndex: null,
    isStreaming: false,
    end: null,
  }
}

class BrowserShellRadiusTurnStore {
  private readonly sessions = new Map<string, SessionStore>()
  private readonly turnCompletedListeners = new Set<TurnCompletedListener>()

  subscribeTurnCompleted(listener: TurnCompletedListener): () => void {
    this.turnCompletedListeners.add(listener)
    return () => this.turnCompletedListeners.delete(listener)
  }

  subscribe(scopeId: string, sessionId: string, listener: Listener): () => void {
    const session = this.getOrCreateSession(scopeId, sessionId)
    session.listeners.add(listener)
    return () => {
      session.listeners.delete(listener)
      this.releaseIdleSession(session)
    }
  }

  getSnapshot(scopeId: string, sessionId: string): BrowserShellRadiusTurnSnapshot {
    return this.sessions.get(this.getKey(scopeId, sessionId))?.snapshot ?? createEmptySnapshot(scopeId, sessionId)
  }

  beginTurn(input: BeginBrowserShellRadiusTurnInput): void {
    const session = this.getOrCreateSession(input.scopeId, input.sessionId)
    const superseded = session.snapshot.activeTurnId
    if (superseded) session.turns.delete(superseded)
    session.turns.set(input.turnId, {
      conversationId: input.conversationId, projectPath: input.projectPath,
      index: input.activeTurnIndex, startedAt: nowMs(),
    })
    this.publish(session, {
      activeTurnId: input.turnId, activeRequestId: input.requestId, activeTurnIndex: input.activeTurnIndex,
      isStreaming: true, end: null,
    })
  }

  endTurn(input: EndBrowserShellRadiusTurnInput): void {
    const { scopeId, sessionId, turnId, end } = input
    const session = this.sessions.get(this.getKey(scopeId, sessionId))
    const turn = session?.turns.get(turnId)
    if (!session || !turn) return
    session.turns.delete(turnId)
    // Only the current turn can publish to the session. An earlier stopped
    // turn still owns its completion, even after the next turn has started.
    if (session.snapshot.activeTurnId === turnId) this.publishEnd(session, end)
    this.releaseIdleSession(session)
    if (!this.turnCompletedListeners.size) return
    const completion = {
      scopeId, sessionId, turnId, conversationId: turn.conversationId, projectPath: turn.projectPath,
      turnIndex: turn.index, hasFileChanges: end.completion?.hasFileChanges ?? false,
    }
    for (const listener of this.turnCompletedListeners) {
      try {
        listener(completion)
      } catch (error) {
        console.warn('[browser-shell:radius-turn-store] completed-turn listener failed:',
          error instanceof Error ? error.message : String(error))
      }
    }
  }

  markActiveTurnStopped(scopeId: string, sessionId: string, expectedTurnId?: string): void {
    const session = this.sessions.get(this.getKey(scopeId, sessionId))
    const turnId = session?.snapshot.activeTurnId
    if (!session || !turnId || (expectedTurnId && expectedTurnId !== turnId)) return
    const turn = session.turns.get(turnId)
    if (!turn) return
    const durationMs = Math.max(0, Math.round(nowMs() - turn.startedAt))
    this.publishEnd(session, { ok: false, reason: 'aborted', durationMs })
  }

  private publishEnd(session: SessionStore, end: BrowserShellChatEndPayload): void {
    this.publish(session, {
      activeTurnId: null, activeRequestId: null, activeTurnIndex: null,
      isStreaming: false, end: { ...end, completion: undefined },
    })
  }

  resetSession(scopeId: string, sessionId: string): void {
    const session = this.sessions.get(this.getKey(scopeId, sessionId))
    if (!session) return
    session.turns.clear()
    this.publish(session, createEmptySnapshot(scopeId, sessionId))
    this.releaseIdleSession(session)
  }

  private getKey(scopeId: string, sessionId: string): string {
    return JSON.stringify([scopeId, sessionId])
  }

  private getOrCreateSession(scopeId: string, sessionId: string): SessionStore {
    const key = this.getKey(scopeId, sessionId)
    let session = this.sessions.get(key)
    if (!session) {
      session = { snapshot: createEmptySnapshot(scopeId, sessionId), turns: new Map(), listeners: new Set() }
      this.sessions.set(key, session)
    }
    return session
  }

  private releaseIdleSession(session: SessionStore): void {
    const { scopeId, sessionId } = session.snapshot
    if (session.listeners.size || session.turns.size) return
    const key = this.getKey(scopeId, sessionId)
    if (this.sessions.get(key) === session) this.sessions.delete(key)
  }

  private publish(session: SessionStore, update: Partial<BrowserShellRadiusTurnSnapshot>): void {
    session.snapshot = { ...session.snapshot, ...update, version: session.snapshot.version + 1 }
    for (const listener of session.listeners) listener()
  }
}

export const browserShellRadiusTurnStore = new BrowserShellRadiusTurnStore()
