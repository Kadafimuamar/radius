import { logFirstTurnTiming } from '@main/lib/agent-runtime/first-turn-timing.ts'
import process from 'node:process'

import type {
  AgentHarnessProcessInitializeParams,
  AgentHarnessProcessInitializeResult,
  AgentHarnessProcessAppHtmlGenerateResult,
  AgentHarnessProcessAppHtmlCancelResult,
  AgentHarnessProcessMessage,
  AgentHarnessProcessModelsListResult,
  AgentHarnessProcessNotification,
  AgentHarnessProcessPermissionRespondParams,
  AgentHarnessProcessPermissionRespondResult,
  AgentHarnessProcessPlanRespondParams,
  AgentHarnessProcessPlanRespondResult,
  AgentHarnessProcessRequest,
  AgentHarnessProcessRequestMethod,
  AgentHarnessProcessRequestParamsByMethod,
  AgentHarnessProcessResponse,
  AgentHarnessProcessSettingsCancelParams,
  AgentHarnessProcessSettingsCancelResult,
  AgentHarnessProcessSettingsClearParams,
  AgentHarnessProcessSettingsExecuteParams,
  AgentHarnessProcessSettingsExecuteResult,
  AgentHarnessProcessSettingsStatusParams,
  AgentHarnessProcessSettingsStatusResult,
  AgentHarnessProcessSettingsSubmitParams,
  AgentHarnessProcessSettingsSubmitResult,
  AgentHarnessProcessTurnAbortParams,
  AgentHarnessProcessTurnStartParams,
  AgentHarnessProcessTurnSteerParams,
} from '@shared/agent-runtime/agent-harness-process-protocol'
import { writeJsonLineToWritable } from '@main/lib/encoding/safe-utf8'
import { redactHarnessLogText, redactHarnessLogValue } from '@main/lib/agent-runtime/harness-debug-log.ts'
import type { RuntimeAgentTurnSink, RuntimeManagedAgentExtension } from './types.ts'
import { appHtmlFailure, parseAppHtmlGenerateParams, parseAppHtmlOutput, parseAppHtmlRunId, parseAppHtmlPolicy, RuntimeAgentAppHtmlError } from './app-html.ts'
import { interceptTurn, stopReplayedTurn } from './turn-recording.ts'
import { replayNormalizerFactory } from './turn-replay-normalizers.ts'
import { createCodexRuntimeExtension } from '@main/extensions/agent-harnesses/codex/index.ts'
import { createCursorRuntimeExtension } from '@main/extensions/agent-harnesses/cursor/index.ts'
import { createClaudeCodeRuntimeExtension } from '@main/extensions/agent-harnesses/claude-code/index.ts'

type WorkerArgs = {
  provider: string
  extensionId: string
}

function parseArgs(argv: readonly string[]): WorkerArgs {
  const args: Record<string, string> = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) continue
    args[key] = value
    index += 1
  }
  return {
    provider: args.provider ?? '',
    extensionId: args['extension-id'] ?? '',
  }
}

const workerArgs = parseArgs(process.argv.slice(2))
const extension = createWorkerExtension(workerArgs)
const settingsActionControllers = new Map<string, AbortController>()
const appHtmlRuns = new Map<string, { controller: AbortController; settled: Promise<void>; outcomeKnown: boolean }>()
let appHtmlClosing = false
let appHtmlOnly = false
let appHtmlUnknownCleanup = false

function createWorkerExtension(args: WorkerArgs): RuntimeManagedAgentExtension {
  if (args.provider === 'codex-bridge' || args.extensionId === 'codex') {
    return createCodexRuntimeExtension()
  }
  if (args.provider === 'cursor' || args.extensionId === 'cursor') {
    return createCursorRuntimeExtension()
  }
  if (args.provider === 'claude-code' || args.extensionId === 'claude-code') {
    return createClaudeCodeRuntimeExtension()
  }
  throw new Error(`Unsupported bundled agent harness worker provider: ${args.provider || args.extensionId}`)
}

function send(message: AgentHarnessProcessResponse | AgentHarnessProcessNotification): void {
  writeJsonLineToWritable(process.stdout, message)
}

function sendResponse(id: string | number, result: unknown): void {
  send({ jsonrpc: '2.0', id, result: result === undefined ? null : result })
}

