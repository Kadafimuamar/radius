import { startChatSubmissionTrace } from '@renderer/lib/observability/chat-submission-trace'
import type { ChatMessage, ChatRequest, ChatTransport, UIMessageChunk } from '@inspector/contracts'
import type {
  BrowserShellChatEndPayload,
  BrowserShellRuntimeSelection,
} from '@shared/chat/contracts'

import { getBrowserShellChatContext } from '../host/browser-shell-chat-context-registry'
import { browserShellRadiusTurnStore } from '../host/browser-shell-radius-turn-store'
import { setUnthrottledInterval } from '../lib/unthrottled-interval'
import { debugChatSend, warnChatSend } from '../debug/chat-send-debug-log'
import { debugHarnessSelection, warnHarnessSelection } from '../debug/harness-selection-debug-log'
import { capabilitiesForRuntimeProvider } from '../runtime/browser-shell-runtime-provider-data'
import { isRuntimeIntelligenceLevel, isRuntimeSpeed } from '@shared/agent-runtime/model-controls'
import {
  resolveBrowserShellRuntimeSelection,
  runtimeSelectionForProviderExecution,
} from '../runtime/browser-shell-runtime-selection'
import { resolveChatRequestActiveTurnIndex } from './chat-turn-index'
import { observeBrowserShellChatTurn } from './browser-shell-chat-turn-subscription'

