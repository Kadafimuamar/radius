import { firstTurnPhaseTimer } from '@main/lib/agent-runtime/first-turn-timing.ts'
import { parseHarnessDiagnosticLine } from '@main/lib/agent-runtime/harness-diagnostics.ts'
import { buildHarnessDiagnosticBreadcrumb } from '@main/lib/agent-runtime/harness-diagnostics-sentry.ts'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { resolveAgentRuntimeRoot } from '@main/lib/agent-runtime/binary-installer.ts'
import { MAX_HARNESS_STDERR_LINE_BYTES, readHarnessStderrLines } from './harness-stderr-lines.ts'

import type {
  AgentHarnessProcessInitializeResult,
  AgentHarnessProcessMessage,
  AgentHarnessProcessModelsListResult,
  AgentHarnessProcessNotification,
  AgentHarnessProcessPermissionRespondResult,
  AgentHarnessProcessPlanRespondResult,
  AgentHarnessProcessRequest,
  AgentHarnessProcessRequestMethod,
  AgentHarnessProcessRequestParamsByMethod,
  AgentHarnessProcessResponse,
  AgentHarnessProcessSettingsExecuteResult,
  AgentHarnessProcessSettingsStatusResult,
  AgentHarnessProcessSettingsSubmitResult,
  AgentHarnessProcessTurnStartParams,
} from '@shared/agent-runtime/agent-harness-process-protocol'
import type { BrowserShellChatEndPayload } from '@shared/chat/contracts'
import type { AgentEvent } from '@inspector/chat-core'
import type {
  AgentHarnessExtensionDescriptor,
  AgentHarnessExternalProcessActivation,
} from './plugin-types.ts'
import type {
  RuntimeAgentCanonicalEventInput,
  RuntimeAgentConversationTitleUpdate,
  RuntimeAgentSettingsExecuteInput,
  RuntimeAgentTurnSink,
} from './types.ts'
import { writeJsonLineToWritable } from '@main/lib/encoding/safe-utf8'
import {
  debugHarnessRuntime,
  redactHarnessLogText,
  redactHarnessLogValue,
  warnHarnessRuntime,
} from '@main/lib/agent-runtime/harness-debug-log.ts'

type PendingRpcRequest = {
  method: string
  resolve: (result: unknown) => void
  reject: (error: Error) => void
}

type PendingTurn = {
  sink: RuntimeAgentTurnSink
  resolve: () => void
  reject: (error: Error) => void
}

type ExternalAgentHarnessProcessManagerOptions = {
  descriptor: AgentHarnessExtensionDescriptor
  onProcessError?: (message: string) => void
}

type NodeRuntimeCommand = {
  command: string
  env: NodeJS.ProcessEnv
}

type RadiusHarnessHostEnv = {
  cliEnvironment?: NodeJS.ProcessEnv
  userDataPath?: string
}

export function createRadiusHarnessWorkerEnv(
  runtimeEnv: NodeJS.ProcessEnv,
  hostEnv: RadiusHarnessHostEnv = {},
  overrides: NodeJS.ProcessEnv = {},
  parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...parentEnv,
    ...runtimeEnv,
    ...overrides,
    ...hostEnv.cliEnvironment,
    ...(hostEnv.userDataPath ? { RADIUS_USER_DATA_PATH: hostEnv.userDataPath } : {}),
    // Startup provisioning runs in the parent. The worker's profile directory
    // may differ, so carry the parent's absolute runtime root independently.
    RADIUS_AGENT_RUNTIME_ROOT: resolveAgentRuntimeRoot(parentEnv),
  }
}

const READY_TIMEOUT_MS = 10_000
const RESTART_BACKOFF_MS = 750

/**
 * The worker entry is emitted next to the main bundle (`out/main`). When this
 * module itself is code-split (dev serves it from `out/main/chunks/`),
 * `__dirname` points one level too deep, so probe the parent directory too —
 * otherwise every external-process harness spawn crash-loops on
 * MODULE_NOT_FOUND.
 */
