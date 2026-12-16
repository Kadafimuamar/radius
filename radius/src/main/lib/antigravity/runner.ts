import { createHash } from 'node:crypto'
import {
  RequestError,
  type ContentBlock,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk'

import { acpRequestError } from '@main/lib/agent-runtime/acp-login.ts'
import type { RuntimeAgentTurnStartInput, RuntimeAgentTurnSteerInput } from '@main/lib/agent-runtime/extensions/types.ts'
import { redactHarnessLogText } from '@main/lib/agent-runtime/harness-debug-log.ts'
import { defaultAgentChatDbPath, ensureAgentChatSchema, openAgentChatDatabase, type AgentChatDatabase } from '@main/lib/chat/chat-sqlite.ts'
import type { BrowserShellChatEndPayload, BrowserShellPermissionReplyPayload } from '@shared/chat/contracts'
import { startAntigravityBrowserMcp } from './browser-mcp.ts'
import { antigravityPrompt } from './input.ts'
import { applyAntigravityApprovalMode, applyAntigravityModel } from './session-config.ts'
import { AntigravityTranscript } from './transcript.ts'
import { AntigravitySession, type AntigravitySpawn } from './session.ts'
import { AntigravityBackgroundWork } from './background-work.ts'
import { requestAntigravityPermission, type PermissionReply } from './permissions.ts'

type StartAgentTurn = typeof import('@main/lib/chat/chat-turn-service.ts').chatTurnService.startAgentInitiatedTurn

interface ActiveRun {
  abort(): void
  steer(input: RuntimeAgentTurnSteerInput): Promise<void>
  permissions: Map<string, PermissionReply>
}

const activeRuns = new Map<string, ActiveRun>()
const sessionDatabases = new Map<string, AgentChatDatabase>()
const sessions = new Map<string, AntigravitySession>()
const checkedOutSessions = new Map<string, Promise<void>>()

function holdSession(key: string): () => void {
  let release!: () => void
  checkedOutSessions.set(key, new Promise(resolve => { release = resolve }))
  return () => {
    checkedOutSessions.delete(key)
    release()
  }
}

function getSessionDatabase(): AgentChatDatabase {
  const dbPath = defaultAgentChatDbPath()
  const existing = sessionDatabases.get(dbPath)
  if (existing) return existing
  const db = openAgentChatDatabase({ dbPath })
  ensureAgentChatSchema(db)
  sessionDatabases.set(dbPath, db)
  return db
}

export function replyToAntigravityPermission(input: BrowserShellPermissionReplyPayload): boolean {
  const reply = activeRuns.get(input.requestId)?.permissions.get(input.permissionId)
  if (!reply) return false
  reply(input)
  return true
}

export function abortAntigravityTurn(requestId: string): void {
  activeRuns.get(requestId)?.abort()
}

export async function steerAntigravityTurn(input: RuntimeAgentTurnSteerInput): Promise<void> {
  const run = activeRuns.get(input.requestId)
  if (!run) throw new Error('The Antigravity turn has ended.')
  await run.steer(input)
}

export async function closeAllAntigravitySessions(): Promise<void> {
  await Promise.allSettled([...sessions.values()].map(session => session.close()))
}

function parkAntigravitySession(
  key: string,
  peer: AntigravitySession,
  base: Pick<RuntimeAgentTurnStartInput, 'chatId' | 'cwd' | 'request'>,
  startAgentTurn?: StartAgentTurn,
): void {
  peer.idle()
  if (!peer.sessionId) return
  const sessionId: string = peer.sessionId
  type BackgroundTurn = {
    update(notification: SessionNotification): void
    permission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>
  }
  let starting: Promise<BackgroundTurn | undefined> | undefined
  function wake(initialUpdate?: SessionNotification): Promise<BackgroundTurn | undefined> {
    if (!starting) {
      // Install the latch before start can enter product callbacks.
      let resolve!: (turn: BackgroundTurn | undefined) => void
      starting = new Promise<BackgroundTurn | undefined>(done => { resolve = done })
      void start(initialUpdate).then(resolve, () => resolve(undefined))
    }
    return starting
  }
  async function start(initialUpdate?: SessionNotification): Promise<BackgroundTurn | undefined> {
    const service = startAgentTurn ? undefined : (await import('@main/lib/chat/chat-turn-service.ts')).chatTurnService
    if (sessions.get(key) !== peer || checkedOutSessions.has(key) || peer.sessionUpdate !== receive) return undefined
    const args: Parameters<StartAgentTurn>[0] = {
      conversationId: base.request.conversationId,
      source: 'antigravity',
      modelId: base.request.context.runtime.model,
      baseRequest: base.request,
      reason: 'task-notification',
    }
    const handle = startAgentTurn ? startAgentTurn(args) : service?.startAgentInitiatedTurn(args)
    if (!handle) return undefined
    const release = holdSession(key)
    const input = {
      ...base,
      requestId: handle.requestId,
      request: { ...base.request, requestId: handle.requestId },
      browserHarnessControlLease: handle.controlLease,
      sink: handle.sink,
    }
    const transcript = new AntigravityTranscript(input, handle.runId)
    const permissions = new Map<string, PermissionReply>()
    let ended = false
    let steerPending = false
    let replyEnded = false
    const timer = setTimeout(() => finish({ ok: false, reason: 'error', message: 'Antigravity stopped reporting progress.' }),
      15 * 60_000).unref()
    const processClosed = () => finish({ ok: false, reason: 'error', message: 'Antigravity exited.' })
    const finish = (result: BrowserShellChatEndPayload) => {
      if (ended) return
      ended = true
      clearTimeout(timer)
      peer.child.off('close', processClosed)
      for (const reply of permissions.values()) reply()
      transcript.finish()
      activeRuns.delete(handle.requestId)
      release()
      if (result.ok && sessions.get(key) === peer) parkAntigravitySession(key, peer, base, startAgentTurn)
      else void peer.close().catch(() => {})
      handle.sink.end(result)
    }
    try {
      peer.attach(input)
    } catch {
      finish({ ok: false, reason: 'error', message: 'Could not attach to Antigravity background work.' })
      return undefined
    }
    peer.child.once('close', processClosed)
    const updateSession: BackgroundTurn['update'] = ({ update, sessionId: id }) => {
      if (id !== sessionId || ended) return
      timer.refresh()
      transcript.update(update)
      if (update.sessionUpdate === 'usage_update') {
        replyEnded = true
        if (!steerPending) finish({ ok: true, reason: 'completed' })
      }
    }
    const permission: BackgroundTurn['permission'] = params => params.sessionId === sessionId && !ended
      ? requestAntigravityPermission(params, input, transcript, permissions, () => !ended)
      : Promise.resolve({ outcome: { outcome: 'cancelled' } })
    // attach() clears the parked handlers. Keep every packet behind the same
    // startup promise so a usage_update cannot overtake the chunk that woke us.
    bindHandlers()
    activeRuns.set(handle.requestId, {
      permissions,
      abort() {
        void peer.acp.cancel({ sessionId }).catch(() => {})
        finish({ ok: false, reason: 'aborted' })
      },
      async steer({ message, images }) {
        if (!peer.supportsSteering || ended || steerPending || permissions.size) {
          throw new Error('Antigravity is waiting for a response.')
        }
        steerPending = true
        try {
          const result = await peer.call(peer.acp.prompt({
            sessionId, prompt: [{ type: 'text', text: message }, ...(images ?? [])],
          }))
          setImmediate(() => finish(result.stopReason === 'end_turn'
            ? { ok: true, reason: 'completed' }
            : { ok: false, reason: 'error', message: `Antigravity stopped: ${result.stopReason}.` }))
        } catch (error) {
          if (replyEnded) setImmediate(() => finish({ ok: true, reason: 'completed' }))
          throw error
        } finally {
          steerPending = false
        }
      },
    })
    // ACP does not await notification handlers. Apply the message that woke
    // this turn before another packet can use the installed usage handler to
    // finish it; awaiting wake() in receive used to lose that first message.
    if (initialUpdate) updateSession(initialUpdate)
    if (peer.supportsSteering && !ended) handle.sink.readyForSteer?.()
    return { update: updateSession, permission }
  }
  async function deliverPending(turn: BackgroundTurn | undefined, notification: SessionNotification) {
    if (!turn || sessions.get(key) !== peer) return
    if (peer.sessionUpdate === receive || peer.sessionUpdate === turn.update) turn.update(notification)
    else if (peer.sessionUpdate && peer.sessionUpdate !== receive) {
      // Several packets may arrive while the dynamic service import is held.
      // If a usage packet has already ended that turn, retain wire order by
      // handing subsequent packets to the newly parked/current session owner.
      await peer.sessionUpdate(notification)
    }
  }
  async function receive(notification: SessionNotification) {
    if (notification.sessionId !== sessionId) return
    const kind = notification.update.sessionUpdate
    const canWake = kind === 'agent_message_chunk' || kind === 'agent_thought_chunk'
      || kind === 'tool_call' || kind === 'tool_call_update'
    if (canWake && !starting) await wake(notification)
    else await deliverPending(await starting, notification)
  }
  function bindHandlers() {
    peer.sessionUpdate = receive
    peer.requestPermission = async params => {
      const turn = params.sessionId === sessionId ? await wake() : undefined
      return turn?.permission(params) ?? { outcome: { outcome: 'cancelled' } }
    }
  }
  bindHandlers()
}

type AntigravityTurnOptions = {
  spawnAcp: AntigravitySpawn
  onAuthRequired?: () => Promise<void>
  startAgentTurn?: StartAgentTurn
}

export async function runAntigravityTurn(input: RuntimeAgentTurnStartInput, options: AntigravityTurnOptions): Promise<void> {
  const { requestId, request, cwd, sink } = input
  const runId = input.runId ?? requestId
  const transcript = new AntigravityTranscript(input, runId)
  const permissions = new Map<string, PermissionReply>()
  const background = new AntigravityBackgroundWork()
  const key = JSON.stringify([defaultAgentChatDbPath(), request.conversationId, cwd])
  const environmentKey = createHash('sha256')
    .update(JSON.stringify(Object.entries(input.environment ?? {}).sort(([a], [b]) => a.localeCompare(b))))
    .digest('hex')
  let releaseCheckout: (() => void) | undefined
  let sessionId: string | undefined
  let streaming = false
  let aborted = false
  let cancellationTimer: NodeJS.Timeout | undefined
  let peer: AntigravitySession | undefined
  let reusable = false
  let latestPrompt: Promise<PromptResponse> | undefined
  let prompt: ((content: ContentBlock[]) => Promise<PromptResponse>) | undefined
  let supportsSteering = false
  let steering = false

  activeRuns.set(requestId, {
    permissions,
    async steer({ message, images }) {
      if (!supportsSteering || !streaming || !prompt || !latestPrompt || aborted) {
        throw new Error('Antigravity has no active prompt that accepts steering.')
      }
      if (permissions.size || steering) throw new Error('Antigravity is waiting for a response.')
      const previous = latestPrompt
      const replacement = prompt([{ type: 'text', text: message }, ...(images ?? [])])
      // Give the chat service a chance to record the accepted steer before
      // this response finishes the turn. The old prompt can finish on its own.
      const candidate: Promise<PromptResponse> = replacement.then(
        result => new Promise(resolve => setImmediate(() => resolve(result))),
        error => {
          if (latestPrompt === candidate) latestPrompt = previous
          throw error
        },
      )
      // A refusal can arrive while the turn is still awaiting the old prompt.
      void candidate.catch(() => {})
      latestPrompt = candidate
      background.interrupt()
      steering = true
      try {
        await replacement
      } finally {
        steering = false
      }
    },
    abort() {
      if (aborted) return
      aborted = true
      background.interrupt()
      if (streaming && sessionId && peer) {
        void peer.acp.cancel({ sessionId }).catch(() => peer?.child.kill())
        cancellationTimer = setTimeout(() => peer?.child.kill('SIGKILL'), 5000)
      } else {
        peer?.child.kill()
      }
      for (const reply of permissions.values()) reply()
    },
  })

  try {
    const db = getSessionDatabase()
    const existing = db.prepare(`
      SELECT session_id, last_message_id FROM antigravity_sessions WHERE conversation_id = ? AND cwd = ?
    `).get(request.conversationId, cwd) as { session_id: string; last_message_id: string | null } | undefined
    const userMessageId = (request.request.historyMessages ?? request.request.messages)
      .findLast((message) => message.role === 'user')?.id ?? null
    const replacingLast = Boolean(request.request.restartPolicy === 'replace-active' || request.request.replacesMessageId
      || (userMessageId && existing?.last_message_id === userMessageId))
    const previousSession = replacingLast ? undefined : existing?.session_id
    let checkout = checkedOutSessions.get(key)
    while (checkout) {
      if (!replacingLast) throw new Error('This Antigravity session already has an active turn.')
      await checkout
      if (aborted) throw new Error('Antigravity turn cancelled.')
      checkout = checkedOutSessions.get(key)
    }
    releaseCheckout = holdSession(key)
    const content = await antigravityPrompt(request, !previousSession)
    if (content.length === 0) throw new Error('Enter a message or attach a file to send to Antigravity.')
    if (aborted) throw new Error('Antigravity turn cancelled.')
    const existingPeer = sessions.get(key)
    if (existingPeer && previousSession && existingPeer.sessionId === previousSession
        && existingPeer.environmentKey === environmentKey) {
      peer = existingPeer
      peer.attach(input)
    } else {
      await existingPeer?.close()
      const browserMcp = await startAntigravityBrowserMcp(input)
      try {
        if (aborted) throw new Error('Antigravity turn cancelled.')
        const spawned = options.spawnAcp(cwd, input.environment)
        const child = spawned instanceof Promise ? await spawned : spawned
        const created = new AntigravitySession(child, browserMcp, environmentKey, () => {
          if (sessions.get(key) === created) sessions.delete(key)
        })
        sessions.set(key, created)
        peer = created
      } catch (error) {
        await browserMcp.close()
        throw error
      }
      if (aborted) throw new Error('Antigravity turn cancelled.')
      await peer.initialize(cwd, previousSession)
    }
    sessionId = peer.sessionId
    if (!sessionId) throw new Error('Antigravity did not return a session ID.')
    const currentPeer = peer
    const { acp } = currentPeer
    supportsSteering = currentPeer.supportsSteering
    currentPeer.sessionUpdate = update => {
      if (update.sessionId !== sessionId || !streaming) return
      transcript.update(update.update)
      background.update(update.update)
    }
    currentPeer.requestPermission = async (params): Promise<RequestPermissionResponse> => {
      if (!streaming || aborted || params.sessionId !== sessionId) {
        return { outcome: { outcome: 'cancelled' } }
      }
      return requestAntigravityPermission(params, input, transcript, permissions, () => streaming && !aborted)
    }
    currentPeer.configuration = await currentPeer.call(applyAntigravityApprovalMode(
      acp, sessionId, currentPeer.configuration, request.context.runtime.permissionMode,
    ))
    currentPeer.configuration = await currentPeer.call(applyAntigravityModel(acp, sessionId, currentPeer.configuration,
      request.context.runtime.model?.trim() || request.request.model?.trim(),
      request.context.runtime.intelligenceLevel))
    if (aborted) throw new Error('Antigravity turn cancelled.')
    streaming = true
    const activeSessionId = sessionId
    prompt = content => currentPeer.call(acp.prompt({ sessionId: activeSessionId, prompt: content }))
    latestPrompt = prompt(content)
    if (supportsSteering) sink.readyForSteer?.()
    let result: PromptResponse
    for (;;) {
      const current = latestPrompt
      try {
        result = await current
      } catch (error) {
        if (latestPrompt === current) throw error
        continue
      }
      if (latestPrompt !== current) continue
      if (!aborted && result.stopReason === 'end_turn') {
        const pending = background.wait()
        if (pending) await currentPeer.call(pending)
      }
      if (latestPrompt === current) break
    }
    streaming = false
    transcript.finish()
    db.prepare(`
      INSERT INTO antigravity_sessions (conversation_id, cwd, session_id, last_message_id)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(conversation_id, cwd) DO UPDATE SET
        session_id = excluded.session_id, last_message_id = excluded.last_message_id
    `).run(request.conversationId, cwd, sessionId, userMessageId)
    reusable = !aborted && result.stopReason !== 'cancelled'
    if (aborted || result.stopReason === 'cancelled') {
      sink.end({ ok: false, reason: 'aborted' })
    } else if (result.stopReason === 'max_tokens' || result.stopReason === 'max_turn_requests') {
      sink.end({ ok: false, reason: 'error', message: 'Antigravity reached its turn limit.' })
    } else if (result.stopReason === 'refusal') {
      sink.end({ ok: false, reason: 'error', message: 'Antigravity stopped without completing the request.' })
    } else {
      sink.end({ ok: true, reason: 'completed' })
    }
  } catch (error) {
    transcript.finish()
    if (aborted) {
      sink.end({ ok: false, reason: 'aborted' })
    } else {
      const detail = error instanceof RequestError
        ? (error.data as { error?: { message?: unknown } } | undefined)?.error?.message
        : undefined
      const reason = redactHarnessLogText(typeof detail === 'string'
        ? detail : acpRequestError(error)?.message ?? (error instanceof Error ? error.message : String(error)))
      let message = reason
      if (/authentication required|not authenticated|no credentials/i.test(reason)) {
        await options.onAuthRequired?.().catch(() => {})
        message = 'Sign in to Antigravity in Settings → Agents and try again.'
      }
      sink.end({ ok: false, reason: 'error', message })
    }
  } finally {
    if (cancellationTimer) clearTimeout(cancellationTimer)
    for (const reply of permissions.values()) reply()
    activeRuns.delete(requestId)
    background.interrupt()
    if (reusable && peer) parkAntigravitySession(key, peer, { chatId: input.chatId, request, cwd }, options.startAgentTurn)
    else await peer?.close().catch(() => {})
    releaseCheckout?.()
  }
}