function sendError(id: string | number, message: string, code = -32000, data?: unknown): void {
  send({
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message: redactHarnessLogText(message),
      ...(data === undefined ? {} : { data: redactHarnessLogValue(data) }),
    },
  })
}

function notify(message: AgentHarnessProcessNotification): void {
  send(message)
}

function logHarnessTitleDebug(_stage: string, _detail: Record<string, unknown> = {}): void {
  // Intentionally disabled so conversation titles are not printed to worker stderr.
}

function applyScopedEnv<T>(
  env: Record<string, string | undefined> | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!env || Object.keys(env).length === 0) return run()
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return run().finally(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

async function handleInitialize(
  params: AgentHarnessProcessInitializeParams,
): Promise<AgentHarnessProcessInitializeResult> {
  // Purpose may only narrow this worker. A later initialize cannot turn it into chat.
  appHtmlOnly ||= params.purpose === 'app-html'
  if (params.provider !== extension.provider) {
    throw new Error(`Harness worker provider mismatch: expected ${extension.provider}, got ${params.provider}.`)
  }
  return {
    ok: true,
    extensionId: extension.id,
    provider: extension.provider,
    protocolVersion: 1,
    ...(extension.appHtml?.version === 1 ? { capabilities: { appHtml: { version: 1 as const, usageBudget: 'required' as const,
      ...(extension.appHtml.check ? { availabilityCheck: true as const } : {}),
      ...(extension.appHtml.subscriptionAuth ? { subscriptionAuth: true as const } : {}) } } } : {}),
  }
}

async function handleAppHtmlGenerate(params: unknown): Promise<AgentHarnessProcessAppHtmlGenerateResult> {
  try {
    const input = parseAppHtmlGenerateParams(params)
    if (appHtmlClosing || extension.appHtml?.version !== 1) {
      throw new RuntimeAgentAppHtmlError('CAPABILITY_UNAVAILABLE')
    }
    if (input.authentication && !extension.appHtml.subscriptionAuth) throw new RuntimeAgentAppHtmlError('CAPABILITY_UNAVAILABLE', 'WORKER_PROTOCOL_UNSUPPORTED')
    if (appHtmlRuns.has(input.runId) || appHtmlRuns.size >= 2) throw new RuntimeAgentAppHtmlError('RUN_CONFLICT')
    const controller = new AbortController()
    let settle: () => void = () => {}
    const settled = new Promise<void>((resolve) => { settle = resolve })
    const run = { controller, settled, outcomeKnown: true }
    appHtmlRuns.set(input.runId, run)
    try {
      // No applyScopedEnv, chat request/sink, skill roots, browser lease or permission UI.
      const output = await extension.appHtml.generate({ ...input, signal: controller.signal })
      if (controller.signal.aborted) throw new RuntimeAgentAppHtmlError('CANCELLED')
      return { ok: true, output: parseAppHtmlOutput(output) }
    } catch (error) {
      if (appHtmlFailure(error).error.code === 'EFFECT_UNKNOWN') {
        run.outcomeKnown = false
        appHtmlUnknownCleanup = true
        appHtmlClosing = true
      }
      throw error
    } finally {
      appHtmlRuns.delete(input.runId)
      settle()
    }
  } catch (error) {
    return appHtmlFailure(error)
  }
}

async function handleAppHtmlCancel(params: unknown): Promise<AgentHarnessProcessAppHtmlCancelResult> {
  if (!params || typeof params !== 'object' || Array.isArray(params) ||
      Object.keys(params).length !== 1 || !('runId' in params)) {
    throw new RuntimeAgentAppHtmlError('INVALID_REQUEST')
  }
  const run = appHtmlRuns.get(parseAppHtmlRunId(params.runId))
  if (!run) return { canceled: false }
  run.controller.abort()
  await run.settled
  if (!run.outcomeKnown) throw new RuntimeAgentAppHtmlError('EFFECT_UNKNOWN')
  return { canceled: true }
}

async function shutdownAppHtmlRuns(): Promise<void> {
  appHtmlClosing = true
  const runs = [...appHtmlRuns.values()]
  for (const run of runs) run.controller.abort()
  await Promise.all(runs.map((run) => run.settled))
  if (appHtmlUnknownCleanup) throw new RuntimeAgentAppHtmlError('EFFECT_UNKNOWN')
}

async function handleModelsList(
  params: AgentHarnessProcessRequestParamsByMethod['models/list'],
): Promise<AgentHarnessProcessModelsListResult> {
  if (params?.refresh && extension.models?.fetch) {
    return await extension.models.fetch(params)
  }
  return extension.models?.list(params ?? {}) ?? null
}

async function handleSettingsStatus(
  params: AgentHarnessProcessSettingsStatusParams | undefined,
): Promise<AgentHarnessProcessSettingsStatusResult> {
  if (extension.settings?.status) return await extension.settings.status(params ?? {})
  if (extension.auth) return await extension.auth.status(params ?? {})
  return null
}

async function handleSettingsSubmit(
  params: AgentHarnessProcessSettingsSubmitParams,
): Promise<AgentHarnessProcessSettingsSubmitResult> {
  if (extension.settings?.submit) return await extension.settings.submit(params)
  if (extension.auth?.saveApiKey && typeof params.values.apiKey === 'string') {
    return await extension.auth.saveApiKey({
      setupLaneId: params.setupLaneId,
      apiKey: params.values.apiKey,
    })
  }
  throw new Error(`Harness ${extension.id} does not support settings submission.`)
}

async function handleSettingsClear(params: AgentHarnessProcessSettingsClearParams): Promise<void> {
  if (extension.settings?.clear) {
    await extension.settings.clear(params)
    return
  }
  if (extension.auth?.clear) {
    await extension.auth.clear(params)
    return
  }
  throw new Error(`Harness ${extension.id} does not support clearing settings.`)
}

async function handleSettingsExecute(
  params: AgentHarnessProcessSettingsExecuteParams,
): Promise<AgentHarnessProcessSettingsExecuteResult> {
  if (!extension.settings?.execute) {
    throw new Error(`Harness ${extension.id} does not support settings actions.`)
  }
  const previousController = settingsActionControllers.get(params.operationId)
  previousController?.abort()
  const controller = new AbortController()
  settingsActionControllers.set(params.operationId, controller)
  try {
    return await extension.settings.execute({
      actionId: params.actionId,
      setupLaneId: params.setupLaneId,
      signal: controller.signal,
    })
  } finally {
    if (settingsActionControllers.get(params.operationId) === controller) {
      settingsActionControllers.delete(params.operationId)
    }
  }
}

function handleSettingsCancel(
  params: AgentHarnessProcessSettingsCancelParams,
): AgentHarnessProcessSettingsCancelResult {
  const controller = settingsActionControllers.get(params.operationId)
  if (!controller) return { canceled: false }
  controller.abort()
  return { canceled: true }
}

/** The sink of one turn: every call becomes a notification to the main process. */
function turnSink(params: AgentHarnessProcessTurnStartParams): RuntimeAgentTurnSink {
  return {
    readyForSteer: () => {
      notify({ jsonrpc: '2.0', method: 'turn/steer-ready', params: { requestId: params.requestId } })
    },
    emitEvent: (event, modelId) => {
      notify({
        jsonrpc: '2.0',
        method: 'events/legacy',
        params: {
          requestId: params.requestId,
          modelId,
          event,
        },
      })
    },
    emitCanonicalEvents: (events, modelId) => {
      notify({
        jsonrpc: '2.0',
        method: 'events/canonical',
        params: {
          requestId: params.requestId,
          modelId,
          events,
        },
      })
    },
    updateConversationTitle: (update) => {
      logHarnessTitleDebug('worker:title-notification-sent', {
        requestId: params.requestId,
        chatId: params.chatId,
        source: update.source ?? null,
        replacePolicy: update.replacePolicy ?? null,
        titleLength: update.title.length,
        titlePreview: update.title.slice(0, 80),
      })
      notify({
        jsonrpc: '2.0',
        method: 'conversation/title',
        params: {
          requestId: params.requestId,
          ...update,
        },
      })
    },
    authFallback: (message) => {
      notify({
        jsonrpc: '2.0',
        method: 'auth/fallback',
        params: {
          requestId: params.requestId,
          message: redactHarnessLogText(message),
        },
      })
    },
    end: (payload) => {
      notify({
        jsonrpc: '2.0',
        method: 'turn/end',
        params: {
          requestId: params.requestId,
          payload: redactHarnessLogValue(payload) as typeof payload,
        },
      })
    },
  }
}

function latestUserText(params: AgentHarnessProcessTurnStartParams): string {
  const messages = params.request.request.messages ?? []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const text = (message.parts ?? [])
      .map((part) => {
        const typed = part as { type?: unknown; text?: unknown } | null
        return typed?.type === 'text' && typeof typed.text === 'string' ? typed.text : ''
      })
      .join('\n')
      .trim()
    if (text) return text
  }
  return ''
}

