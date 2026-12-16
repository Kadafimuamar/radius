import { logFirstTurnTiming } from '@main/lib/agent-runtime/first-turn-timing.ts'
import { EventEmitter } from 'node:events'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { HarnessFailureDetails } from '@shared/chat/harness-failure'
import { readHarnessStderrLines } from '@main/lib/agent-runtime/extensions/harness-stderr-lines.ts'
import { isCodexSqliteInitializationFailure } from './app-server-failure.ts'
import { CodexSqliteStartupDiagnostics } from './sqlite-startup-diagnostics.ts'

import { startLocalCodexEgressProxy, type LocalCodexEgressProxy } from '@main/lib/cloud-agents/egress-env.ts'
import {
  ensureCodexAppServerCommand,
} from './binary.ts'
import { buildRemoteCodexCommand, CODEX_REMOTE_READY_MARKER, type CodexRemoteSpawn } from './remote-spawn.ts'

export type JsonRpcId = string | number

export interface CodexJsonRpcMessage {
  id?: JsonRpcId
  method?: string
  params?: unknown
  result?: unknown
  error?: {
    code?: number
    message?: string
    data?: unknown
  }
}

export interface CodexAppServerClientOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  command?: string
  startupRequestTimeoutMs?: number
  /**
   * Start the app-server on another Mac instead of this one. `cwd`, `env` and
   * `command` then do not apply: the process runs in the folder, with the
   * environment and from the pinned runtime of that Mac.
   */
  remote?: CodexRemoteSpawn
  /** How long another Mac has to say it is ready before the start is given up. */
  remoteReadyTimeoutMs?: number
}

export interface CodexAppServerRequestOptions {
  timeoutMs?: number
  /** Optional requests must not close a connection shared with a running turn. */
  closeOnTimeout?: boolean
}

export interface CodexAppServerClientEvents {
  notification: [message: CodexJsonRpcMessage]
  stderr: [line: string]
  exit: [code: number | null, signal: NodeJS.Signals | null, failure: HarnessFailureDetails]
  error: [error: Error]
}