function resolveRadiusHarnessWorkerEntry(): string {
  const candidates = [
    path.join(__dirname, 'agent-harness-worker.js'),
    path.join(__dirname, '..', 'agent-harness-worker.js'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]
}

function rpcError(message: string, code = -32000, data?: unknown): Error {
  const error = new Error(redactHarnessLogText(message))
  Reflect.set(error, 'code', code)
  if (data !== undefined) Reflect.set(error, 'data', redactHarnessLogValue(data))
  return error
}

function settingsActionAbortError(): Error {
  const error = new Error('Harness settings action canceled.')
  error.name = 'AbortError'
  return error
}

async function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void,
): Promise<T> {
  if (!signal) return await promise
  if (signal.aborted) {
    onAbort?.()
    throw settingsActionAbortError()
  }

  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (callback: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', handleAbort)
      callback()
    }
    const handleAbort = () => {
      onAbort?.()
      finish(() => reject(settingsActionAbortError()))
    }
    signal.addEventListener('abort', handleAbort, { once: true })
    promise.then(
      (result) => finish(() => resolve(result)),
      (error) => finish(() => reject(error)),
    )
    if (signal.aborted) handleAbort()
  })
}

function logHarnessTitleDebug(stage: string, detail: Record<string, unknown> = {}): void {
  debugHarnessRuntime(`title:${stage}`, {
    atMs: Date.now(),
    ...detail,
  })
}

function substituteProcessToken(value: string, descriptor: AgentHarnessExtensionDescriptor): string {
  const extensionRoot = descriptor.extensionRoot ?? ''
  return value
    .replaceAll('${platform}', process.platform)
    .replaceAll('${arch}', process.arch)
    .replaceAll('${extensionRoot}', extensionRoot)
}

function platformActivation(
  descriptor: AgentHarnessExtensionDescriptor,
): { command?: string; args?: readonly string[] } {
  const entry = descriptor.manifest.platforms?.find((candidate) =>
    candidate.platform === process.platform && candidate.arch === process.arch
  )
  if (!entry) return {}
  return {
    command: entry.command,
    args: entry.args,
  }
}

function defaultRadiusHarnessWorkerArgs(descriptor: AgentHarnessExtensionDescriptor): string[] {
  return [
    '--provider',
    descriptor.manifest.runtime.provider,
    '--extension-id',
    descriptor.manifest.id,
  ]
}

function resolveExternalProcessCommand(
  descriptor: AgentHarnessExtensionDescriptor,
  activation: AgentHarnessExternalProcessActivation,
  runtime?: NodeRuntimeCommand,
  hostEnv: RadiusHarnessHostEnv = {},
): { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv } {
  const platform = platformActivation(descriptor)
  const rawCommand = platform.command ?? activation.command
  const rawArgs = platform.args ?? activation.args ?? []
  const extensionRoot = descriptor.extensionRoot
  const cwd = activation.cwd
    ? substituteProcessToken(activation.cwd, descriptor)
    : extensionRoot ?? process.cwd()
  const baseEnv: NodeJS.ProcessEnv = {
    FORCE_COLOR: '0',
    NO_COLOR: '1',
  }
  for (const name of activation.envAllowlist ?? []) {
    if (process.env[name] !== undefined) baseEnv[name] = process.env[name]
  }

  if (rawCommand === 'radius-agent-harness-worker') {
    if (!runtime) {
      throw new Error('Radius bundled harness worker requires a Node runtime command.')
    }
    const workerArgs = rawArgs.length > 0
      ? rawArgs.map((arg) => substituteProcessToken(arg, descriptor))
      : defaultRadiusHarnessWorkerArgs(descriptor)
    return {
      command: runtime.command,
      args: [
        resolveRadiusHarnessWorkerEntry(),
        ...workerArgs,
      ],
      cwd,
      env: createRadiusHarnessWorkerEnv(runtime.env, hostEnv, baseEnv),
    }
  }

  const command = substituteProcessToken(rawCommand, descriptor)
  const resolvedCommand = extensionRoot && !path.isAbsolute(command)
    ? path.join(extensionRoot, command)
    : command
  return {
    command: resolvedCommand,
    args: rawArgs.map((arg) => substituteProcessToken(arg, descriptor)),
    cwd,
    env: {
      ...baseEnv,
    },
  }
}