function startTurn(params: AgentHarnessProcessTurnStartParams): void {
  logFirstTurnTiming('agent-harness-worker', 'turn-start-received', { requestId: params.requestId })
  // Evaluation builds can record this turn, or play a recorded one in place of
  // the provider (turn-recording.ts). Nothing downstream of the sink knows.
  const sink = interceptTurn({
    extension, chatId: params.chatId, requestId: params.requestId,
    modelId: params.request.context.runtime.model ?? null, userText: latestUserText(params),
    sink: turnSink(params), normalizerFactory: replayNormalizerFactory,
  })
  if (!sink) return
  void applyScopedEnv(params.secrets?.env, async () => {
    await extension.turn.start({
      requestId: params.requestId,
      chatId: params.chatId,
      cwd: params.cwd,
      request: params.request,
      runId: params.runId,
      secretValues: params.secretValues,
      browserHarnessControlLease: params.browserHarnessControlLease,
      browserHarnessRpc: params.browserHarnessRpc,
      radiusProductSkillPaths: params.radiusProductSkillPaths,
      radiusProductSkillPluginPaths: params.radiusProductSkillPluginPaths,
      sink,
    })
  }).catch((error) => {
    const message = redactHarnessLogText(error instanceof Error ? error.message : String(error))
    notify({
      jsonrpc: '2.0',
      method: 'turn/end',
      params: {
        requestId: params.requestId,
        payload: {
          ok: false,
          reason: 'error',
          message,
        },
      },
    })
  })
}