type PendingRequest = {
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

type ServerRequestHandler = (params: unknown, message: CodexJsonRpcMessage) => Promise<unknown> | unknown

// Required startup calls have a connection-wide deadline. Optional callers of
// these same methods must select a request-only timeout explicitly.
const STARTUP_REQUEST_METHODS = new Set(['initialize', 'skills/extraRoots/set', 'thread/start', 'thread/resume'])
const STARTUP_REQUEST_TIMEOUT_MS = 120_000
// EOF often precedes the child's exit event. Preserve the exit code when it
// follows promptly, but do not hang if the child closes stdout and stays alive.
const STDOUT_CLOSE_GRACE_MS = 100
// The Mac was reached and checked moments before; a launcher that has not said
// it is ready by now is stuck (a stalled shell start-up file, a dead mount).
const REMOTE_READY_TIMEOUT_MS = 60_000

function errorFromRpc(message: string, error?: CodexJsonRpcMessage['error']): Error {
  const suffix = error?.message ? `: ${error.message}` : ''
  const result = new Error(`${message}${suffix}`)
  if (error?.code !== undefined) Reflect.set(result, 'code', error.code)
  if (error?.data !== undefined) Reflect.set(result, 'data', error.data)
  return result
}

export {
  codexVendorTriple,
  ensureCodexAppServerCommand,
  requireCodexAppServerCommand,
  resolveBundledCodexPath,
  resolveCodexAppServerCommand,
} from './binary.ts'

export class CodexAppServerClient extends EventEmitter<CodexAppServerClientEvents> {
  private readonly options: CodexAppServerClientOptions
  private child: ChildProcessWithoutNullStreams | null = null
  private nextId = 1
  private readonly pending = new Map<JsonRpcId, PendingRequest>()
  private readonly serverRequestHandlers = new Map<string, ServerRequestHandler>()
  private closed = false
  private initialized = false
  private pendingExit: Promise<void> | null = null
  private sqliteDiagnostics: CodexSqliteStartupDiagnostics | undefined
  private codexEgressProxy: LocalCodexEgressProxy | null = null
  private closeRequested = false
  /**
   * Settles when the process may be written to. At once on this Mac; on
   * another Mac only when the launcher there has said it is the Mac that was
   * added, and with an error if it ends without saying so.
   */
  private ready: Promise<void> = Promise.resolve()
  private failReady: ((error: Error) => void) | null = null

  constructor(options: CodexAppServerClientOptions = {}) {
    super()
    this.options = options
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('Codex app-server is closed.')
    if (this.child) return await this.ready
    const remote = this.options.remote
    const env = this.options.env ?? process.env
    const commandResolveStartedAt = Date.now()
    const command = remote ? null : this.options.command ?? await ensureCodexAppServerCommand()
    // Binary resolution can overlap cancellation or another request's startup.
    if (this.closed) throw new Error('Codex app-server is closed.')
    if (this.child) return await this.ready
    logFirstTurnTiming('codex-app-server', 'command-resolved', {
      ms: Date.now() - commandResolveStartedAt,
      explicitCommand: Boolean(this.options.command),
    })
    // Radius does not yet surface Codex's hosted image-generation item. Leaving the
    // stable-by-default tool enabled also makes Azure OpenAI reject every turn
    // unless an image deployment is supplied through its provider-specific
    // header, even for ordinary coding prompts.
    const codexEgressProxy = !remote ? await startLocalCodexEgressProxy(env) : null
    if (this.closed || this.child) {
      await codexEgressProxy?.close()
      if (this.closed) throw new Error('Codex app-server is closed.')
      return await this.ready
    }
    this.codexEgressProxy = codexEgressProxy
    const appServerArgs = [
      'app-server',
      '--stdio',
      '--disable',
      'image_generation',
      '--enable',
      'apply_patch_streaming_events',
      ...(codexEgressProxy ? codexEgressProxy.configArgs : []),
    ]
    const spawnEnv = codexEgressProxy ? { ...env, ...codexEgressProxy.env } : env
    const remoteCommand = remote ? buildRemoteCodexCommand(remote, appServerArgs) : null
    const child = remoteCommand
      ? spawn(remoteCommand.program, remoteCommand.args, { stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(command ?? '', appServerArgs, {
          cwd: this.options.cwd,
          env: spawnEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
    // What the other Mac said before it was ready is the reason when it never becomes ready.
    const remoteStartup: string[] = []
    let remoteReady = !remote
    let becomeReady: () => void = () => {}
    this.failReady = null
    this.ready = remote
      ? new Promise<void>((resolve, reject) => {
          becomeReady = resolve
          this.failReady = reject
        })
      : Promise.resolve()
    // Whoever is waiting to write hears a failure through its own await.
    this.ready.catch(() => {})
    this.child = child
    if (remote) {
      // No request deadline covers this wait: requests are only written once it is over.
      const readyTimer = setTimeout(() => {
        if (remoteReady) return
        const said = remoteStartup.at(-1)
        this.failTransport(new Error(`Codex could not start on ${remote.host.name}: it did not answer in time${said ? ` (${said})` : ''}.`))
      }, this.options.remoteReadyTimeoutMs ?? REMOTE_READY_TIMEOUT_MS)
      readyTimer.unref()
      void this.ready.then(() => clearTimeout(readyTimer), () => clearTimeout(readyTimer))
    }
    this.closed = false
    let stdoutCloseTimeout: NodeJS.Timeout | undefined
    this.initialized = false
    this.pendingExit = null
    this.closeRequested = false
    // The diagnostics read this Mac's process table and Codex home: they say nothing about a process elsewhere.
    this.sqliteDiagnostics = child.pid && !remote ? new CodexSqliteStartupDiagnostics(child.pid, env, this.options.cwd) : undefined
    const spawnedAt = Date.now()
    let exitedAt: number | undefined
    let resolveExitDrain!: () => void
    const exitDrained = new Promise<void>((resolve) => { resolveExitDrain = resolve })
    let sqliteInitializationFailed = false
    let exitReported = false
    let drainTimer: ReturnType<typeof setTimeout> | undefined
    const reportExit = async (code: number | null, signal: NodeJS.Signals | null) => {
      if (exitReported) return
      exitReported = true
      clearTimeout(stdoutCloseTimeout)
      if (drainTimer) clearTimeout(drainTimer)
      this.closed = true
      this.pendingExit = exitDrained
      // Keep a snapshot from the busy-wait window and one at failure. Collection
      // has its own 1.5s deadline and must never turn a native failure into a hang.
      const sqliteDiagnostics = sqliteInitializationFailed && !this.closeRequested
        ? await this.sqliteDiagnostics?.failure().catch(() => undefined)
        : undefined
      this.sqliteDiagnostics?.stop()
      const egressProxy = this.codexEgressProxy
      this.codexEgressProxy = null
      void egressProxy?.close()
      const failure: HarnessFailureDetails = {
        failureCode: sqliteInitializationFailed ? 'sqlite_state_init_failed' : 'app_server_exited',
        phase: this.initialized ? 'turn' : 'startup',
        exitCode: code,
        signal,
        processAgeMs: Math.max(0, (exitedAt ?? Date.now()) - spawnedAt),
        ...(sqliteInitializationFailed ? { sqliteCause: 'unknown' as const } : {}),
        ...(sqliteDiagnostics ? { sqliteDiagnostics } : {}),
      }
      const exited = new Error(`Codex app-server exited${code === null ? '' : ` with code ${code}`}${signal ? ` (${signal})` : ''}.`)
      if (remote && !remoteReady) {
        const said = remoteStartup.at(-1)
        this.failReady?.(new Error(said
          ? `Codex could not start on ${remote.host.name}: ${said}`
          : `Codex could not start on ${remote.host.name}: the connection ended${code === null ? '' : ` (${code})`}.`))
      }
      this.failAll(exited)
      this.emit('exit', code, signal, failure)
      resolveExitDrain()
    }
    logFirstTurnTiming('codex-app-server', 'spawned', { childPid: child.pid ?? null, rustLog: env.RUST_LOG ?? null })

    child.once('error', (error) => {
      this.sqliteDiagnostics?.stop()
      this.failReady?.(error)
      this.failTransport(error)
    })
    // Keep parsing final replies and stderr until close, with a bounded drain.
    child.once('exit', (code, signal) => {
      clearTimeout(stdoutCloseTimeout)
      exitedAt = Date.now()
      this.sqliteDiagnostics?.initialized()
      this.pendingExit = exitDrained
      // Exit can precede the final stderr line or turn/completed notification.
      // A descendant may retain the pipes, so never wait indefinitely for close.
      drainTimer = setTimeout(() => reportExit(code, signal), 1000)
      drainTimer.unref()
    })
    child.once('close', reportExit)

    // JSONL is framed by LF, not by Unicode text line boundaries. In particular,
    // U+2028/U+2029 are valid JSON string contents that readline can split apart.
    // setEncoding preserves UTF-8 characters spanning pipe chunks.
    let buffered = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (this.closed) return
      let start = 0
      for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
        const line = buffered + chunk.slice(start, end)
        buffered = ''
        this.handleLine(line)
        if (this.closed) return
        start = end + 1
      }
      buffered += chunk.slice(start)
    })
    child.stdout.once('end', () => {
      if (this.closed) return
      if (buffered.length > 0) {
        this.failTransport(new Error('Codex app-server protocol error: stdout ended with an incomplete JSONL message.'))
      } else if (!this.pendingExit) {
        stdoutCloseTimeout = setTimeout(() => {
          this.failTransport(new Error('Codex app-server stdout closed.'))
        }, STDOUT_CLOSE_GRACE_MS)
        stdoutCloseTimeout.unref()
      }
      buffered = ''
    })
    child.stdout.once('error', (error) => this.failTransport(error))
    child.stdin.once('error', (error) => this.failTransport(error))
    readHarnessStderrLines(child.stderr, (line) => {
      if (remote && !remoteReady) {
        if (line.trim() === CODEX_REMOTE_READY_MARKER) {
          remoteReady = true
          becomeReady()
          return
        }
        if (line.trim()) remoteStartup.push(line.trim())
      }
      if (isCodexSqliteInitializationFailure(line)) sqliteInitializationFailed = true
      this.emit('stderr', line)
    }, () => this.emit('stderr', 'Discarded oversized Codex app-server stderr line.'))
    await this.ready
  }

  async initialize(version = '0.1.0'): Promise<unknown> {
    await this.start()
    const result = await this.request('initialize', {
      clientInfo: {
        name: 'radius_pi_codex_bridge',
        title: 'Radius Codex Bridge',
        version,
      },
      capabilities: {
        experimentalApi: true,
      },
    })
    this.initialized = true
    this.notify('initialized', {})
    return result
  }

  onServerRequest(method: string, handler: ServerRequestHandler): void {
    this.serverRequestHandlers.set(method, handler)
  }

  /** Let an already-observed exit finish its bounded output drain before a catch settles the turn. */
  async waitForPendingExit(): Promise<void> {
    await this.pendingExit
  }

  async request<T = unknown>(method: string, params?: unknown, options: CodexAppServerRequestOptions = {}): Promise<T> {
    await this.start()
    if (this.closed || this.pendingExit) throw new Error('Codex app-server is closed.')
    const child = this.child
    if (!child || !child.stdin.writable) throw new Error('Codex app-server stdin is not writable.')
    const id = this.nextId++
    const message = params === undefined ? { id, method } : { id, method, params }
    const serialized = `${JSON.stringify(message)}\n`
    return new Promise<T>((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? (STARTUP_REQUEST_METHODS.has(method)
        ? this.options.startupRequestTimeoutMs ?? STARTUP_REQUEST_TIMEOUT_MS
        : undefined)
      const timeout = timeoutMs !== undefined
        ? setTimeout(() => {
          const error = new Error(`Codex app-server request ${method} timed out after ${timeoutMs} ms.`)
          if (options.closeOnTimeout === false) this.pending.get(id)?.reject(error)
          else this.failTransport(error)
        }, timeoutMs)
        : undefined
      timeout?.unref()
      const cleanup = () => {
        clearTimeout(timeout)
        this.pending.delete(id)
      }
      this.pending.set(id, {
        method,
        resolve: (value) => {
          cleanup()
          resolve(value as T)
        },
        reject: (error) => {
          cleanup()
          reject(error)
        },
      })
      try {
        child.stdin.write(serialized, (error) => {
          if (error) this.failTransport(error)
        })
      } catch (error) {
        this.failTransport(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  notify(method: string, params?: unknown): void {
    const child = this.child
    if (!child || !child.stdin.writable || this.closed) return
    const message = params === undefined ? { method } : { method, params }
    child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  respond(id: JsonRpcId, result: unknown): void {
    this.write({ id, result })
  }

  respondError(id: JsonRpcId, message: string, code = -32000, data?: unknown): void {
    this.write({ id, error: { code, message, ...(data === undefined ? {} : { data }) } })
  }

  close(error = new Error('Codex app-server is closed.')): void {
    this.closeRequested = true
    this.sqliteDiagnostics?.stop()
    const egressProxy = this.codexEgressProxy
    this.codexEgressProxy = null
    void egressProxy?.close()
    this.closed = true
    // A caller still waiting for another Mac to answer stops waiting.
    this.failReady?.(error)
    this.failAll(error)
    const child = this.child
    this.child = null
    if (!child) return
    child.stdin.destroy()
    if (!child.killed) child.kill()
  }

  private write(message: CodexJsonRpcMessage): void {
    const child = this.child
    if (!child || !child.stdin.writable || this.closed) return
    child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private handleLine(line: string): void {
    if (/^[\t\r ]*$/.test(line)) return
    let message: CodexJsonRpcMessage
    try {
      message = JSON.parse(line) as CodexJsonRpcMessage
    } catch {
      // Never log the frame or JSON.parse's error: both can expose chat contents.
      this.failTransport(new Error('Codex app-server protocol error: invalid JSON on stdout.'))
      return
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)
      || (message.id !== undefined && typeof message.id !== 'string' && typeof message.id !== 'number')
      || !(typeof message.method === 'string'
        || (message.id !== undefined && ('result' in message || 'error' in message)))) {
      this.failTransport(new Error('Codex app-server protocol error: invalid RPC message on stdout.'))
      return
    }

    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) pending.reject(errorFromRpc(`Codex request ${pending.method} failed`, message.error))
      else {
        if (pending.method === 'initialize') {
          this.initialized = true
          this.sqliteDiagnostics?.initialized()
        }
        pending.resolve(message.result)
      }
      return
    }

    if (message.id !== undefined && typeof message.method === 'string') {
      void this.handleServerRequest(message)
      return
    }

    this.emit('notification', message)
  }

  private async handleServerRequest(message: CodexJsonRpcMessage): Promise<void> {
    const id = message.id
    const method = message.method
    if (id === undefined || !method) return
    const handler = this.serverRequestHandlers.get(method)
    if (!handler) {
      this.respondError(id, `Unsupported Codex app-server request: ${method}`, -32601)
      return
    }
    try {
      const result = await handler(message.params, message)
      this.respond(id, result ?? {})
    } catch (error) {
      this.respondError(
        id,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(error)
    }
    this.pending.clear()
  }

  private failTransport(error: Error): void {
    if (this.closed) return
    this.close(error)
    // Request-only clients observe rejected promises; runners also subscribe to
    // errors between RPCs, while waiting for turn notifications.
    if (this.listenerCount('error') > 0) this.emit('error', error)
  }
}