export class ExternalAgentHarnessProcessManager {
  private readonly descriptor: AgentHarnessExtensionDescriptor
  private readonly onProcessError?: (message: string) => void
  private child: ChildProcessWithoutNullStreams | null = null
  private stdoutBuffer = ''
  private nextRpcId = 1
  private nextSettingsOperationId = 1
  private initializePromise: Promise<void> | null = null
  private restartAfter = 0
  private readonly pendingRpc = new Map<string | number, PendingRpcRequest>()
  private readonly pendingTurns = new Map<string, PendingTurn>()

  constructor(options: ExternalAgentHarnessProcessManagerOptions) {
    this.descriptor = options.descriptor
    this.onProcessError = options.onProcessError
  }

  async initialize(): Promise<void> {
    if (this.child && !this.child.killed && !this.initializePromise) return
    if (this.initializePromise) return this.initializePromise
    this.initializePromise = this.startAndInitialize().finally(() => {
      this.initializePromise = null
    })
    return this.initializePromise
  }

  async listModels(
    input: AgentHarnessProcessRequestParamsByMethod['models/list'] = {},
  ): Promise<AgentHarnessProcessModelsListResult> {
    await this.initialize()
    return await this.request<AgentHarnessProcessModelsListResult>('models/list', input)
  }

  async getSettingsStatus(
    input: AgentHarnessProcessRequestParamsByMethod['settings/status'] = {},
  ): Promise<AgentHarnessProcessSettingsStatusResult> {
    await this.initialize()
    return await this.request<AgentHarnessProcessSettingsStatusResult>('settings/status', input)
  }

  async submitSettings(
    input: AgentHarnessProcessRequestParamsByMethod['settings/submit'],
  ): Promise<AgentHarnessProcessSettingsSubmitResult> {
    await this.initialize()
    return await this.request<AgentHarnessProcessSettingsSubmitResult>('settings/submit', input)
  }

  async clearSettings(
    input: AgentHarnessProcessRequestParamsByMethod['settings/clear'],
  ): Promise<void> {
    await this.initialize()
    await this.request('settings/clear', input)
  }

  async executeSettingsAction(
    input: RuntimeAgentSettingsExecuteInput,
  ): Promise<AgentHarnessProcessSettingsExecuteResult> {
    const { signal, actionId, setupLaneId } = input
    await awaitWithAbort(this.initialize(), signal)
    if (signal?.aborted) throw settingsActionAbortError()

    const operationId = `settings-${this.nextSettingsOperationId++}`
    const execute = this.request<AgentHarnessProcessSettingsExecuteResult>('settings/execute', {
      operationId,
      actionId,
      setupLaneId,
    })
    return await awaitWithAbort(execute, signal, () => {
      void this.request('settings/cancel', { operationId }).catch(() => {})
    })
  }

  async startTurn(
    params: AgentHarnessProcessTurnStartParams,
    sink: RuntimeAgentTurnSink,
  ): Promise<void> {
    await this.initialize()
    return await new Promise<void>((resolve, reject) => {
      this.pendingTurns.set(params.requestId, { sink, resolve, reject })
      this.request('turn/start', params)
        .catch((error) => {
          this.pendingTurns.delete(params.requestId)
          reject(error instanceof Error ? error : new Error(String(error)))
        })
    })
  }

  async steerTurn(params: AgentHarnessProcessRequestParamsByMethod['turn/steer']): Promise<void> {
    await this.initialize()
    await this.request('turn/steer', params)
  }