function extractChatTitle(request: ChatRequest<ChatMessage>): string | undefined {
  for (const message of request.messages ?? []) {
    if (message.role !== 'user') continue
    const text = (message.parts ?? [])
      .filter(
        (part): part is { type: 'text'; text: string } =>
          (part as { type?: unknown })?.type === 'text' &&
          typeof (part as { text?: unknown })?.text === 'string',
      )
      .map((part) => part.text)
      .join(' ')
      .trim()
    if (text) return text.slice(0, 80)
  }
  return undefined
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

function elapsedSince(startedAt: number): number {
  return Math.round(nowMs() - startedAt)
}

function summarizeRequestMessages(request: ChatRequest<ChatMessage>): Record<string, unknown> {
  const messages = request.messages ?? []
  const lastMessage = messages[messages.length - 1]
  const textLength = (lastMessage?.parts ?? []).reduce((total, part) => {
    if (!part || typeof part !== 'object') return total
    const typed = part as { type?: unknown; text?: unknown }
    return total + (typed.type === 'text' && typeof typed.text === 'string' ? typed.text.length : 0)
  }, 0)
  return {
    messageCount: messages.length,
    lastRole: lastMessage?.role ?? null,
    lastTextLength: textLength,
  }
}

function createAbortError(): Error {
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

const TURN_RESUME_POLL_INTERVAL_MS = 2_000
type BrowserShellTransportContext = NonNullable<ReturnType<typeof getBrowserShellChatContext>>

function effectiveRuntimeForRequest(
  request: ChatRequest<ChatMessage>,
  context: BrowserShellTransportContext,
): BrowserShellRuntimeSelection {
  if (
    !request.provider
    && !request.model
    && !request.credentialSource
    && !request.intelligenceLevel
    && !request.speed
    && !request.agentExecutionMode
  ) {
    return context.runtime
  }

  const runtime = resolveBrowserShellRuntimeSelection({
    patch: {
      ...context.runtime,
      ...(request.provider ? { provider: request.provider } : {}),
      ...(request.model ? { model: request.model } : {}),
      ...(request.credentialSource ? { credentialSource: request.credentialSource } : {}),
      ...(isRuntimeIntelligenceLevel(request.intelligenceLevel) ? { intelligenceLevel: request.intelligenceLevel } : {}),
      ...(isRuntimeSpeed(request.speed) ? { speed: request.speed } : {}),
      ...(request.agentExecutionMode ? { agentExecutionMode: request.agentExecutionMode } : {}),
    },
  })

  if (
    runtime.provider !== context.runtime.provider
    || runtime.model !== context.runtime.model
    || runtime.credentialSource !== context.runtime.credentialSource
  ) {
    debugHarnessSelection('chat-transport:runtime-from-request', {
      conversationId: context.identity.conversationId,
      sessionId: context.identity.sessionId,
      scopeId: context.identity.scopeId,
      contextProvider: context.runtime.provider,
      contextModel: context.runtime.model,
      requestProvider: request.provider ?? null,
      requestModel: request.model ?? null,
      effectiveProvider: runtime.provider,
      effectiveModel: runtime.model,
      effectiveCredentialSource: runtime.credentialSource ?? null,
    })
  }

  return runtime
}

function contextWithRequestRuntime(
  request: ChatRequest<ChatMessage>,
  context: BrowserShellTransportContext,
): BrowserShellTransportContext {
  const runtime = runtimeSelectionForProviderExecution(
    effectiveRuntimeForRequest(request, context),
  )
  if (runtime === context.runtime) return context
  return {
    ...context,
    runtime,
    capabilities: capabilitiesForRuntimeProvider(runtime.provider),
  }
}

function withRuntimeRequestFields(
  request: ChatRequest<ChatMessage>,
  context: BrowserShellTransportContext,
): ChatRequest<ChatMessage> {
  return {
    ...request,
    cwdPath: context.identity.cwdPath ?? request.cwdPath,
    model: context.runtime.model,
    provider: context.runtime.provider,
    credentialSource: context.runtime.credentialSource,
    intelligenceLevel: context.runtime.intelligenceLevel,
    speed: context.runtime.speed,
    browserUrl: request.browserUrl ?? context.browserUrl,
    currentBrowserTab: request.currentBrowserTab ?? context.currentBrowserTab,
    visibleBrowserTabs: request.visibleBrowserTabs?.length ? request.visibleBrowserTabs : context.visibleBrowserTabs,
    browserViewContext: request.browserViewContext ?? context.browserViewContext,
    openBrowserTabs: request.openBrowserTabs?.length ? request.openBrowserTabs : context.openBrowserTabs,
    surfaceMode: request.surfaceMode ?? context.surfaceMode,
    agentExecutionMode: context.runtime.agentExecutionMode,
  } as ChatRequest<ChatMessage>
}

export const browserShellChatTransport: ChatTransport<ChatRequest<ChatMessage>> = {
  async sendEvents(request, options): Promise<AsyncIterable<UIMessageChunk<ChatMessage>>> {
    const sessionId = request.id
    debugChatSend('chat-transport:send-events-enter', {
      scopeId: request.scopeId,
      sessionId: sessionId ?? null,
      provider: request.provider ?? null,
      model: request.model ?? null,
      hasAbortSignal: Boolean(options?.signal),
      ...summarizeRequestMessages(request),
    })
    if (!sessionId) {
      warnChatSend('chat-transport:missing-session-id', {
        scopeId: request.scopeId,
        ...summarizeRequestMessages(request),
      })
      throw new Error('Missing chat session id')
    }

    const baseContext = getBrowserShellChatContext(request.scopeId, sessionId)
    if (!baseContext) {
      warnChatSend('chat-transport:missing-host-context', {
        scopeId: request.scopeId,
        sessionId,
      })
      throw new Error('Missing browser-shell chat host context')
    }
    const context = contextWithRequestRuntime(request, baseContext)

    const requestId = `chat-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const sendStartedAt = nowMs()
    const scopeId = context.identity.scopeId
    const conversationId = context.identity.conversationId
    const signal = options?.signal
    if (signal?.aborted) throw createAbortError()
    let turnId: string | undefined
    let activeRequestId = requestId
    let observer: ReturnType<typeof observeBrowserShellChatTurn> | undefined
    let offEnd: (() => void) | undefined
    let stopPoll: (() => void) | undefined
    let finalized = false
    let polling = false
    let resolveEnd!: (end: BrowserShellChatEndPayload) => void
    const completion = new Promise<BrowserShellChatEndPayload>(resolve => { resolveEnd = resolve })

    const finish = (end: BrowserShellChatEndPayload) => {
      if (finalized) return
      finalized = true
      resolveEnd(end)
      signal?.removeEventListener('abort', abort)
      stopPoll?.()
      offEnd?.()
      observer?.release()
      try {
        if (turnId) browserShellRadiusTurnStore.endTurn({ scopeId, sessionId, turnId, end })
      } catch (error) {
        warnChatSend('chat-transport:completion-listener-failed', { turnId, message: String(error) })
      }
    }
    const cancel = () => {
      try {
        window.browserShell.chatTurnCancel({ turnId, requestId: activeRequestId })
      } catch (error) {
        warnChatSend('chat-transport:cancel-failed', { turnId, message: String(error) })
      }
    }
    const abort = () => {
      // Stop the consumer immediately. Only main knows which files changed
      // after worktree finalization, so keep the end listener and its existing
      // completion-only recovery poll until the authoritative end arrives.
      resolveEnd({ ok: false, reason: 'aborted' })
      if (turnId) browserShellRadiusTurnStore.markActiveTurnStopped(scopeId, sessionId, turnId)
      observer?.releaseActivity()
      cancel()
    }
    // No live transcript or sequence cursor here. Only the page consumes events.
    const pollCompletion = async () => {
      if (polling || !turnId || finalized) return
      polling = true
      try {
        const resumed = await window.browserShell.chatTurnResume({
          turnId, conversationId, afterSeq: 0, completionOnly: true,
        })
        if (resumed.ok && resumed.end) finish(resumed.end)
        else if (!resumed.ok && signal?.aborted) finish({ ok: false, reason: 'aborted' })
      } catch (error) {
        warnChatSend('chat-transport:resume-poll-failed', { turnId, message: String(error) })
      } finally {
        polling = false
      }
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      debugChatSend('chat-transport:turn-start-request', {
        requestId,
        conversationId: context.identity.conversationId,
        sessionId,
        scopeId: context.identity.scopeId,
        provider: context.runtime.provider,
        model: context.runtime.model,
        credentialSource: context.runtime.credentialSource ?? null,
        restartPolicy: request.restartPolicy ?? null,
        chatTitleLength: extractChatTitle(request)?.length ?? 0,
      })
      debugHarnessSelection('chat-transport:turn-start-request', {
        requestId,
        conversationId: context.identity.conversationId,
        sessionId,
        scopeId: context.identity.scopeId,
        provider: context.runtime.provider,
        model: context.runtime.model,
        credentialSource: context.runtime.credentialSource ?? null,
        chatMode: context.runtime.chatMode ?? 'agent',
        revision: context.runtime.revision ?? null,
        requestModel: request.model ?? null,
        restartPolicy: request.restartPolicy ?? null,
      })
      const turnStartStartedAt = nowMs()
      const submissionTrace = startChatSubmissionTrace(requestId)
      const startResult = await window.browserShell.chatTurnStart({
        trace: submissionTrace.trace,
        requestId,
        conversationId: context.identity.conversationId,
        sessionId,
        chatTitle: extractChatTitle(request),
        context,
        request: withRuntimeRequestFields(request, context),
      }).then(result => { submissionTrace.finish(result.ok); return result }, error => { submissionTrace.finish(false); throw error })
      debugChatSend('chat-transport:turn-start-response', {
        requestId,
        ok: startResult.ok,
        turnId: startResult.turnId ?? null,
        responseRequestId: startResult.requestId ?? null,
        eventCount: startResult.events?.length ?? 0,
        error: startResult.error ?? null,
        elapsedMs: elapsedSince(turnStartStartedAt),
      })
      if (startResult.ok) {
        debugHarnessSelection('chat-transport:turn-start-response', {
          requestId,
          ok: true,
          turnId: startResult.turnId ?? null,
          eventCount: startResult.events?.length ?? 0,
          elapsedMs: elapsedSince(turnStartStartedAt),
        })
      } else {
        warnHarnessSelection('chat-transport:turn-start-response', {
          requestId,
          ok: false,
          error: startResult.error ?? null,
          elapsedMs: elapsedSince(turnStartStartedAt),
        })
      }

      if (!startResult.ok || !startResult.turnId) {
        throw new Error(startResult.error ?? 'Failed to start chat runtime')
      }
      const activeTurnId = startResult.turnId
      activeRequestId = startResult.requestId ?? requestId
      turnId = activeTurnId
      // Main is the authority for the turn index: it moves past indexes that
      // agent-initiated turns took. Use its answer for the local turn (before
      // any replace-boundary pruning) and stamp the message so the page numbers
      // this entry from the same authority.
      const assignedTurnIndex = typeof startResult.activeTurnIndex === 'number'
        ? Math.max(0, Math.floor(startResult.activeTurnIndex))
        : resolveChatRequestActiveTurnIndex(request)
      if (assignedTurnIndex !== resolveChatRequestActiveTurnIndex(request)) {
        request.activeTurnIndex = assignedTurnIndex
        for (let index = request.messages.length - 1; index >= 0; index -= 1) {
          const message = request.messages[index]
          if (message.role !== 'user' || message.metadata?.delivery === 'steer') continue
          options?.onTurnAssigned?.(message.id, activeTurnId, assignedTurnIndex)
          break
        }
      }
      if (signal?.aborted) throw createAbortError()
      browserShellRadiusTurnStore.beginTurn({
        scopeId: context.identity.scopeId,
        sessionId,
        turnId: activeTurnId,
        requestId: activeRequestId,
        activeTurnIndex: assignedTurnIndex,
        conversationId: context.identity.conversationId,
        projectPath: context.identity.projectPath ?? context.identity.cwdPath ?? null,
      })
      offEnd = window.browserShell.onChatTurnEnd(activeTurnId, finish)
      observer = observeBrowserShellChatTurn(activeTurnId, conversationId, 'transport')
      stopPoll = setUnthrottledInterval(() => { void pollCompletion() }, TURN_RESUME_POLL_INTERVAL_MS)
      if (signal?.aborted) throw createAbortError()
      debugChatSend('chat-transport:turn-continue-request', {
        requestId: activeRequestId,
        turnId,
      })
      const turnContinueStartedAt = nowMs()
      const continued = await window.browserShell.chatTurnContinue({ turnId })
      debugChatSend('chat-transport:turn-continue-response', {
        requestId: activeRequestId,
        turnId,
        ok: continued.ok,
        error: continued.error ?? null,
        elapsedMs: elapsedSince(turnContinueStartedAt),
        totalElapsedMs: elapsedSince(sendStartedAt),
      })
      if (!continued.ok && !finalized && !signal?.aborted) throw new Error(continued.error ?? 'Failed to continue chat runtime')
      return completedSessionChunks(completion, activeTurnId)
    } catch (error) {
      // A rejected continue can race cancellation. If observation was
      // installed, the end still belongs to main and can arrive later.
      if (signal?.aborted && offEnd && stopPoll) throw createAbortError()
      if (!finalized && (!signal?.aborted || turnId)) cancel()
      finish({ ok: false, reason: 'error', message: error instanceof Error ? error.message : String(error) })
      if (signal?.aborted) throw createAbortError()
      throw error
    }
  },
}

// Commit only the durable reply to the session used to construct subsequent requests.
// All intermediate text, tools and retractions are projected by the chat page.
async function* completedSessionChunks(
  result: Promise<BrowserShellChatEndPayload>,
  turnId: string,
): AsyncIterable<UIMessageChunk<ChatMessage>> {
  const end = await result
  const reply = end.completion?.reply
  if (reply) {
    yield { type: 'text-start', id: turnId }
    yield { type: 'text-delta', id: turnId, delta: reply.text }
    yield { type: 'text-end', id: turnId }
  }
  if (!end.ok) {
    if (end.reason === 'aborted') throw createAbortError()
    const error = new Error(end.message ?? `Chat run ${end.reason ?? 'failed'}`)
    if (end.reportedRunId) Object.assign(error, { reportedRunId: end.reportedRunId })
    throw error
  }
  yield { type: 'finish' }
}