async function handleSteer(params: AgentHarnessProcessTurnSteerParams): Promise<void> {
  // Resolving without a steer implementation would report the message as
  // delivered and lose it. Reject so the chat turn service re-delivers the
  // message as the next turn.
  if (!extension.turn.steer) {
    throw new Error('Harness does not support steering the active turn.')
  }
  await extension.turn.steer(params)
}

async function handleAbort(params: AgentHarnessProcessTurnAbortParams): Promise<void> {
  // A turn replayed from a recording has no harness run to abort.
  if (stopReplayedTurn(params.requestId)) return
  await extension.turn.abort(params)
}

async function handlePlanRespond(
  params: AgentHarnessProcessPlanRespondParams,
): Promise<AgentHarnessProcessPlanRespondResult> {
  if (!extension.plan) {
    throw new Error(`Harness ${extension.id} does not support plan responses.`)
  }
  return await extension.plan.respond(params)
}

async function handlePermissionRespond(
  params: AgentHarnessProcessPermissionRespondParams,
): Promise<AgentHarnessProcessPermissionRespondResult> {
  if (extension.permissions) {
    return { handled: await extension.permissions.respond(params) }
  }
  // Permission waiters live in this worker alongside the harness runner. Older
  // bundled extensions do not expose a controller because main-process runs
  // historically resolved this router directly.
  const { resolvePermissionReply } = await import('../permission-router.ts')
  return { handled: resolvePermissionReply(params) }
}