  async abortTurn(params: AgentHarnessProcessRequestParamsByMethod['turn/abort']): Promise<void> {
    if (!this.child || this.child.killed) return
    await this.request('turn/abort', params).catch(() => {})
  }

  async respondToPlan(
    params: AgentHarnessProcessRequestParamsByMethod['plan/respond'],
  ): Promise<AgentHarnessProcessPlanRespondResult> {
    await this.initialize()
    return await this.request<AgentHarnessProcessPlanRespondResult>('plan/respond', params)
  }

  async respondToPermission(
    params: AgentHarnessProcessRequestParamsByMethod['permission/respond'],
  ): Promise<boolean> {
    await this.initialize()
    const result = await this.request<AgentHarnessProcessPermissionRespondResult>(
      'permission/respond',
      params,
    )
    return result.handled === true
  }

  async shutdown(): Promise<void> {
    if (!this.child || this.child.killed) return
    await this.request('shutdown', undefined).catch(() => {})
    this.kill()
  }

  kill(): void {
    const child = this.child
    this.child = null
    if (!child) return
    child.stdin.destroy()
    if (!child.killed) child.kill()
  }

  private async startAndInitialize(): Promise<void> {
    const activation = this.descriptor.manifest.activation
    if (activation?.type !== 'external-process') {
      throw new Error(`Harness ${this.descriptor.manifest.id} does not declare external-process activation.`)
    }
    const now = Date.now()
    if (now < this.restartAfter) {
      await new Promise((resolve) => setTimeout(resolve, this.restartAfter - now))
    }
    const mark = firstTurnPhaseTimer('external-harness', { extensionId: this.descriptor.manifest.id })
    const platform = platformActivation(this.descriptor)
    const rawCommand = platform.command ?? activation.command
    let runtime: NodeRuntimeCommand | undefined
    let hostEnv: RadiusHarnessHostEnv = {}
    if (rawCommand === 'radius-agent-harness-worker') {
      const [{ getHarnessNodeRuntimeCommand }, { radiusCliEnvironment }] = await Promise.all([
        import('@main/lib/agent-runtime/node-runtime'),
        import('@main/features/cli/radius-cli-paths'),
      ])
      runtime = getHarnessNodeRuntimeCommand()
      const electron = await import('electron')
      const app = electron.app
      hostEnv = {
        cliEnvironment: radiusCliEnvironment(process.env.PATH ?? ''),
      }
      if (app) {
        if (!app.isReady()) await app.whenReady()
        hostEnv.userDataPath = app.getPath('userData')
      }
    }
    const command = resolveExternalProcessCommand(this.descriptor, activation, runtime, hostEnv)
    mark('command-resolved')
    debugHarnessRuntime('external-harness:spawn', {
      extensionId: this.descriptor.manifest.id,
      provider: this.descriptor.manifest.runtime.provider,
      command: command.command,
      args: command.args,
      cwd: command.cwd,
      packageSource: this.descriptor.packageSource ?? this.descriptor.trustLevel,
    })

    const child = spawn(command.command, command.args, {
      cwd: command.cwd,
      env: command.env,
      stdio: 'pipe',
      windowsHide: true,
    })
    this.child = child
    this.stdoutBuffer = ''
    mark('spawned', { childPid: child.pid ?? null })

    child.stdout.on('data', (chunk) => {
      this.handleStdout(chunk.toString('utf8'))
    })
    // Buffer complete UTF-8 lines before redaction, dropping oversized lines
    // without ever logging their potentially sensitive prefixes or suffixes.
    readHarnessStderrLines(child.stderr, (line) => {
      if (!line.trim()) return
      // Structured diagnostics (provider stream health, bridge phases) become
      // Sentry breadcrumbs so a stalled-turn event carries them; everything
      // else is logged as before.
      const diagnostic = parseHarnessDiagnosticLine(line)
      if (!diagnostic) {
        console.warn(`[agent-harness:${this.descriptor.manifest.id}] stderr:`, redactHarnessLogText(line))
        return
      }
      // Debug-level diagnostics (one per SSE event) are breadcrumbs only.
      if (diagnostic.level !== 'debug') console.info(`[agent-harness:${this.descriptor.manifest.id}] diagnostic`, diagnostic.category, redactHarnessLogText(diagnostic.message))
      // Dynamic import: the Sentry runtime pulls in electron, which the
      // node-side tests of this manager do not provide (same pattern as the
      // process-health adapter below).
      void import('@main/lib/observability/sentry-runtime')
        .then(({ withSentryMain }) => {
          withSentryMain((Sentry) => {
            if (diagnostic.level === 'warning' || diagnostic.level === 'error') {
              Sentry.logger[diagnostic.level === 'warning' ? 'warn' : 'error']('agent.operational_warning', {
                component: diagnostic.source, stage: diagnostic.category, requestId: diagnostic.requestId, extensionId: this.descriptor.manifest.id,
              })
            }
            Sentry.addBreadcrumb(buildHarnessDiagnosticBreadcrumb(diagnostic, this.descriptor.manifest.id))
          })
        })
        .catch(() => {})
    }, () => {
      console.warn(`[agent-harness:${this.descriptor.manifest.id}] stderr:`, `Discarded stderr line exceeding ${MAX_HARNESS_STDERR_LINE_BYTES} bytes.`)
    })
    child.once('error', (error) => {
      this.handleTerminated(error instanceof Error ? error : new Error(String(error)))
    })
    child.once('exit', (code, signal) => {
      const exitDescription = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`
      if (signal !== null || (code !== null && code !== 0)) {
        void import('@main/lib/observability/process-health-sentry-adapter')
          .then(({ captureProcessHealthDiagnostic }) => {
            captureProcessHealthDiagnostic({
              kind: 'agent-host-exited-abnormally',
              processName: 'agent-host',
              message: `External agent harness ${this.descriptor.manifest.id} exited abnormally with ${exitDescription}.`,
              extra: { code, signal, provider: this.descriptor.manifest.runtime.provider },
            })
          })
          .catch(() => {})
      }
      this.handleTerminated(new Error(`External agent harness ${this.descriptor.manifest.id} exited with ${exitDescription}.`))
    })

    const timeout = setTimeout(() => {
      this.handleTerminated(new Error(`Timed out waiting for harness ${this.descriptor.manifest.id} to initialize.`))
    }, READY_TIMEOUT_MS)
    try {
      await this.request<AgentHarnessProcessInitializeResult>('initialize', {
        extensionId: this.descriptor.manifest.id,
        provider: this.descriptor.manifest.runtime.provider,
        clientInfo: {
          name: 'radius-browser',
          version: '1',
        },
      })
      mark('initialized')
    } finally {
      clearTimeout(timeout)
    }
  }

  private request<Result, Method extends AgentHarnessProcessRequestMethod = AgentHarnessProcessRequestMethod>(
    method: Method,
    params: AgentHarnessProcessRequestParamsByMethod[Method],
  ): Promise<Result> {
    const child = this.child
    if (!child || child.killed || !child.stdin.writable) {
      return Promise.reject(new Error(`External agent harness ${this.descriptor.manifest.id} is not running.`))
    }
    const id = this.nextRpcId++
    const message: AgentHarnessProcessRequest<Method> = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params === undefined ? {} : { params }),
    }
    return new Promise<Result>((resolve, reject) => {
      this.pendingRpc.set(id, {
        method,
        resolve: (result) => resolve(result as Result),
        reject,
      })
      try {
        writeJsonLineToWritable(child.stdin, message)
      } catch (error) {
        this.pendingRpc.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private handleStdout(text: string): void {
    this.stdoutBuffer += text
    let newlineIndex = this.stdoutBuffer.indexOf('\n')
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1)
      if (line) this.handleLine(line)
      newlineIndex = this.stdoutBuffer.indexOf('\n')
    }
  }

  private handleLine(line: string): void {
    let message: AgentHarnessProcessMessage
    try {
      message = JSON.parse(line) as AgentHarnessProcessMessage
    } catch {
      console.warn(`[agent-harness:${this.descriptor.manifest.id}] stdout:`, redactHarnessLogText(line))
      return
    }

    if ('id' in message && ('result' in message || 'error' in message || !('method' in message))) {
      this.handleResponse(message)
      return
    }
    if ('method' in message && !('id' in message)) {
      this.handleNotification(message)
    }
  }

  private handleResponse(message: AgentHarnessProcessResponse): void {
    const pending = this.pendingRpc.get(message.id)
    if (!pending) return
    this.pendingRpc.delete(message.id)
    if (message.error) {
      pending.reject(rpcError(message.error.message, message.error.code, message.error.data))
      return
    }
    pending.resolve(message.result)
  }

  private handleNotification(message: AgentHarnessProcessNotification): void {
    switch (message.method) {
      case 'turn/steer-ready': {
        this.pendingTurns.get(message.params.requestId)?.sink.readyForSteer?.()
        return
      }
      case 'events/legacy': {
        const pending = this.pendingTurns.get(message.params.requestId)
        pending?.sink.emitEvent(message.params.event as AgentEvent, message.params.modelId)
        return
      }
      case 'events/canonical': {
        const pending = this.pendingTurns.get(message.params.requestId)
        pending?.sink.emitCanonicalEvents?.(
          message.params.events as RuntimeAgentCanonicalEventInput[],
          message.params.modelId,
        )
        return
      }
      case 'conversation/title': {
        const pending = this.pendingTurns.get(message.params.requestId)
        const { requestId: _requestId, ...update } = message.params
        logHarnessTitleDebug('external-manager:title-notification-received', {
          extensionId: this.descriptor.manifest.id,
          provider: this.descriptor.manifest.runtime.provider,
          requestId: message.params.requestId,
          hasPendingTurn: Boolean(pending),
          source: update.source ?? null,
          replacePolicy: update.replacePolicy ?? null,
          titleLength: update.title.length,
          titlePreview: update.title.slice(0, 80),
        })
        pending?.sink.updateConversationTitle?.(update as RuntimeAgentConversationTitleUpdate)
        return
      }
      case 'auth/fallback': {
        const pending = this.pendingTurns.get(message.params.requestId)
        pending?.sink.authFallback(message.params.message)
        return
      }
      case 'turn/end': {
        const pending = this.pendingTurns.get(message.params.requestId)
        if (!pending) return
        this.pendingTurns.delete(message.params.requestId)
        pending.sink.end(message.params.payload as BrowserShellChatEndPayload)
        pending.resolve()
        return
      }
      case 'log': {
        const details = message.params.details ?? {}
        if (message.params.level === 'error') {
          warnHarnessRuntime(`external-harness:${this.descriptor.manifest.id}:${message.params.message}`, details)
        } else {
          debugHarnessRuntime(`external-harness:${this.descriptor.manifest.id}:${message.params.message}`, details)
        }
        return
      }
      case 'health':
        debugHarnessRuntime('external-harness:health', {
          extensionId: this.descriptor.manifest.id,
          provider: this.descriptor.manifest.runtime.provider,
          ...message.params,
        })
        return
    }
  }

  private handleTerminated(error: Error): void {
    const message = redactHarnessLogText(error.message)
    this.onProcessError?.(message)
    this.restartAfter = Date.now() + RESTART_BACKOFF_MS
    this.child = null
    for (const [id, pending] of this.pendingRpc) {
      this.pendingRpc.delete(id)
      pending.reject(error)
    }
    for (const [requestId, pending] of this.pendingTurns) {
      this.pendingTurns.delete(requestId)
      pending.sink.end({
        ok: false,
        reason: 'error',
        message,
      })
      pending.reject(error)
    }
  }
}
