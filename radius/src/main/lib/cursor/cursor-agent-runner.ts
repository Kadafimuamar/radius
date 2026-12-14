import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

import type {
  LocalAgentStore,
  ModelSelection,
  Run,
  SDKMessage,
  SDKAgent,
  SDKCustomTool,
  SDKImage,
  SDKUserMessage,
} from '@cursor/sdk'
import type {
  ChatAttachment,
  ChatMessagePart,
  MentionContextDescriptor,
} from '@inspector/contracts'
import type {
  BrowserShellChatEndPayload,
  BrowserShellChatMode,
  BrowserShellChatStartRequest,
  BrowserShellPermissionMode,
} from '@shared/chat/contracts'
import type {
  RadiusAgentHostBrowserHarnessControlLease,
  RadiusAgentHostBrowserHarnessRpcConfig,
} from '@shared/agent-runtime/agent-host-contracts'
import { CURSOR_AGENT_DEFAULT_RUNTIME_MODEL_ID, cursorModelFromRuntimeModel } from '@shared/cursor/cursor-agent-runtime'
import type { RuntimeAgentCanonicalEventInput } from '@main/lib/agent-runtime/extensions/types.ts'
import { toRadiusBrowserHarnessContext } from '@main/lib/agent-runtime/browser-harness-context.ts'
import { createRadiusBrowserToolDefinitions } from '@main/lib/browser-use/definitions.ts'
import {
  debugHarnessRuntime,
  redactHarnessLogText,
  warnHarnessRuntime,
} from '@main/lib/agent-runtime/harness-debug-log.ts'
import {
  normalizeChatAttachmentForProvider,
  sourceTextPartForNormalizedImage,
} from '@main/lib/chat/image-normalization.ts'
import {
  buildAttachedFilesPromptBlock,
  prepareFileAttachmentsForAgent,
} from '@main/lib/chat/file-attachment-processing.ts'
import {
  classifyChatAttachmentKind,
  isImageAttachmentKind,
} from '@shared/chat/attachment-kinds'
import { safeBuildTabContextBlock, withFullTabContext } from '@main/lib/content-fetch/tab-context-prompt.ts'
import { buildSelectedSkillPrompt } from '@main/lib/skills/selected-skill-context.ts'
import { getCursorAgentThreadStore } from './thread-map.ts'
import { cursorCustomToolsFromDefinitions } from './dynamic-tools.ts'
import { CursorCanonicalEventNormalizer } from './cursor-canonical-events.ts'
import { resolveCursorApiKey } from './user-config.ts'

export interface CursorAgentChatSink {
  emitCanonicalEvents?(events: RuntimeAgentCanonicalEventInput[], modelId: string): void
  end(payload: BrowserShellChatEndPayload): void
}

interface RunOptions {
  requestId: string
  chatId: string
  cwd: string
  request: BrowserShellChatStartRequest
  runId?: string
  environment?: Record<string, string>
  secretValues?: Record<string, string>
  sink: CursorAgentChatSink
  browserHarnessControlLease?: RadiusAgentHostBrowserHarnessControlLease
  browserHarnessRpc?: RadiusAgentHostBrowserHarnessRpcConfig
}

interface ActiveCursorRun {
  requestId: string
  agent?: SDKAgent
  run?: Run
  aborted: boolean
  sink: CursorAgentChatSink
  modelId: string
  normalizer: CursorCanonicalEventNormalizer
}

const activeRuns = new Map<string, ActiveCursorRun>()
let localStorePromise: Promise<LocalAgentStore> | null = null

function emitCanonicalEvents(
  sink: CursorAgentChatSink,
  events: RuntimeAgentCanonicalEventInput[],
  modelId: string,
): void {
  if (events.length === 0) return
  debugHarnessRuntime('cursor-agent:emit-canonical-events', {
    modelId,
    eventCount: events.length,
    kinds: [...new Set(events.map((event) => event.kind))].slice(0, 8),
  })
  sink.emitCanonicalEvents?.(events, modelId)
}

function shouldNormalizeCursorStreamMessage(message: SDKMessage): boolean {
  switch (message.type) {
    case 'assistant':
    case 'thinking':
    case 'tool_call':
    case 'usage':
      return false
    default:
      return true
  }
}