async function handleRequest(message: AgentHarnessProcessRequest): Promise<void> {
  if (appHtmlOnly && !['initialize', 'app/html/check', 'app/html/generate', 'app/html/cancel', 'shutdown'].includes(message.method)) {
    sendError(message.id, 'This worker is reserved for restricted app generation.')
    return
  }
  const method = message.method as AgentHarnessProcessRequestMethod
  switch (method) {
    case 'initialize':
      sendResponse(message.id, await handleInitialize(message.params as AgentHarnessProcessInitializeParams))
      return
    case 'models/list':
      sendResponse(message.id, await handleModelsList(message.params as AgentHarnessProcessRequestParamsByMethod['models/list']))
      return
    case 'settings/status':
      sendResponse(message.id, await handleSettingsStatus(message.params as AgentHarnessProcessSettingsStatusParams | undefined))
      return
    case 'settings/submit':
      sendResponse(message.id, await handleSettingsSubmit(message.params as AgentHarnessProcessSettingsSubmitParams))
      return
    case 'settings/clear':
      await handleSettingsClear(message.params as AgentHarnessProcessSettingsClearParams)
      sendResponse(message.id, { ok: true })
      return
    case 'settings/execute':
      sendResponse(message.id, await handleSettingsExecute(message.params as AgentHarnessProcessSettingsExecuteParams))
      return
    case 'settings/cancel':
      sendResponse(message.id, handleSettingsCancel(message.params as AgentHarnessProcessSettingsCancelParams))
      return
    case 'app/html/check': {
      try {
        const budget = parseAppHtmlPolicy(message.params)
        if (appHtmlClosing || extension.appHtml?.version !== 1 || !extension.appHtml.check) throw new RuntimeAgentAppHtmlError('CAPABILITY_UNAVAILABLE', 'WORKER_PROTOCOL_UNSUPPORTED')
        if ('authentication' in budget && !extension.appHtml.subscriptionAuth) throw new RuntimeAgentAppHtmlError('CAPABILITY_UNAVAILABLE', 'WORKER_PROTOCOL_UNSUPPORTED')
        await extension.appHtml.check(budget)
        sendResponse(message.id, { ok: true })
      } catch (error) { sendResponse(message.id, appHtmlFailure(error)) }
      return
    }
    case 'app/html/generate':
      sendResponse(message.id, await handleAppHtmlGenerate(message.params))
      return
    case 'app/html/cancel':
      sendResponse(message.id, await handleAppHtmlCancel(message.params))
      return
    case 'turn/start':
      startTurn(message.params as AgentHarnessProcessTurnStartParams)
      sendResponse(message.id, { ok: true })
      return
    case 'turn/steer':
      await handleSteer(message.params as AgentHarnessProcessTurnSteerParams)
      sendResponse(message.id, { ok: true })
      return
    case 'turn/abort':
      await handleAbort(message.params as AgentHarnessProcessTurnAbortParams)
      sendResponse(message.id, { ok: true })
      return
    case 'permission/respond':
      sendResponse(
        message.id,
        await handlePermissionRespond(message.params as AgentHarnessProcessPermissionRespondParams),
      )
      return
    case 'plan/respond':
      sendResponse(
        message.id,
        await handlePlanRespond(message.params as AgentHarnessProcessPlanRespondParams),
      )
      return
    case 'shutdown':
      await shutdownAppHtmlRuns()
      sendResponse(message.id, { ok: true })
      process.exit(0)
      return
    default:
      sendError(message.id, `Unsupported harness process method: ${method}`, -32601)
  }
}

let stdinBuffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  stdinBuffer += chunk
  let newlineIndex = stdinBuffer.indexOf('\n')
  while (newlineIndex >= 0) {
    const line = stdinBuffer.slice(0, newlineIndex).trim()
    stdinBuffer = stdinBuffer.slice(newlineIndex + 1)
    if (line) {
      let message: AgentHarnessProcessMessage
      try {
        message = JSON.parse(line) as AgentHarnessProcessMessage
      } catch {
        continue
      }
      if ('id' in message && 'method' in message) {
        void handleRequest(message).catch((error) => {
          sendError(
            message.id,
            error instanceof Error ? error.message : String(error),
          )
        })
      }
    }
    newlineIndex = stdinBuffer.indexOf('\n')
  }
})

// Parent loss/termination must not orphan a restricted native generation process.
const exitAfterAppCleanup = () => {
  void shutdownAppHtmlRuns().then(() => process.exit(0), () => process.exit(1))
}
process.stdin.once('end', exitAfterAppCleanup)
process.once('SIGTERM', exitAfterAppCleanup)

notify({
  jsonrpc: '2.0',
  method: 'health',
  params: {
    state: 'ready',
    details: {
      extensionId: extension.id,
      provider: extension.provider,
    },
  },
})