function textFromParts(parts: unknown): string {
  if (!Array.isArray(parts)) return ''
  return parts
    .filter(
      (part): part is Extract<ChatMessagePart, { type: 'text'; text: string }> =>
        Boolean(part) &&
        typeof part === 'object' &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string',
    )
    .map((part) => part.text)
    .join('\n')
}

function extractCurrentUserText(request: BrowserShellChatStartRequest): string {
  const messages = request.request.messages ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'user') continue
    const text = textFromParts(message.parts).trim()
    if (text) return text
  }
  return ''
}

function collectCurrentTurnAttachments(request: BrowserShellChatStartRequest): ChatAttachment[] {
  const requestWithAttachments = request.request as {
    attachments?: unknown
    imageAttachments?: unknown
  }
  const attachments = Array.isArray(requestWithAttachments.attachments)
    ? requestWithAttachments.attachments.filter((attachment): attachment is ChatAttachment =>
      Boolean(attachment) &&
      typeof attachment === 'object' &&
      typeof (attachment as ChatAttachment).originalName === 'string',
    )
    : []
  const imageAttachments = Array.isArray(requestWithAttachments.imageAttachments)
    ? requestWithAttachments.imageAttachments.filter((attachment): attachment is ChatAttachment =>
      Boolean(attachment) &&
      typeof attachment === 'object' &&
      typeof (attachment as ChatAttachment).originalName === 'string',
    )
    : []

  const seen = new Set<string>()
  const result: ChatAttachment[] = []
  for (const attachment of [...attachments, ...imageAttachments]) {
    const key = attachment.id
      ?? attachment.materializedPath
      ?? attachment.absolutePath
      ?? `${attachment.originalName}:${attachment.size ?? ''}:${attachment.createdAt ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(attachment)
  }
  return result
}

function mentionName(label: string | undefined, path: string): string {
  return label?.trim() || basename(path) || path
}

function appendMentionLine(
  parts: string[],
  seen: Set<string>,
  kind: 'file' | 'skill',
  name: string,
  path: string | null,
): void {
  if (!path) return
  const key = `${kind}\0${path}`
  if (seen.has(key)) return
  seen.add(key)
  parts.push(`- ${kind === 'skill' ? 'Skill' : 'File'}: ${name} (${path})`)
}

function appendMentionContextLines(
  parts: string[],
  seen: Set<string>,
  mentionContexts: readonly MentionContextDescriptor[] | undefined,
): void {
  for (const mention of mentionContexts ?? []) {
    const path = typeof mention.path === 'string' && mention.path.trim() ? mention.path.trim() : null
    const kind = mention.kind ?? 'file'
    if (kind === 'skill') {
      continue
    }
    if (kind === 'file') {
      appendMentionLine(parts, seen, 'file', mentionName(mention.label, path ?? mention.label ?? 'file'), path)
    }
  }
}

async function appendAttachmentInput(
  args: {
    textParts: string[]
    images: SDKImage[]
    seenMentions: Set<string>
    request: BrowserShellChatStartRequest
  },
): Promise<void> {
  const fileAttachments: ChatAttachment[] = []
  const imageAttachments: ChatAttachment[] = []
  for (const attachment of collectCurrentTurnAttachments(args.request)) {
    const kind = classifyChatAttachmentKind({
      originalName: attachment.originalName,
      mimeType: attachment.mimeType,
      attachmentKind: attachment.attachmentKind,
    })
    if (isImageAttachmentKind(kind, attachment.mimeType)) imageAttachments.push(attachment)
    else fileAttachments.push(attachment)
  }

  const preparedFiles = await prepareFileAttachmentsForAgent(fileAttachments)
  for (const file of preparedFiles.files) {
    const path = file.filePath
    appendMentionLine(
      args.textParts,
      args.seenMentions,
      'file',
      mentionName(file.attachment.originalName, path ?? file.attachment.originalName),
      path ?? null,
    )
  }
  const pastedTextPreviews = preparedFiles.files.filter((file) =>
    file.attachment.source === 'paste'
    && file.attachment.attachmentKind === 'text'
    && Boolean(file.extraction?.text),
  )
  const attachedFilesPrompt = buildAttachedFilesPromptBlock(pastedTextPreviews)
  if (attachedFilesPrompt) args.textParts.push(attachedFilesPrompt)

  for (const attachment of imageAttachments) {
    const normalized = await normalizeChatAttachmentForProvider(attachment)
    if (normalized?.image) {
      args.images.push({
        data: normalized.image.base64Data,
        mimeType: normalized.image.mimeType,
      })
      const sourceText = sourceTextPartForNormalizedImage(normalized.image)
      if (sourceText) args.textParts.push(sourceText)
      continue
    }
  }
}

export async function buildCursorUserMessage(
  request: BrowserShellChatStartRequest,
): Promise<SDKUserMessage> {
  const textParts = [extractCurrentUserText(request)].filter((part) => part.trim())
  const images: SDKImage[] = []
  const seenMentions = new Set<string>()
  const selectedSkillPrompt = await buildSelectedSkillPrompt(request.request.mentionContexts)
  if (selectedSkillPrompt) textParts.push(selectedSkillPrompt)
  appendMentionContextLines(textParts, seenMentions, request.request.mentionContexts)
  await appendAttachmentInput({ textParts, images, seenMentions, request })
  const tabContext = safeBuildTabContextBlock(request)
  if (tabContext) textParts.push(tabContext)
  const text = textParts.join('\n\n').trim()
  return {
    text: text || (images.length > 0 ? 'Use the attached image input.' : ''),
    ...(images.length > 0 ? { images } : {}),
  }
}

function cursorMode(chatMode: BrowserShellChatMode | undefined): 'agent' | 'plan' {
  return chatMode === 'plan' ? 'plan' : 'agent'
}

/**
 * `autoReview: true` flips the SDK's local approval mode to the
 * classifier-backed allowlist, which rejects unclassified shell commands —
 * the only tool-gating mechanism the headless SDK exposes. Radius's
 * auto-approve/bypass modes promise unattended execution, so they must run
 * unrestricted (same mapping codex uses for its `never` approval policy).
 */
export function cursorAutoReview(mode: BrowserShellPermissionMode | undefined): boolean {
  return mode !== 'auto-approve' && mode !== 'bypass'
}

function cursorAgentStorePath(): string {
  const userDataPath = process.env.RADIUS_USER_DATA_PATH?.trim()
  return join(userDataPath || join(homedir(), '.radius'), 'cursor-agent-store')
}

async function getCursorLocalStore(): Promise<LocalAgentStore> {
  localStorePromise ??= (async () => {
    const { Cursor, JsonlLocalAgentStore } = await import('@cursor/sdk')
    const storePath = cursorAgentStorePath()
    debugHarnessRuntime('cursor-agent:configure-local-store', {
      storePath,
    })
    const store = new JsonlLocalAgentStore(storePath)
    Cursor.configure({ local: { store } })
    return store
  })()
  return localStorePromise
}

async function createOrResumeCursorAgent(args: {
  apiKey: string
  cwd: string
  request: BrowserShellChatStartRequest
  model: ModelSelection
  customTools: Record<string, SDKCustomTool>
  mode: 'agent' | 'plan'
  store: LocalAgentStore
}): Promise<{ agent: SDKAgent; resumed: boolean }> {
  const { Agent } = await import('@cursor/sdk')
  const threadStore = getCursorAgentThreadStore()
  const existingAgentId = threadStore.getCursorAgentId(args.request.conversationId)
  const commonOptions = {
    apiKey: args.apiKey,
    model: args.model,
    mode: args.mode,
    local: {
      cwd: args.cwd,
      autoReview: cursorAutoReview(args.request.context.runtime.permissionMode),
      store: args.store,
      customTools: args.customTools,
      enableAgentRetries: true,
    },
  }

  if (existingAgentId) {
    try {
      debugHarnessRuntime('cursor-agent:resume-agent-attempt', {
        conversationId: args.request.conversationId,
        existingAgentId,
        cwd: args.cwd,
        model: args.model.id,
        mode: args.mode,
        autoReview: commonOptions.local.autoReview,
        toolCount: Object.keys(args.customTools).length,
      })
      const agent = await Agent.resume(existingAgentId, commonOptions)
      debugHarnessRuntime('cursor-agent:resume-agent-success', {
        conversationId: args.request.conversationId,
        agentId: agent.agentId,
      })
      return { agent, resumed: true }
    } catch (error) {
      warnHarnessRuntime('cursor-agent:resume-agent-failed-create-new', {
        conversationId: args.request.conversationId,
        existingAgentId,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  debugHarnessRuntime('cursor-agent:create-agent-attempt', {
    conversationId: args.request.conversationId,
    cwd: args.cwd,
    model: args.model.id,
    mode: args.mode,
    autoReview: commonOptions.local.autoReview,
    toolCount: Object.keys(args.customTools).length,
  })
  const agent = await Agent.create({
    ...commonOptions,
    agentId: `radius-cursor-${randomUUID()}`,
    name: args.request.chatTitle?.trim() || 'Radius Cursor Agent',
  })
  threadStore.setCursorAgentId(args.request.conversationId, agent.agentId)
  debugHarnessRuntime('cursor-agent:create-agent-success', {
    conversationId: args.request.conversationId,
    agentId: agent.agentId,
  })
  return { agent, resumed: false }
}

export async function runCursorAgentChat(opts: RunOptions): Promise<void> {
  const {
    requestId,
    cwd,
    request,
    runId = `cursor-run-${randomUUID()}`,
    sink,
  } = opts
  const startedAt = Date.now()
  const modelId = request.context.runtime.model?.trim() || request.request.model?.trim() || CURSOR_AGENT_DEFAULT_RUNTIME_MODEL_ID
  const normalizer = new CursorCanonicalEventNormalizer(runId, requestId)
  const active: ActiveCursorRun = {
    requestId,
    aborted: false,
    sink,
    modelId,
    normalizer,
  }
  activeRuns.set(requestId, active)
  debugHarnessRuntime('cursor-agent:run-start', {
    requestId,
    chatId: opts.chatId,
    conversationId: request.conversationId,
    runId,
    cwd,
    provider: request.context.runtime.provider,
    modelId,
    chatMode: request.context.runtime.chatMode ?? 'agent',
    runtimeRevision: request.context.runtime.revision ?? null,
  })

  let finished = false
  const finish = (payload: BrowserShellChatEndPayload): void => {
    if (finished) return
    finished = true
    sink.end({
      ...payload,
      ...(payload.message ? { message: redactHarnessLogText(payload.message) } : {}),
      durationMs: payload.durationMs ?? Math.max(0, Date.now() - startedAt),
    })
  }

  try {
    const resolvedAuth = await resolveCursorApiKey(opts.secretValues, {
      ...process.env,
      ...(opts.environment ?? {}),
    })
    if (!resolvedAuth) {
      const message = 'Save a Cursor API key in Settings > Agents to use the Cursor harness.'
      warnHarnessRuntime('cursor-agent:auth-missing', {
        requestId,
        conversationId: request.conversationId,
      })
      emitCanonicalEvents(sink, [normalizer.turnErrorFromMessage(message, { __adapter: 'cursor', requestId })], modelId)
      finish({ ok: false, reason: 'error', message })
      return
    }
    debugHarnessRuntime('cursor-agent:auth-resolved', {
      requestId,
      conversationId: request.conversationId,
      credentialSource: resolvedAuth.credentialSource,
    })

    const userMessage = await buildCursorUserMessage(request)
    debugHarnessRuntime('cursor-agent:user-message-built', {
      requestId,
      conversationId: request.conversationId,
      textLength: userMessage.text.length,
      imageCount: userMessage.images?.length ?? 0,
    })
    if (!userMessage.text.trim() && !userMessage.images?.length) {
      warnHarnessRuntime('cursor-agent:user-message-empty', {
        requestId,
        conversationId: request.conversationId,
      })
      finish({
        ok: false,
        reason: 'error',
        message: 'Cannot start an empty Cursor Agent turn.',
      })
      return
    }

    const browserHarness = toRadiusBrowserHarnessContext(request, opts.browserHarnessControlLease)
    // Runs in the external agent-harness worker: execute browser tools over RPC.
    const toolDefinitions = createRadiusBrowserToolDefinitions(browserHarness, { rpc: opts.browserHarnessRpc })
    const planMode = request.context.runtime.chatMode === 'plan'
    const customTools = cursorCustomToolsFromDefinitions(toolDefinitions, { planMode })
    debugHarnessRuntime('cursor-agent:tools-built', {
      requestId,
      conversationId: request.conversationId,
      planMode,
      toolCount: toolDefinitions.length,
      toolNames: toolDefinitions.map((tool) => tool.name).slice(0, 20),
    })
    const store = await getCursorLocalStore()
    const mode = cursorMode(request.context.runtime.chatMode)
    const model: ModelSelection = {
      id: cursorModelFromRuntimeModel(modelId),
    }
    const { agent, resumed } = await createOrResumeCursorAgent({
      apiKey: resolvedAuth.apiKey,
      cwd,
      request,
      model,
      customTools,
      mode,
      store,
    })
    active.agent = agent
    // A new agent has none of the conversation's earlier messages.
    if (!resumed) userMessage.text = withFullTabContext(userMessage.text, request)
    if (active.aborted) {
      debugHarnessRuntime('cursor-agent:aborted-before-send', {
        requestId,
        conversationId: request.conversationId,
      })
      finish({ ok: false, reason: 'aborted' })
      return
    }

    debugHarnessRuntime('cursor-agent:send-start', {
      requestId,
      conversationId: request.conversationId,
      agentId: agent.agentId,
      model: model.id,
      mode,
      textLength: userMessage.text.length,
      imageCount: userMessage.images?.length ?? 0,
      customToolCount: Object.keys(customTools).length,
    })
    const run = await agent.send(userMessage, {
      model,
      mode,
      local: {
        customTools,
      },
      onDelta: ({ update }) => {
        const events = normalizer.normalizeInteractionUpdate(update)
        debugHarnessRuntime('cursor-agent:delta', {
          requestId,
          conversationId: request.conversationId,
          eventCount: events.length,
        })
        emitCanonicalEvents(sink, events, modelId)
      },
    })
    active.run = run
    debugHarnessRuntime('cursor-agent:send-created-run', {
      requestId,
      conversationId: request.conversationId,
      supportsStream: run.supports('stream'),
    })

    let streamError: unknown
    const streamPromise = (async () => {
      if (!run.supports('stream')) return
      for await (const message of run.stream()) {
        if (!shouldNormalizeCursorStreamMessage(message)) {
          debugHarnessRuntime('cursor-agent:stream-message-skipped', {
            requestId,
            conversationId: request.conversationId,
            type: message.type,
          })
          continue
        }
        const events = normalizer.normalizeStreamMessage(message)
        debugHarnessRuntime('cursor-agent:stream-message', {
          requestId,
          conversationId: request.conversationId,
          eventCount: events.length,
        })
        emitCanonicalEvents(sink, events, modelId)
      }
    })().catch((error) => {
      streamError = error
    })
    const result = await run.wait()
    debugHarnessRuntime('cursor-agent:wait-result', {
      requestId,
      conversationId: request.conversationId,
      status: result.status,
      aborted: active.aborted,
    })
    await streamPromise
    if (streamError && !active.aborted) throw streamError

    if (result.status === 'finished') {
      finish({ ok: true, reason: 'completed' })
      return
    }
    finish({
      ok: false,
      reason: active.aborted || result.status === 'cancelled' ? 'aborted' : 'error',
      message: active.aborted || result.status === 'cancelled' ? undefined : result.result,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    warnHarnessRuntime('cursor-agent:run-error', {
      requestId,
      conversationId: request.conversationId,
      aborted: active.aborted,
      message,
    })
    if (!active.aborted) {
      emitCanonicalEvents(sink, [normalizer.turnErrorFromMessage(message, {
        __adapter: 'cursor',
        requestId,
        error: { message },
      })], modelId)
    }
    finish({
      ok: false,
      reason: active.aborted ? 'aborted' : 'error',
      message: active.aborted ? undefined : message,
    })
  } finally {
    activeRuns.delete(requestId)
    try {
      active.agent?.close()
    } catch {
      // Cursor agent cleanup is best-effort after the Radius turn is already closed.
    }
    debugHarnessRuntime('cursor-agent:run-cleanup', {
      requestId,
      conversationId: request.conversationId,
      finished,
    })
  }
}

export function abortCursorAgentRun(requestId: string): void {
  const active = activeRuns.get(requestId)
  if (!active) return
  debugHarnessRuntime('cursor-agent:abort', {
    requestId,
    modelId: active.modelId,
  })
  active.aborted = true
  void active.run?.cancel().catch(() => {})
  try {
    active.agent?.close()
  } catch {
    // Best-effort abort cleanup.
  }
}

export function steerCursorAgentRun(requestId: string): void {
  // Cursor Agent has no steer API. Per the turn.steer contract, throw instead
  // of pretending delivery — the chat turn service re-delivers the message as
  // the next turn once this run finishes.
  const active = activeRuns.get(requestId)
  debugHarnessRuntime('cursor-agent:steer-unsupported', {
    requestId,
    modelId: active?.modelId ?? null,
  })
  throw new Error('Cursor Agent does not support steering an active run.')
}
