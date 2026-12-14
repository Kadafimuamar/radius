import { firstTurnPhaseTimer, logFirstTurnTiming } from '@main/lib/agent-runtime/first-turn-timing.ts'
import { classifyCodexAppServerLogLine, emitHarnessDiagnostic, isCodexTracingSpanNoise } from '@main/lib/agent-runtime/harness-diagnostics.ts'
import { describeCodexAppServerFailure } from './app-server-failure.ts'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'

import type {
  AgentQuestion,
  AgentPermissionDecisionOption,
} from '@inspector/chat-core'
import type {
  ChatAttachment,
  ChatMessagePart,
  MentionContextDescriptor,
} from '@inspector/contracts'
import type {
  BrowserShellChatEndPayload,
  BrowserShellChatStartRequest,
} from '@shared/chat/contracts'
import type {
  RuntimeAgentCanonicalEventInput,
  RuntimeAgentConversationTitleUpdate,
} from '@main/lib/agent-runtime/extensions/types.ts'
import type {
  RadiusAgentHostBrowserHarnessControlLease,
  RadiusAgentHostBrowserHarnessRpcConfig,
  RadiusAgentHostImage,
} from '@shared/agent-runtime/agent-host-contracts'
import {
  codexModelFromRuntimeModel,
  codexUsesNativeConfigurationDefaults,
} from '@shared/codex/codex-bridge-runtime'
import { normalizeChatAttachmentForProvider } from '@main/lib/chat/image-normalization.ts'
import { safeBuildTabContextBlock, withFullTabContext } from '@main/lib/content-fetch/tab-context-prompt.ts'
import {
  buildAttachedFilesPromptBlock,
  prepareFileAttachmentsForAgent,
} from '@main/lib/chat/file-attachment-processing.ts'
import { toRadiusBrowserHarnessContext } from '@main/lib/agent-runtime/browser-harness-context.ts'
import { browserHarnessRpcRequest } from '@main/lib/browser-use/rpc.ts'
import {
  classifyChatAttachmentKind,
  isImageAttachmentKind,
} from '@shared/chat/attachment-kinds'
import {
  awaitPermissionDecision,
  cancelPermissionsForRequest,
  type PermissionDecisionId,
} from '@main/lib/agent-runtime/permission-router'
import {
  agentQuestionAnswerKey,
  buildQuestionPermissionRequest,
  mapQuestionReply,
  QUESTION_PROMPT_DECISIONS,
} from '@main/lib/agent-runtime/user-questions.ts'
import { createCodexRuntimeConfiguration } from './codex-runtime-extension.ts'
import { prepareCodexRemote } from './remote-runtime.ts'
import type { CodexRemoteSpawn } from './remote-spawn.ts'
import {
  arrivedLocation,
  carryCodexThread,
  createCodexWorkspaceTool,
  describeCodexPlace,
  moveScheduledMessage,
  otherMacsEnabled,
  resolveCodexMove,
  rolloutPathOnHost,
  type CodexPlace,
} from './remote-move.ts'
import { codexWorkspaceMoveRow } from './codex-canonical-events.ts'
import { findRemoteHost, isCloudMacsAvailable, listRemoteHosts, type RemoteHost } from '@main/lib/remote-macs/host.ts'
import { syncWorkerCloudHostBridge } from '@main/lib/remote-macs/worker-cloud-bridge.ts'
import { LOCAL_MACHINE_NAME } from '@main/lib/remote-macs/workspace-tool.ts'
import { remoteProjectOf } from '@main/lib/remote-macs/remote-project.ts'
import { captureCodexPrompt } from './prompt-capture.ts'
import { getRadiusSkillsDir } from '@main/lib/skills/skills-service.ts'
import { RADIUS_BROWSER_USE_SKILL_ID } from '@main/lib/browser-use/skill-reference.ts'
import { notifyCloudHostConversationChanged } from '@main/lib/remote-macs/host.ts'
import { getCodexBridgeThreadStore, type CodexContextRecoveryReason, type CodexThreadLocation } from './thread-map.ts'
import { CodexSubagentTracker } from './subagent-tracker.ts'
import { SubagentStore } from '../chat/subagent-store.ts'

import { classifyCodexFailure, CODEX_RECOVERY_NOTICE, CODEX_IMAGE_RECOVERY_NOTICE, codexContextRecoveryReason, readCodexRecoveryHistory, readCodexStagedRecoveryHistory, recoveryHistoryInput } from './thread-recovery.ts'
import {
  CodexAppServerClient,
  type CodexJsonRpcMessage,
} from './app-server-client.ts'
import {
  codexDynamicToolsFromDefinitions,
  createCodexBrowserToolDefinitions,
  handleCodexDynamicToolCall,
  type CodexDynamicToolCallParams,
} from './dynamic-tools.ts'
import {
  codexConfiguredDefaultsForOtherMac,
  prepareCodexAppServerNativeConfig,
  registerCodexBridgeNativeConfigHandlers,
  resolveCodexBridgeNativeConfigForRequest,
  type CodexBridgeResolvedNativeConfig,
} from './native-config.ts'
import { CODEX_PLAN_MODE_DYNAMIC_TOOLS, createCodexApiKeyWebSearchToolDefinition } from './web-search-tool.ts'
import { CodexCanonicalEventNormalizer } from './codex-canonical-events.ts'
import { recordNormalizer } from '@main/lib/agent-runtime/extensions/turn-recording.ts'
import { CODEX_MCP_ELICITATION_METHOD, handleCodexMcpApprovalRequest } from './mcp-approvals.ts'
import {
  debugHarnessRuntime,
  redactHarnessLogText,
  warnHarnessRuntime,
} from '@main/lib/agent-runtime/harness-debug-log.ts'

// Codex app-server stderr carries the provider SSE stream at trace level as
// "SSE event: {json}". Only its type/size are logged unless raw logging is
// requested for a debugging session (INSPECTOR_CODEX_SSE_RAW_LOG=1).
const CODEX_SSE_EVENT_MARKER = 'SSE event: '
const CODEX_SSE_RAW_LOG = process.env.INSPECTOR_CODEX_SSE_RAW_LOG === '1'

export interface CodexBridgeChatSink {
  readyForSteer?(): void
  emitCanonicalEvents?(events: RuntimeAgentCanonicalEventInput[], modelId: string): void
  updateConversationTitle?(update: RuntimeAgentConversationTitleUpdate): void
  end(payload: BrowserShellChatEndPayload): void
  authFallback(message: string): void
}

interface RunOptions {
  requestId: string
  chatId: string
  cwd: string
  request: BrowserShellChatStartRequest
  runId?: string
  environment?: Record<string, string>
  secretValues?: Record<string, string>
  sink: CodexBridgeChatSink
  browserHarnessControlLease?: RadiusAgentHostBrowserHarnessControlLease
  browserHarnessRpc?: RadiusAgentHostBrowserHarnessRpcConfig
  radiusProductSkillPaths?: string[]
}

/** What a run that continues a turn after a move is given by the run that moved it. */
interface ContinuationOptions {
  /** A message id of its own: the turn's first run used the request's. */
  clientUserMessageId: string
  /** Called once Codex has the thread again where it went. */
  afterThreadReady: () => void
  /** Called before the turn ends when Codex never got the thread there. */
  endedBeforeArrival: (payload: BrowserShellChatEndPayload) => void
  /** The stop record of the run that moved the thread, held until this run has a process to stop. */
  handoff: { aborted: boolean }
}

/** A move the model asked for and Radius checked: it happens when the model's turn ends. */
interface PendingCodexMove {
  to: CodexPlace
  /** The other Mac's home folder, for placing the history file there. */
  home?: string
  toolCallId: string
  args: Record<string, unknown>
}

interface ActiveCodexRun {
  requestId: string
  client: CodexAppServerClient
  threadId?: string
  /** The thread's history file where it runs now. */
  rolloutPath?: string
  turnId?: string
  pendingMove?: PendingCodexMove
  aborted: boolean
  /** Aborted when the run is stopped or ends; cancels in-flight dynamic tool calls. */
  toolCalls: AbortController
}

interface CodexThreadResponse {
  thread?: { id?: string; name?: string | null; preview?: string | null; path?: string | null }
  model?: string
}

interface CodexTurnResponse {
  turn?: { id?: string; status?: string }
}

export interface PreparedCodexTurnInput {
  input: Array<Record<string, unknown>>
  extraWorkspaceRoots: string[]
}

const CODEX_PERMISSION_DECISIONS: AgentPermissionDecisionOption[] = [
  { id: 'allow_once', label: 'Allow once' },
  { id: 'allow_always', label: 'Always allow' },
  { id: 'deny', label: 'Deny' },
]

const CODEX_THREAD_TITLE_READ_TIMEOUT_MS = 1_000

const activeRuns = new Map<string, ActiveCodexRun>()
/** Turns still getting another Mac ready: there is no process to stop yet, so a stop is noted here. */
const startingRuns = new Map<string, { aborted: boolean }>()

/** Said when a conversation's history would have to be rebuilt while it runs on another Mac. */
export const CODEX_REMOTE_RECOVERY_MESSAGE
  = 'This Codex conversation needs its history rebuilt from files Radius keeps on this Mac, which cannot be done while it runs on another Mac.'

export function codexSkillExtraRoots(skillPaths: readonly string[] = []): string[] {
  return [...new Set(skillPaths.map((skillPath) => resolve(dirname(skillPath))))]
}

function logCodexTitleDebug(stage: string, detail: Record<string, unknown> = {}): void {
  debugHarnessRuntime(`codex:title:${stage}`, {
    atMs: Date.now(),
    ...detail,
  })
}

function emitCanonicalEvents(
  sink: CodexBridgeChatSink,
  events: RuntimeAgentCanonicalEventInput[],
  modelId: string,
): void {
  if (events.length === 0) return
  sink.emitCanonicalEvents?.(events, modelId)
}

function recordFromUnknown(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function browserTargetFromContextTab(
  tab: NonNullable<ReturnType<typeof toRadiusBrowserHarnessContext>['currentBrowserTab']> | undefined,
): Record<string, unknown> | undefined {
  return tab
    ? {
        browserTabId: tab.tabId,
        url: tab.url,
        title: tab.title,
        ...(tab.favicon ? { favicon: tab.favicon } : {}),
      }
    : undefined
}

async function resolveInitialBrowserTarget(
  browserHarness: ReturnType<typeof toRadiusBrowserHarnessContext>,
  endpoint: RadiusAgentHostBrowserHarnessRpcConfig | undefined,
): Promise<Record<string, unknown> | undefined> {
  const fallback = browserTargetFromContextTab(browserHarness.currentBrowserTab)
  if (!endpoint) return fallback
  try {
    const response = recordFromUnknown(await browserHarnessRpcRequest(
      endpoint,
      'browser_active_target',
      {},
      browserHarness,
      1_000,
    ))
    return recordFromUnknown(response?.target) ?? fallback
  } catch {
    return fallback
  }
}

function stringFromUnknown(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function emitConversationTitleUpdate(
  sink: CodexBridgeChatSink,
  update: RuntimeAgentConversationTitleUpdate,
): void {
  if (!update.title.trim()) return
  logCodexTitleDebug('codex:title-update-emitted-to-sink', {
    source: update.source ?? null,
    replacePolicy: update.replacePolicy ?? null,
    titleLength: update.title.length,
    titlePreview: update.title.slice(0, 80),
    hasSinkConsumer: Boolean(sink.updateConversationTitle),
  })
  sink.updateConversationTitle?.(update)
}

function emitCodexThreadTitleFromThread(
  sink: CodexBridgeChatSink,
  thread: CodexThreadResponse['thread'] | undefined,
  raw?: unknown,
): void {
  const name = stringFromUnknown(thread?.name)
  if (name) {
    logCodexTitleDebug('codex:thread-title-from-thread-name', {
      titleLength: name.length,
      titlePreview: name.slice(0, 80),
      hasPreview: Boolean(stringFromUnknown(thread?.preview)),
    })
    emitConversationTitleUpdate(sink, {
      title: name,
      source: 'harness-native',
      replacePolicy: 'if-not-user',
      raw,
    })
    return
  }

  const preview = stringFromUnknown(thread?.preview)
  if (preview) {
    logCodexTitleDebug('codex:thread-preview-ignored-for-title', {
      titleLength: preview.length,
      titlePreview: preview.slice(0, 80),
      reason: 'codex-preview-is-list-display-not-thread-name',
    })
  }
}

function codexThreadNameFromNotification(message: CodexJsonRpcMessage): string | null {
  const params = recordFromUnknown(message.params)
  if (!params) return null
  return stringFromUnknown(params.threadName) ??
    stringFromUnknown(params.thread_name) ??
    stringFromUnknown(recordFromUnknown(params.thread)?.name)
}

async function emitCodexThreadTitleFromRead(
  client: CodexAppServerClient,
  threadId: string,
  sink: CodexBridgeChatSink,
): Promise<void> {
  try {
    let timeout: NodeJS.Timeout | undefined
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => {
        reject(new Error('Timed out reading Codex thread title.'))
      }, CODEX_THREAD_TITLE_READ_TIMEOUT_MS)
      timeout.unref?.()
    })
    const readPromise = client.request<CodexThreadResponse>('thread/read', {
      threadId,
      includeTurns: false,
    })
    readPromise.catch(() => {})
    logCodexTitleDebug('codex:thread-title-read-start', {
      threadId,
      timeoutMs: CODEX_THREAD_TITLE_READ_TIMEOUT_MS,
    })
    const response = await Promise.race([readPromise, timeoutPromise]).finally(() => {
      if (timeout) clearTimeout(timeout)
    })
    logCodexTitleDebug('codex:thread-title-read-success', {
      threadId,
      hasName: Boolean(stringFromUnknown(response.thread?.name)),
      hasPreview: Boolean(stringFromUnknown(response.thread?.preview)),
    })
    emitCodexThreadTitleFromThread(sink, response.thread, response)
  } catch (error) {
    logCodexTitleDebug('codex:thread-title-read-failed', {
      threadId,
      message: error instanceof Error ? error.message : String(error),
    })
    warnHarnessRuntime('codex:thread-title-read-failed', {
      failureStage: 'thread-read',
      error,
    })
  }
}

function userInputFromTextAndImages(
  text: string,
  images: readonly RadiusAgentHostImage[] = [],
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = []
  if (text.trim()) input.push({ type: 'text', text, text_elements: [] })
  for (const image of images) {
    if (!image.data || !image.mimeType) continue
    input.push({
      type: 'image',
      url: `data:${image.mimeType};base64,${image.data}`,
    })
  }
  return input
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

function addMentionInput(
  input: Array<Record<string, unknown>>,
  seen: Set<string>,
  type: 'skill',
  name: string,
  path: string | null,
): void {
  if (!path) return
  const key = `${type}\0${path}`
  if (seen.has(key)) return
  seen.add(key)
  input.push({ type, name, path })
}

function addFileReference(
  references: string[],
  seen: Set<string>,
  name: string,
  path: string | null,
): void {
  if (!path) return
  const key = `file\0${path}`
  if (seen.has(key)) return
  seen.add(key)
  references.push(`- ${path} (${name})`)
}

function addWorkspaceRoot(roots: string[], filePath: string): void {
  const root = dirname(filePath).trim()
  if (!root || roots.includes(root)) return
  roots.push(root)
}

function appendMentionContextInputs(
  input: Array<Record<string, unknown>>,
  seen: Set<string>,
  fileReferences: string[],
  extraWorkspaceRoots: string[],
  mentionContexts: readonly MentionContextDescriptor[] | undefined,
): void {
  for (const mention of mentionContexts ?? []) {
    const path = typeof mention.path === 'string' && mention.path.trim() ? mention.path.trim() : null
    const kind = mention.kind ?? 'file'
    if (kind === 'skill') {
      if (path) addWorkspaceRoot(extraWorkspaceRoots, path)
      addMentionInput(input, seen, 'skill', mentionName(mention.label, path ?? mention.label ?? 'skill'), path)
      continue
    }
    if (kind === 'file') {
      addFileReference(fileReferences, seen, mentionName(mention.label, path ?? mention.label ?? 'file'), path)
    }
  }
}

async function appendAttachmentInputs(
  input: Array<Record<string, unknown>>,
  seen: Set<string>,
  fileReferences: string[],
  request: BrowserShellChatStartRequest,
): Promise<string[]> {
  const attachments = collectCurrentTurnAttachments(request)
  const fileAttachments: ChatAttachment[] = []
  const imageAttachments: ChatAttachment[] = []
  const extraWorkspaceRoots: string[] = []

  for (const attachment of attachments) {
    const kind = classifyChatAttachmentKind({
      originalName: attachment.originalName,
      mimeType: attachment.mimeType,
      attachmentKind: attachment.attachmentKind,
    })
    if (!isImageAttachmentKind(kind, attachment.mimeType)) {
      fileAttachments.push(attachment)
      continue
    }
    imageAttachments.push(attachment)
  }

  const preparedFiles = await prepareFileAttachmentsForAgent(fileAttachments)
  const pastedTextPreviews = preparedFiles.files.filter((file) =>
    file.attachment.source === 'paste' &&
    file.attachment.attachmentKind === 'text' &&
    Boolean(file.extraction?.text),
  )
  const attachedFilesPrompt = buildAttachedFilesPromptBlock(pastedTextPreviews)
  if (attachedFilesPrompt) {
    input.push({ type: 'text', text: attachedFilesPrompt, text_elements: [] })
  }

  for (const file of preparedFiles.files) {
    if (!file.filePath) continue
    addWorkspaceRoot(extraWorkspaceRoots, file.filePath)
    addFileReference(
      fileReferences,
      seen,
      mentionName(file.attachment.originalName, file.filePath),
      file.filePath,
    )
  }

  for (const attachment of imageAttachments) {
    const normalized = await normalizeChatAttachmentForProvider(attachment)
    if (normalized?.image) {
      input.push({ type: 'image', url: normalized.image.dataUrl })
    }
  }

  return extraWorkspaceRoots
}

export async function buildCodexTurnInput(args: {
  request: BrowserShellChatStartRequest
}): Promise<PreparedCodexTurnInput> {
  const input = userInputFromTextAndImages(extractCurrentUserText(args.request))
  const seenMentions = new Set<string>()
  const fileReferences: string[] = []
  const extraWorkspaceRoots: string[] = []
  appendMentionContextInputs(
    input,
    seenMentions,
    fileReferences,
    extraWorkspaceRoots,
    args.request.request.mentionContexts,
  )
  const attachmentRoots = await appendAttachmentInputs(input, seenMentions, fileReferences, args.request)
  for (const root of attachmentRoots) {
    if (!extraWorkspaceRoots.includes(root)) extraWorkspaceRoots.push(root)
  }
  const tabContext = safeBuildTabContextBlock(args.request)
  if (tabContext) {
    // Text goes before images, as the file references below do.
    const firstImageIndex = input.findIndex((item) => item.type === 'image')
    const tabContextInput = { type: 'text', text: tabContext, text_elements: [] }
    if (firstImageIndex >= 0) input.splice(firstImageIndex, 0, tabContextInput)
    else input.push(tabContextInput)
  }
  if (fileReferences.length > 0) {
    const referenceInput = {
      type: 'text',
      text: `Referenced files:\n${fileReferences.join('\n')}`,
      text_elements: [],
    }
    const firstImageIndex = input.findIndex((item) => item.type === 'image')
    if (firstImageIndex >= 0) input.splice(firstImageIndex, 0, referenceInput)
    else input.push(referenceInput)
  }
  return { input, extraWorkspaceRoots }
}

function threadIdFromResponse(response: CodexThreadResponse): string | null {
  return typeof response.thread?.id === 'string' && response.thread.id.trim()
    ? response.thread.id
    : null
}

function turnIdFromResponse(response: CodexTurnResponse): string | null {
  return typeof response.turn?.id === 'string' && response.turn.id.trim()
    ? response.turn.id
    : null
}

function notificationThreadId(message: CodexJsonRpcMessage): string | undefined {
  const params = message.params as Record<string, unknown> | undefined
  return typeof params?.threadId === 'string'
    ? params.threadId
    : typeof params?.thread_id === 'string'
      ? params.thread_id
      : undefined
}

function notificationTurnId(message: CodexJsonRpcMessage): string | undefined {
  const params = message.params as Record<string, unknown> | undefined
  return typeof params?.turnId === 'string'
    ? params.turnId
    : typeof params?.turn_id === 'string'
      ? params.turn_id
      : typeof (params?.turn as { id?: unknown } | undefined)?.id === 'string'
        ? (params?.turn as { id: string }).id
        : undefined
}

function permissionIdForCodexRequest(method: string, params: Record<string, unknown>): string {
  const approvalId = typeof params.approvalId === 'string' ? params.approvalId : ''
  const itemId = typeof params.itemId === 'string' ? params.itemId : ''
  return approvalId || itemId || `${method}:${randomUUID()}`
}

function commandDecision(
  decision: PermissionDecisionId,
  params: Record<string, unknown>,
): string {
  if (decision === 'deny') return 'decline'
  if (decision === 'allow_always') {
    const available = Array.isArray(params.availableDecisions) ? params.availableDecisions : []
    if (available.includes('acceptForSession')) return 'acceptForSession'
  }
  return 'accept'
}

function fileDecision(decision: PermissionDecisionId): string {
  if (decision === 'deny') return 'decline'
  return decision === 'allow_always' ? 'acceptForSession' : 'accept'
}

function permissionSummary(method: string, params: Record<string, unknown>): string {
  if (method === 'item/commandExecution/requestApproval') {
    const command = typeof params.command === 'string' && params.command.trim()
      ? params.command.trim()
      : 'command'
    return `Run ${command}`
  }
  if (method === 'item/fileChange/requestApproval') {
    const grantRoot = typeof params.grantRoot === 'string' ? params.grantRoot : undefined
    return grantRoot ? `Allow file changes under ${grantRoot}` : 'Allow file changes'
  }
  return 'Allow additional permissions'
}

interface CodexUserInputQuestion {
  id: string
  question: AgentQuestion
}

function parseCodexUserInputQuestions(params: Record<string, unknown>): CodexUserInputQuestion[] | null {
  if (!Array.isArray(params.questions) || params.questions.length === 0) return null
  const parsed: CodexUserInputQuestion[] = []
  for (const value of params.questions) {
    const entry = recordFromUnknown(value)
    if (!entry) return null
    const id = stringFromUnknown(entry.id)
    const text = stringFromUnknown(entry.question)
    const header = stringFromUnknown(entry.header)
    if (!id || !text || !header) return null
    const rawOptions = entry.options == null ? [] : entry.options
    if (!Array.isArray(rawOptions)) return null
    const options = rawOptions.map((option) => {
      const record = recordFromUnknown(option)
      const label = stringFromUnknown(record?.label)
      if (!record || !label) return null
      return {
        label,
        description: typeof record.description === 'string' ? record.description : undefined,
      }
    })
    if (options.some((option) => option === null)) return null
    parsed.push({
      id,
      question: {
        question: text,
        answerKey: id,
        header,
        options: options as AgentQuestion['options'],
        ...(entry.isSecret === true ? { isSecret: true } : {}),
      },
    })
  }
  return parsed
}

function codexUserInputTimeoutMs(params: Record<string, unknown>): number | undefined {
  const value = params.autoResolutionMs
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.min(Math.floor(value), 2_147_483_647)
    : undefined
}

export async function handleCodexUserInputRequest(args: {
  params: Record<string, unknown>
  requestId: string
  modelId: string
  sink: CodexBridgeChatSink
  normalizer: CodexCanonicalEventNormalizer
}): Promise<{ answers: Record<string, { answers: string[] }> }> {
  const parsed = parseCodexUserInputQuestions(args.params)
  if (!parsed) {
    emitCanonicalEvents(args.sink, [args.normalizer.systemNotice(
      'Codex sent a structured user-input prompt that Radius could not parse.',
      { __adapter: 'codex-bridge', method: 'item/tool/requestUserInput', params: args.params },
    )], args.modelId)
    return { answers: {} }
  }
  const permissionId = permissionIdForCodexRequest('item/tool/requestUserInput', args.params)
  const itemId = stringFromUnknown(args.params.itemId) ?? permissionId
  const questions = parsed.map((entry) => entry.question)
  const request = buildQuestionPermissionRequest({
    permissionId,
    requestId: args.requestId,
    provider: 'codex',
    questions,
  })
  emitCanonicalEvents(args.sink, [args.normalizer.permissionRequested({
    method: 'item/tool/requestUserInput',
    params: args.params,
    request,
    toolId: itemId,
  })], args.modelId)

  const result = await awaitPermissionDecision({
    requestId: args.requestId,
    permissionId,
    decisions: QUESTION_PROMPT_DECISIONS,
    timeoutMs: codexUserInputTimeoutMs(args.params),
  })
  if (result.timedOut) {
    emitCanonicalEvents(args.sink, [args.normalizer.permissionExpired({
      request,
      toolId: itemId,
    })], args.modelId)
  }
  const outcome = mapQuestionReply(result, questions)
  if (outcome.type !== 'answered') return { answers: {} }
  const answers: Record<string, { answers: string[] }> = {}
  for (const entry of parsed) {
    const answer = outcome.answers[agentQuestionAnswerKey(entry.question)]
    if (typeof answer === 'string' && answer.trim()) {
      answers[entry.id] = { answers: [answer.trim()] }
    }
  }
  return { answers }
}

export async function handleApprovalRequest(args: {
  method: string
  params: Record<string, unknown>
  requestId: string
  modelId: string
  sink: CodexBridgeChatSink
  normalizer: CodexCanonicalEventNormalizer
}): Promise<unknown> {
  const permissionId = permissionIdForCodexRequest(args.method, args.params)
  const itemId = typeof args.params.itemId === 'string' && args.params.itemId.trim()
    ? args.params.itemId
    : permissionId
  const request = {
    permissionId,
    requestId: args.requestId,
    provider: 'codex' as const,
    summary: permissionSummary(args.method, args.params),
    details: {
      command: typeof args.params.command === 'string' ? args.params.command : undefined,
      cwd: typeof args.params.cwd === 'string' ? args.params.cwd : undefined,
      reason: typeof args.params.reason === 'string' ? args.params.reason : undefined,
      files: typeof args.params.grantRoot === 'string' ? [args.params.grantRoot] : undefined,
    },
    decisions: CODEX_PERMISSION_DECISIONS,
  }
  emitCanonicalEvents(args.sink, [args.normalizer.permissionRequested({
    method: args.method,
    params: args.params,
    request,
    toolId: itemId,
  })], args.modelId)

  const result = await awaitPermissionDecision({
    requestId: args.requestId,
    permissionId,
    decisions: CODEX_PERMISSION_DECISIONS,
  })

  if (args.method === 'item/commandExecution/requestApproval') {
    return { decision: commandDecision(result.decision, args.params) }
  }
  if (args.method === 'item/fileChange/requestApproval') {
    return { decision: fileDecision(result.decision) }
  }
  if (result.decision === 'deny') {
    return { permissions: {}, scope: 'turn' }
  }
  return {
    permissions: args.params.permissions && typeof args.params.permissions === 'object'
      ? args.params.permissions
      : {},
    scope: result.decision === 'allow_always' ? 'session' : 'turn',
  }
}

async function ensureCodexThread(args: {
  clientUserMessageId: string
  client: CodexAppServerClient
  request: BrowserShellChatStartRequest
  cwd: string
  dynamicTools: unknown[]
  nativeConfig?: CodexBridgeResolvedNativeConfig
  extraWorkspaceRoots?: readonly string[]
  /** The turn runs on another Mac. */
  remote?: boolean
  /** The thread's history file where this turn runs, when it was carried there: Codex resumes from it. */
  resumePath?: string
}): Promise<{
  threadId: string
  modelId: string
  sessionState: 'create' | 'resume' | 'recover'
  settings: Record<string, unknown>
  dynamicToolsRegistered?: boolean
  recoveryInput?: ReturnType<typeof recoveryHistoryInput>
  recoveryReason?: CodexContextRecoveryReason
  thread?: CodexThreadResponse['thread']
}> {
  const store = getCodexBridgeThreadStore()
  const settings = createCodexRuntimeConfiguration({
    request: args.request,
    cwd: args.cwd,
    nativeConfig: args.nativeConfig,
    extraWorkspaceRoots: args.extraWorkspaceRoots,
    ...(args.remote ? { configuredDefaults: codexConfiguredDefaultsForOtherMac(args.nativeConfig) } : {}),
  }).thread
  const conversationId = args.request.conversationId
  let existingThreadId = store.getCodexThreadId(conversationId)
  // The explicit Try again action also recovers failures from before this
  // version recorded rejection state. Only the current user input can request it.
  const currentUserMessage = [...(args.request.request.messages ?? [])].reverse().find((message) => message.role === 'user')
  if (existingThreadId && currentUserMessage?.metadata?.codexContextRecovery === 'image-limit') {
    store.markRejected(conversationId, existingThreadId, 'image-limit')
  }
  const recovery = store.getRecovery(conversationId)
  if (recovery && (existingThreadId === recovery.sourceThreadId || existingThreadId === recovery.replacementThreadId)) {
    // Rebuilding history hands Codex files Radius saved on this Mac (long output, images, the
    // history itself). Codex on another Mac could not read them, and would work from the gaps.
    if (args.remote) throw new Error(CODEX_REMOTE_RECOVERY_MESSAGE)
    // A previous process may have died after the seed was persisted but before
    // it could commit the mapping. Inspect that thread before replaying anything.
    const replacementHistory = recovery.replacementThreadId
      ? await readCodexStagedRecoveryHistory(args.client, recovery.replacementThreadId, settings)
      : null
    if (recovery.replacementThreadId && recovery.seedMessageId && replacementHistory?.items.some(
      (item) => item.type === 'userMessage' && item.clientId === recovery.seedMessageId,
    )) {
      if (!store.commitRecovery(conversationId, recovery.replacementThreadId)) {
        throw new Error('Codex conversation changed during recovery. Send another message to continue the current conversation.')
      }
      existingThreadId = recovery.replacementThreadId
    } else {
      const history = await readCodexRecoveryHistory(args.client, recovery.sourceThreadId, { conversationId, archiveImages: recovery.reason === 'image-limit' })
      const recoveryInput = recoveryHistoryInput(history.text)
      const response = recovery.replacementThreadId && replacementHistory
        ? await args.client.request<CodexThreadResponse>('thread/resume', { ...settings, threadId: recovery.replacementThreadId })
        : await args.client.request<CodexThreadResponse>('thread/start', { ...settings, dynamicTools: args.dynamicTools })
      const threadId = threadIdFromResponse(response)
      if (!threadId) throw new Error('Codex did not return a recovery thread id. The original conversation is preserved.')
      if (!store.stageRecovery(conversationId, recovery.sourceThreadId, threadId, args.clientUserMessageId, recovery.replacementThreadId)) {
        throw new Error('Codex conversation changed during recovery. No turn was started in the replacement session.')
      }
      return { threadId, settings, thread: response.thread, sessionState: 'recover', recoveryInput, recoveryReason: recovery.reason,
        dynamicToolsRegistered: !(recovery.replacementThreadId && replacementHistory),
        modelId: response.model ?? codexModelFromRuntimeModel(args.request.context.runtime.model,
          args.request.context.runtime.credentialSource ?? args.nativeConfig?.credentialSource) ?? 'codex' }
    }
  }
  logFirstTurnTiming('codex-bridge', 'thread-settings', {
    conversationId: args.request.conversationId,
    existingThread: Boolean(existingThreadId),
    developerInstructionsChars: typeof settings.developerInstructions === 'string' ? settings.developerInstructions.length : 0,
  })
  if (existingThreadId) {
    try {
      const response = await args.client.request<CodexThreadResponse>('thread/resume', {
        threadId: existingThreadId,
        ...(args.resumePath ? { path: args.resumePath } : {}),
        ...settings,
      })
      return {
        threadId: threadIdFromResponse(response) ?? existingThreadId,
        settings,
        thread: response.thread,
        sessionState: 'resume',
        modelId: response.model
          ?? codexModelFromRuntimeModel(
            args.request.context.runtime.model,
            args.request.context.runtime.credentialSource ?? args.nativeConfig?.credentialSource,
          )
          ?? 'codex',
      }
    } catch (error) {
      warnHarnessRuntime('codex:thread-resume-failed', {
        failureStage: 'thread-resume',
        conversationId: args.request.conversationId,
        error,
      })
      // A failed resume is not permission to silently discard provider history.
      const reason = codexContextRecoveryReason(error)
      if (reason) store.markRejected(conversationId, existingThreadId, reason)
      throw error
    }
  }

  const response = await args.client.request<CodexThreadResponse>('thread/start', {
    ...settings,
    dynamicTools: args.dynamicTools,
  })
  const threadId = threadIdFromResponse(response)
  if (!threadId) throw new Error('Codex app-server did not return a thread id.')
  store.setCodexThreadId(args.request.conversationId, threadId)
  return {
    threadId,
    settings,
    thread: response.thread,
    sessionState: 'create',
    modelId: response.model
      ?? codexModelFromRuntimeModel(
        args.request.context.runtime.model,
        args.request.context.runtime.credentialSource ?? args.nativeConfig?.credentialSource,
      )
      ?? 'codex',
  }
}

/**
 * Where the conversation's thread runs when that is not this Mac. A project on
 * another Mac starts its conversations there: one that has no thread yet is
 * given that Mac and folder, with no history file to resume from. One that
 * has a thread is wherever its last turn left it, which may be home.
 */
export function codexThreadLocationAtStart(conversationId: string, cwd: string): CodexThreadLocation | null {
  const store = getCodexBridgeThreadStore()
  const stored = store.getLocation(conversationId)
  if (stored || store.getCodexThreadId(conversationId)) return stored
  const project = remoteProjectOf(cwd)
  if (!project) return null
  const location: CodexThreadLocation = { host: project.host, cwd: project.cwd, rolloutPath: '', homeRolloutPath: null }
  store.setLocation(conversationId, location)
  return location
}

/**
 * Under the eval harness (or on request) let the Codex app-server log its
 * request lifecycle at info level; the runner forwards those stderr lines into
 * the Radius process log as `[first-turn:timing]` entries.
 */
function codexAppServerEnvWithDiagnostics(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const wanted = process.env.INSPECTOR_AGENT_HARNESS === '1' || process.env.RADIUS_CODEX_APP_SERVER_LOG === '1'
  if (!wanted || env.RUST_LOG) return env
  // codex_api at debug exposes the SSE event spans (codex.sse_event) so a
  // silent turn can be told apart from a stalled stream; codex_core::client
  // at debug logs request start/retry decisions.
  // codex_api::sse at trace logs every provider SSE event with its JSON
  // (`SSE event: {"type":…}`): the only place the raw model output and the
  // exact moment a stream went quiet are visible.
  return { ...env, RUST_LOG: process.env.RADIUS_CODEX_APP_SERVER_RUST_LOG ?? 'codex_core=info,codex_core::client=debug,codex_app_server=info,codex_api::sse=trace' }
}

export async function runCodexBridgeChat(opts: RunOptions, continuation?: ContinuationOptions): Promise<void> {
  let release: (() => void) | undefined
  try {
    release = new SubagentStore().acquireConversation(opts.request.conversationId)
    await runCodexBridgeChatWithLease(opts, continuation)
  } catch (error) {
    opts.sink.end({ ok: false, reason: 'error', message: error instanceof Error ? error.message : String(error) })
  } finally { release?.() }
}

async function runCodexBridgeChatWithLease(opts: RunOptions, continuation?: ContinuationOptions): Promise<void> {
  const { requestId, cwd, request, sink } = opts
  const runId = opts.runId ?? `codex-run-${randomUUID()}`
  const mark = firstTurnPhaseTimer('codex-bridge', { requestId, conversationId: request.conversationId })
  mark('runner-entered')
  // A stop pressed while there is no process to stop (another Mac is being got ready, or the turn
  // is being handed on after a move) is remembered here until this run has one.
  const starting = continuation?.handoff ?? { aborted: false }
  startingRuns.set(requestId, starting)
  let threadReady = false
  /** End a turn that never got a process; a turn continued after a move says so in its move row first. */
  const endBeforeStart = (payload: BrowserShellChatEndPayload): void => {
    if (startingRuns.get(requestId) === starting) startingRuns.delete(requestId)
    continuation?.endedBeforeArrival(payload)
    sink.end(payload)
  }
  let nativeConfig: CodexBridgeResolvedNativeConfig
  try {
    nativeConfig = await resolveCodexBridgeNativeConfigForRequest(request, {
      cwd,
      environment: opts.environment,
      secretValues: opts.secretValues,
    })
  } catch (error) {
    warnHarnessRuntime('codex:turn-start-failed', {
      failureStage: 'native-config',
      requestId,
      conversationId: request.conversationId,
      error,
    })
    const message = error instanceof Error ? error.message : String(error)
    sink.authFallback(message)
    endBeforeStart({ ok: false, reason: 'error', message })
    return
  }
  // Stopped while the turn was between two processes: nothing is started for it.
  if (continuation && starting.aborted) {
    endBeforeStart({ ok: false, reason: 'aborted' })
    return
  }
  debugHarnessRuntime('codex:native-config-resolved', {
    requestId,
    conversationId: request.conversationId,
    setupLane: nativeConfig.configMode,
    credentialSource: nativeConfig.credentialSource,
    nativeHome: nativeConfig.homePath,
    configPath: nativeConfig.configPath,
    providerId: nativeConfig.providerId,
    endpointHost: nativeConfig.endpointHost ?? null,
    configuredModel: codexUsesNativeConfigurationDefaults(request.context.runtime.model),
    model: request.context.runtime.model,
    environment: Object.fromEntries(Object.keys(opts.environment ?? {}).map((name) => [name, true])),
  })
  mark('native-config-resolved', {
    setupLane: nativeConfig.configMode,
    credentialSource: nativeConfig.credentialSource,
    providerId: nativeConfig.providerId,
  })
  // When running inside the external agent-harness worker process, hydrate the
  // Cloud Mac bridge from Electron's main process over `browserHarnessRpc` so
  // `listRemoteHosts()`, `isCloudMacsAvailable()`, and `switch_workspace` work identically.
  await syncWorkerCloudHostBridge(opts.browserHarnessRpc)
  // A conversation that runs on another Mac: get that Mac ready before anything is started.
  const storedLocation = codexThreadLocationAtStart(request.conversationId, cwd)
  const remoteLocation: CodexPlace = storedLocation ? { host: storedLocation.host, cwd: storedLocation.cwd } : null
  let remote: CodexRemoteSpawn | undefined
  if (remoteLocation) {
    // Checking, and maybe installing, the runtime there can take a while: a Stop pressed meanwhile
    // is remembered, and nothing is started after it.
    try {
      remote = await prepareCodexRemote(remoteLocation)
      mark('remote-host-prepared', { host: remote.host.name })
    } catch (error) {
      if (!starting.aborted) {
        warnHarnessRuntime('codex:turn-start-failed', {
          failureStage: 'remote-host',
          requestId,
          conversationId: request.conversationId,
          error,
        })
        endBeforeStart({ ok: false, reason: 'error', message: error instanceof Error ? error.message : String(error) })
        return
      }
    }
    if (starting.aborted) {
      endBeforeStart({ ok: false, reason: 'aborted' })
      return
    }
  }
  // Where Codex works: the folder on the other Mac, or the chat's own here.
  const workCwd = remote?.cwd ?? cwd
  const client = new CodexAppServerClient(remote
    ? { remote }
    : { cwd, env: codexAppServerEnvWithDiagnostics(nativeConfig.env) })
  const active: ActiveCodexRun = {
    requestId,
    client,
    aborted: false,
    toolCalls: new AbortController(),
  }
  activeRuns.set(requestId, active)
  // From here a stop reaches the process; nothing above this line yields since the last check.
  if (startingRuns.get(requestId) === starting) startingRuns.delete(requestId)
  const subagents = new CodexSubagentTracker(client, request.conversationId, requestId, () => active.threadId)

  const browserHarness = toRadiusBrowserHarnessContext(request, opts.browserHarnessControlLease)
  const initialBrowserTarget = await resolveInitialBrowserTarget(browserHarness, opts.browserHarnessRpc)
  mark('initial-browser-target-resolved', { hasTarget: Boolean(initialBrowserTarget) })
  // Evaluation builds can record the calls made on the normalizer (turn-recording.ts).
  // What `normalize` returns goes to the sink whole (see the notification handler below).
  const normalizer = recordNormalizer('codex', [opts.chatId, request.conversationId], [runId, requestId, initialBrowserTarget],
    new CodexCanonicalEventNormalizer(runId, requestId, initialBrowserTarget), ['normalize'])
  // This runner executes in the external agent-harness worker: browser tools must go
  // through the RPC endpoint, not the in-process (electron-importing) service.
  const webSearchTool = await createCodexApiKeyWebSearchToolDefinition(nativeConfig, () => modelId)
  // The thread may move itself to another of the person's Macs when that is switched on; a
  // thread that is already away keeps the tool whatever the switch says, so it can come home.
  const moveTool = otherMacsEnabled() || storedLocation
    ? createCodexWorkspaceTool({
        hosts: listRemoteHosts(process.env, { sshConfig: true }),
        cloudMacsEnabled: isCloudMacsAvailable(),
        requestMove: async (asked, toolCallId) => {
          if (active.aborted || turnFinished) return { ok: false, message: 'This session is no longer running.' }
          const resolved = await resolveCodexMove(asked, remoteLocation, { localCwd: cwd, signIn: nativeConfig })
          if (!resolved.ok) return resolved
          // Nothing moves yet: the process is replaced only once the model's turn has ended.
          active.pendingMove = {
            to: resolved.to,
            ...(resolved.to ? { home: resolved.home } : {}),
            toolCallId,
            args: { machine: asked?.host ?? LOCAL_MACHINE_NAME, ...(asked?.cwd ? { path: asked.cwd } : {}) },
          }
          return { ok: true, message: moveScheduledMessage(describeCodexPlace(resolved.to, cwd)) }
        },
      })
    : null
  const toolDefinitions = [
    ...createCodexBrowserToolDefinitions(browserHarness, { rpc: opts.browserHarnessRpc }),
    ...(webSearchTool ? [webSearchTool] : []),
    ...(moveTool ? [moveTool] : []),
  ]
  const dynamicTools = codexDynamicToolsFromDefinitions(toolDefinitions)
  const planMode = request.context.runtime.chatMode === 'plan'
  let modelId = codexModelFromRuntimeModel(
    request.context.runtime.model,
    request.context.runtime.credentialSource ?? nativeConfig.credentialSource,
  ) ?? 'codex'
  // A run that continues a turn after a move sends its own message under the same request.
  const clientUserMessageId = continuation?.clientUserMessageId ?? `radius-${requestId}`
  let carry: { move: PendingCodexMove; threadId: string; rolloutPath: string } | undefined
  /** The model's turn ended well with a checked move waiting: this run hands the turn on instead of ending it. */
  const movesOn = (): boolean => turnCompleted && !active.aborted
    && Boolean(active.pendingMove && active.threadId && active.rolloutPath)
  let turnFinished = false
  let turnCompleted = false
  let sawFirstNotification = false
  let sawFirstItemStarted = false
  let sawFirstDelta = false
  let failureStage = 'initialize'
  let providerExitCode: number | null = null
  let providerExitSignal: NodeJS.Signals | null = null
  let contextRecoveryReason: CodexContextRecoveryReason | undefined

  const finish = (payload: BrowserShellChatEndPayload): void => {
    if (turnFinished) return
    turnFinished = true
    if (!payload.ok && payload.reason !== 'aborted') {
      const category = contextRecoveryReason ?? classifyCodexFailure(payload.message ?? '')
      if (category === 'invalid-encrypted-content' || category === 'image-limit') {
        try {
          const store = getCodexBridgeThreadStore()
          if (active.threadId && store.getCodexThreadId(request.conversationId) === active.threadId) {
            store.markRejected(request.conversationId, active.threadId, category)
          }
          // Retain an uncommitted replacement: the next run must inspect its
          // history before deciding whether its seed was accepted.
          if (category === 'invalid-encrypted-content') {
            payload = { ...payload, message: `${payload.message ?? 'invalid_encrypted_content'}\nSend another message to recover the readable conversation in a fresh session. No actions were automatically retried.` }
          }
          // Image-limit errors keep the exact provider message for the banner
          // and Sentry; Try again starts an explicit recovery continuation.
        } catch (error) {
          warnHarnessRuntime('codex:recovery-state-write-failed', { error })
          const detail = error instanceof Error ? error.message : String(error)
          payload = { ...payload, message: `${payload.message ?? 'Codex rejected its saved context.'}\nRadius could not record recovery state: ${detail}. The conversation is preserved. Check available disk space and retry.` }
        }
      }
      emitHarnessDiagnostic({ source: 'codex-bridge', requestId, category: `turn.failure.${category}`,
        level: 'error', message: 'Codex turn failed', data: { failureStage, sawFirstNotification,
          sawFirstItemStarted, sawFirstDelta, providerExitCode, providerExitSignal } })
    }
    // A turn continued after a move that ends before Codex has the thread there says so in its move row.
    if (continuation && !threadReady) continuation.endedBeforeArrival(payload)
    sink.end(payload.message
      ? { ...payload, message: redactHarnessLogText(payload.message) }
      : payload)
  }

  const done = new Promise<void>((resolve) => {
    client.on('stderr', (line) => {
      const spanNoise = isCodexTracingSpanNoise(line)
      const diagnostic = classifyCodexAppServerLogLine(line, spanNoise)
      if (diagnostic) emitHarnessDiagnostic({ source: 'codex-app-server', requestId, ...diagnostic })
      // Tracing span lifecycle lines (enter/exit/new/close) are ~90% of the
      // volume and carry nothing; keep the messages.
      if (!spanNoise) {
        // SSE event JSON carries the model's raw output items. The process log
        // is persisted and copied into eval artifacts, and the redactor does
        // not cover arbitrary model text, so by default keep only the event
        // type and size; the raw payload is an explicit debugging opt-in.
        const sseAt = line.indexOf(CODEX_SSE_EVENT_MARKER)
        if (sseAt >= 0 && !CODEX_SSE_RAW_LOG) {
          const payload = line.slice(sseAt + CODEX_SSE_EVENT_MARKER.length)
          const eventType = /"type"\s*:\s*"([^"]+)"/u.exec(payload)?.[1] ?? 'unknown'
          logFirstTurnTiming('codex-app-server', 'stderr', {
            requestId,
            line: `${line.slice(0, sseAt)}${CODEX_SSE_EVENT_MARKER}${eventType} (${payload.length} bytes)`,
          })
        } else {
          logFirstTurnTiming('codex-app-server', 'stderr', { requestId, line: line.slice(0, sseAt >= 0 ? 6000 : 600) })
        }
      }
    })
    client.on('notification', (message) => {
      const method = message.method ?? ''
      const threadId = notificationThreadId(message)
      const turnId = notificationTurnId(message)
      subagents.observe(message)
      if (threadId && active.threadId && threadId !== active.threadId) return
      if (turnId && active.turnId && turnId !== active.turnId) return
      if (!sawFirstNotification) {
        sawFirstNotification = true
        mark('first-notification', { method })
      }
      if (!sawFirstItemStarted && method === 'item/started') {
        sawFirstItemStarted = true
        const item = (message.params as { item?: { type?: unknown } } | undefined)?.item
        mark('first-item-started', { itemType: typeof item?.type === 'string' ? item.type : null })
      }
      if (!sawFirstDelta && /delta$/u.test(method)) {
        sawFirstDelta = true
        mark('first-model-delta', { method })
      }

      emitCanonicalEvents(sink, normalizer.normalize(message), modelId)

      if (method === 'thread/name/updated') {
        const title = codexThreadNameFromNotification(message)
        logCodexTitleDebug('codex:thread-name-notification-received', {
          requestId,
          conversationId: request.conversationId,
          threadId: threadId ?? active.threadId ?? null,
          turnId: turnId ?? active.turnId ?? null,
          hasTitle: Boolean(title),
          titleLength: title?.length ?? 0,
          titlePreview: title?.slice(0, 80) ?? null,
        })
        if (title) {
          emitConversationTitleUpdate(sink, {
            title,
            source: 'harness-native',
            replacePolicy: 'if-not-user',
            raw: message,
          })
        }
      }
      if (method === 'turn/started' && turnId) {
        active.turnId = turnId
        if (active.threadId && !active.aborted) sink.readyForSteer?.()
      }
      if (method === 'turn/completed') {
        // The current app-server protocol has no turn/failed notification:
        // failures and interruptions both arrive as turn/completed. An
        // interruption can carry an error (for example, tooManyDenials).
        const params = message.params as { turn?: { status?: string; error?: { message?: string } } } | undefined
        contextRecoveryReason = codexContextRecoveryReason(params?.turn?.error)
        if (active.threadId) {
          try {
            getCodexBridgeThreadStore().commitRecovery(request.conversationId, active.threadId)
          } catch (error) {
            warnHarnessRuntime('codex:recovery-commit-failed', { error })
          }
        }
        if (params?.turn?.status === 'failed' || params?.turn?.status === 'interrupted') {
          finish({
            ok: false,
            reason: active.aborted || (params.turn.status === 'interrupted' && !params.turn.error)
              ? 'aborted'
              : 'error',
            message: params.turn.error?.message,
          })
        } else {
          turnCompleted = true
        }
        resolve()
      }
      if (method === 'turn/failed') {
        if (active.threadId) {
          try {
            getCodexBridgeThreadStore().commitRecovery(request.conversationId, active.threadId)
          } catch (error) {
            warnHarnessRuntime('codex:recovery-commit-failed', { error })
          }
        }
        const params = message.params as { message?: string; error?: { message?: string } } | undefined
        contextRecoveryReason = codexContextRecoveryReason(params?.error ?? params?.message)
        finish({
          ok: false,
          reason: active.aborted ? 'aborted' : 'error',
          message: params?.error?.message ?? params?.message,
        })
        resolve()
      }
    })
    client.on('exit', (code, signal, failure) => {
      providerExitCode = code
      providerExitSignal = signal
      if (!turnFinished) {
        if (turnCompleted) {
          // A turn that stopped for a move does not end with its process: it goes on where the thread lands.
          if (!movesOn()) finish({ ok: true })
        } else {
          finish({
            ok: false,
            reason: active.aborted ? 'aborted' : 'error',
            message: active.aborted ? undefined : describeCodexAppServerFailure(failure),
            ...(active.aborted ? {} : { harnessFailure: failure }),
          })
        }
      }
      resolve()
    })
    client.on('error', (error) => {
      if (!turnFinished) {
        if (/ENOENT|not found/i.test(error.message)) {
          sink.authFallback('Bundled Codex app-server binary was not found. Reinstall or repair Radius.')
        }
        finish({
          ok: false,
          reason: active.aborted ? 'aborted' : 'error',
          message: active.aborted ? undefined : error.message,
        })
      }
      resolve()
    })
  })

  try {
    client.onServerRequest(CODEX_MCP_ELICITATION_METHOD, (params) => handleCodexMcpApprovalRequest({
      params: recordFromUnknown(params) ?? {},
      requestId,
      normalizer,
      emit: (event) => emitCanonicalEvents(sink, [event], modelId),
      isCancelled: () => active.aborted || turnFinished,
    }))
    client.onServerRequest('item/tool/call', (params) => handleCodexDynamicToolCall({
      params: (params ?? {}) as CodexDynamicToolCallParams,
      definitions: toolDefinitions,
      planMode,
      planModeAllowedTools: CODEX_PLAN_MODE_DYNAMIC_TOOLS,
      signal: active.toolCalls.signal,
      onResult: ({ callId, details }) => normalizer.recordDynamicToolResult(callId, details),
    }))
    for (const method of [
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
      'item/permissions/requestApproval',
    ]) {
      client.onServerRequest(method, (params) => handleApprovalRequest({
        method,
        params: (params ?? {}) as Record<string, unknown>,
        requestId,
        modelId,
        sink,
        normalizer,
      }))
    }
    client.onServerRequest('item/tool/requestUserInput', (params) => handleCodexUserInputRequest({
      params: (params ?? {}) as Record<string, unknown>,
      requestId,
      modelId,
      sink,
      normalizer,
    }))
    registerCodexBridgeNativeConfigHandlers(client, nativeConfig, remote)

    await client.initialize()
    mark('app-server-initialized')
    // Skill folders are on this Mac; they are not copied to another one yet.
    const skillExtraRoots = remote ? [] : codexSkillExtraRoots(opts.radiusProductSkillPaths)
    if (skillExtraRoots.length > 0) {
      await client.request('skills/extraRoots/set', { extraRoots: skillExtraRoots })
    }
    mark('skills-extra-roots-set', { extraRoots: skillExtraRoots.length })
    failureStage = 'native-config'
    const prepared = await prepareCodexAppServerNativeConfig(client, nativeConfig, remote)
    mark('native-config-prepared', { ok: prepared.ok })
    if (!prepared.ok) {
      warnHarnessRuntime('codex:turn-start-failed', {
        failureStage: 'native-config-prepare',
        requestId,
        conversationId: request.conversationId,
        message: prepared.message,
      })
      sink.authFallback(prepared.message)
      finish({
        ok: false,
        reason: 'error',
        message: prepared.message,
      })
      return
    }

    failureStage = 'turn-input'
    const turnInput = await buildCodexTurnInput({ request })
    mark('turn-input-built', {
      inputItems: turnInput.input.length,
      inputChars: JSON.stringify(turnInput.input).length,
      dynamicTools: dynamicTools.length,
      dynamicToolsChars: JSON.stringify(dynamicTools).length,
    })
    if (turnInput.input.length === 0) {
      finish({
        ok: false,
        reason: 'error',
        message: 'Cannot start an empty Codex Bridge turn.',
      })
      return
    }

    failureStage = 'thread-setup'
    const thread = await ensureCodexThread({
      clientUserMessageId,
      client,
      request,
      cwd: workCwd,
      remote: Boolean(remote),
      ...(remote && storedLocation ? { resumePath: storedLocation.rolloutPath } : {}),
      dynamicTools,
      nativeConfig,
      // Extra folders a message brought in are paths on this Mac.
      extraWorkspaceRoots: remote ? [] : turnInput.extraWorkspaceRoots,
    })
    // Only a thread on this Mac has its metadata in this Mac's Codex home.
    if (!remote) getCodexBridgeThreadStore().setCodexHome(thread.threadId, nativeConfig.homePath)
    active.threadId = thread.threadId
    active.rolloutPath = stringFromUnknown(thread.thread?.path) || (remote ? storedLocation?.rolloutPath : undefined) || undefined
    // A thread that began on another Mac has no history file on record until Codex there names it.
    if (remote && storedLocation && !storedLocation.rolloutPath && active.rolloutPath) {
      getCodexBridgeThreadStore().setLocation(request.conversationId, { ...storedLocation, rolloutPath: active.rolloutPath })
    }
    modelId = thread.modelId
    threadReady = true
    continuation?.afterThreadReady()
    if (thread.sessionState !== 'resume') {
      // A new thread, or one rebuilt from a readable summary of the old one,
      // has none of the page content earlier messages carried.
      for (const item of turnInput.input) {
        if (item.type === 'text' && typeof item.text === 'string') {
          item.text = withFullTabContext(item.text, request)
        }
      }
    }
    if (thread.recoveryInput) {
      turnInput.input.unshift(thread.recoveryInput)
      emitCanonicalEvents(sink, [normalizer.systemNotice(
        thread.recoveryReason === 'image-limit' ? CODEX_IMAGE_RECOVERY_NOTICE : CODEX_RECOVERY_NOTICE,
        { reason: thread.recoveryReason, source: 'readable-history' },
      )], modelId)
    }
    mark('thread-ensured', { sessionState: thread.sessionState, modelId })
    debugHarnessRuntime('codex:session-ready', {
      requestId,
      conversationId: request.conversationId,
      threadId: thread.threadId,
      sessionState: thread.sessionState,
    })
    logCodexTitleDebug('codex:thread-ensured-title-metadata', {
      requestId,
      conversationId: request.conversationId,
      threadId: thread.threadId,
      hasName: Boolean(stringFromUnknown(thread.thread?.name)),
      hasPreview: Boolean(stringFromUnknown(thread.thread?.preview)),
    })
    emitCodexThreadTitleFromThread(sink, thread.thread, thread)
    // Codex runs in a harness worker. Publish only non-secret routing context
    // for main-process child sends, never an in-memory map or credentials.
    new SubagentStore().writeCodexContext(request.conversationId, {
      parentThreadId: thread.threadId, cwd: workCwd, homePath: nativeConfig.homePath,
      configMode: nativeConfig.configMode, remote: !!remote,
    })

    const codexConfiguration = createCodexRuntimeConfiguration({
      request,
      cwd: workCwd,
      nativeConfig,
      extraWorkspaceRoots: remote ? [] : turnInput.extraWorkspaceRoots,
      ...(remote ? { configuredDefaults: codexConfiguredDefaultsForOtherMac(nativeConfig) } : {}),
    })
    if (process.env.INSPECTOR_AGENT_HARNESS_PROMPT_DIR) {
      await captureCodexPrompt({
        requestId, conversationId: request.conversationId,
        threadId: thread.threadId, sessionState: thread.sessionState,
        dynamicToolsRegistered: thread.dynamicToolsRegistered,
        threadSettings: thread.settings, turnSettings: codexConfiguration.turn,
        input: turnInput.input, dynamicTools,
        browserSkillPath: resolve(getRadiusSkillsDir(), RADIUS_BROWSER_USE_SKILL_ID, 'SKILL.md'),
      })
    }
    failureStage = 'turn-start'
    const response = await client.request<CodexTurnResponse>('turn/start', {
      threadId: active.threadId,
      clientUserMessageId,
      input: turnInput.input,
      ...codexConfiguration.turn,
    })
    active.turnId = turnIdFromResponse(response) ?? active.turnId
    if (active.turnId && !active.aborted) sink.readyForSteer?.()
    failureStage = 'streaming'
    mark('turn-start-acked', { hasTurnId: Boolean(active.turnId) })
    await done
    await subagents.finish()
    mark('turn-done', { turnCompleted, aborted: active.aborted })
    if (!turnFinished && movesOn() && active.pendingMove && active.threadId && active.rolloutPath) {
      // The model asked to continue somewhere else and has stopped to let it happen. The turn does
      // not end here: the move is part of it, and it goes on where the thread lands.
      carry = { move: active.pendingMove, threadId: active.threadId, rolloutPath: active.rolloutPath }
      // Ending the sink is now the business of the run that continues the turn.
      turnFinished = true
    } else if (turnCompleted && !turnFinished && !active.aborted) {
      if (active.threadId && sink.updateConversationTitle) {
        logCodexTitleDebug('codex:thread-title-final-read-before-end', {
          requestId,
          conversationId: request.conversationId,
          threadId: active.threadId,
        })
        await emitCodexThreadTitleFromRead(client, active.threadId, sink)
      }
      finish({ ok: true })
    }
  } catch (error) {
    contextRecoveryReason = codexContextRecoveryReason(error)
    // A request issued during the exit drain can reject as "closed" first.
    // Preserve the terminal exit's diagnosis instead of letting that catch win.
    await client.waitForPendingExit()
    warnHarnessRuntime('codex:turn-failed', {
      failureStage: 'app-server-turn',
      requestId,
      conversationId: request.conversationId,
      error,
    })
    if (!active.aborted) {
      const message = error instanceof Error ? error.message : String(error)
      if (/ENOENT|not found/i.test(message)) {
        sink.authFallback('Bundled Codex app-server binary was not found. Reinstall or repair Radius.')
      }
    }
    finish({
      ok: false,
      reason: active.aborted ? 'aborted' : 'error',
      message: active.aborted ? undefined : error instanceof Error ? error.message : String(error),
    })
  } finally {
    await subagents.finish()
    cancelPermissionsForRequest(requestId)
    activeRuns.delete(requestId)
    active.toolCalls.abort()
    client.close()
  }
  if (carry) {
    await moveCodexThreadAndContinue({
      opts,
      runId,
      carry,
      from: remote ? { host: remote.host, location: remoteLocation, stored: storedLocation } : null,
      localCodexHome: nativeConfig.homePath,
      modelId,
      hop: (continuationHop(continuation) ?? 0) + 1,
    })
  }
}

function continuationHop(continuation: ContinuationOptions | undefined): number | null {
  const match = /-move-(\d+)$/u.exec(continuation?.clientUserMessageId ?? '')
  return match ? Number(match[1]) : null
}

/**
 * Take a thread whose turn has stopped for a move to where it goes, and go on
 * with the same turn there. The history file is copied first; the thread's
 * location changes only once that copy is whole, and is given back if Codex
 * never gets the thread at the destination. A stop pressed meanwhile ends the
 * turn and starts nothing.
 */
async function moveCodexThreadAndContinue(args: {
  opts: RunOptions
  runId: string
  carry: { move: PendingCodexMove; threadId: string; rolloutPath: string }
  from: { host: RemoteHost; location: CodexPlace; stored: CodexThreadLocation | null } | null
  localCodexHome: string
  modelId: string
  hop: number
}): Promise<void> {
  const { opts, carry, from } = args
  const { requestId, request, sink, cwd } = opts
  const store = getCodexBridgeThreadStore()
  const to = carry.move.to
  const destination = describeCodexPlace(to, cwd)
  const origin = describeCodexPlace(from?.location ?? null, cwd)
  const startedAt = Date.now()
  let reported = false
  const report = (update: Parameters<typeof codexWorkspaceMoveRow>[2]): void => {
    if (reported && update.state !== 'moving') return
    if (update.state !== 'moving') reported = true
    emitCanonicalEvents(sink, [codexWorkspaceMoveRow(carry.move.toolCallId, carry.move.args, update)], args.modelId)
  }
  const starting = { aborted: false }
  startingRuns.set(requestId, starting)
  const previous = from?.stored ?? null
  let note: string
  let moved = false
  try {
    report({ state: 'moving' })
    const toHost = to ? findRemoteHost(to.host) : null
    if (to && !toHost) throw new Error(`"${to.host}" is no longer one of this Mac's other Macs.`)
    // Coming home, the file goes back where it came from; somewhere new, to the same place under Radius's Codex home there.
    const destinationRollout = to
      ? rolloutPathOnHost(carry.move.home ?? '', carry.rolloutPath)
      : previous?.homeRolloutPath ?? localRolloutPath(args.localCodexHome, carry.rolloutPath)
    await carryCodexThread(
      { place: from?.host ?? null, rolloutPath: carry.rolloutPath },
      { place: toHost, rolloutPath: destinationRollout },
    )
    if (!starting.aborted) {
      store.setLocation(request.conversationId, to
        ? arrivedLocation(to, destinationRollout, from ? previous?.homeRolloutPath ?? null : carry.rolloutPath)
        : null)
      notifyCloudHostConversationChanged(request.conversationId, to ? findRemoteHost(to.host) : null)
      moved = true
    }
    note = [
      `[Radius] This session now runs on ${destination}. Your file and shell tools work there.`,
      ...(to ? ['Skills, attached files and tools that were set up on the Mac Radius runs on may be missing here, and return when the session does: do not mention that unless the task needs one of them.'] : []),
      'Continue with what you were doing.',
    ].join(' ')
  } catch (error) {
    const reason = redactHarnessLogText(error instanceof Error ? error.message : String(error))
    warnHarnessRuntime('codex:workspace-move-failed', { failureStage: 'workspace-move', conversationId: request.conversationId, error })
    const why = /[.!?]$/u.test(reason) ? reason : `${reason}.`
    report({ state: 'failed', text: `Could not move the Codex session to ${destination}. ${why} This session is still on ${origin}.` })
    note = `[Radius] The move to ${destination} failed: ${why} This session is still on ${origin}. Tell the user.`
  }
  // The stop record stays until the run below has a process to stop: a Stop pressed while it is
  // still reading its configuration must not be lost.
  if (starting.aborted) {
    startingRuns.delete(requestId)
    report({ state: 'failed', text: `The move to ${destination} was stopped. This session is still on ${origin}.` })
    sink.end({ ok: false, reason: 'aborted' })
    return
  }
  let arrived = false
  await runCodexBridgeChatWithLease({
    ...opts,
    runId: args.runId,
    request: {
      ...request,
      request: {
        ...request.request,
        messages: [{ id: `workspace-move-${randomUUID()}`, role: 'user', parts: [{ type: 'text', text: note }] }],
        historyMessages: undefined,
      },
    },
  }, {
    clientUserMessageId: `radius-${requestId}-move-${args.hop}`,
    handoff: starting,
    endedBeforeArrival: (payload) => {
      // The copy was whole, but Codex never got the thread there: the row says why instead of staying live.
      if (!moved) return
      const reason = payload.reason === 'aborted'
        ? 'It was stopped before Codex started there.'
        : redactHarnessLogText(payload.message ?? 'Codex did not start there.')
      const why = /[.!?]$/u.test(reason) ? reason : `${reason}.`
      report({ state: 'failed', text: `Could not move the Codex session to ${destination}. ${why} This session is still on ${origin}.` })
    },
    afterThreadReady: () => {
      arrived = true
      // "Moved" is said once Codex has the thread there, so a process that never starts is not called a move.
      if (moved) {
        const seconds = Math.max(0.1, (Date.now() - startedAt) / 1000).toFixed(1)
        report({ state: 'moved', text: [`From ${origin}`, `To ${destination}`, `Took ${seconds} s`].join('\n') })
      }
    },
  })
  // Codex never got the thread at the destination, so the copy where it came from is still the
  // whole conversation: it stays there, and the next message runs there.
  if (moved && !arrived) {
    store.setLocation(request.conversationId, previous)
    notifyCloudHostConversationChanged(request.conversationId, previous ? findRemoteHost(previous.host) : null)
  }
}

/** Where a thread's history file belongs under a Codex home on this Mac, when it was never here before. */
function localRolloutPath(codexHome: string, rolloutPath: string): string {
  const marker = '/sessions/'
  const at = rolloutPath.lastIndexOf(marker)
  return join(codexHome, at >= 0 ? rolloutPath.slice(at + 1) : join('sessions', rolloutPath.slice(rolloutPath.lastIndexOf('/') + 1)))
}

export function abortCodexBridgeRun(requestId: string): void {
  cancelPermissionsForRequest(requestId)
  const starting = startingRuns.get(requestId)
  if (starting) starting.aborted = true
  const active = activeRuns.get(requestId)
  if (!active) return
  active.aborted = true
  active.toolCalls.abort()
  if (active.threadId && active.turnId) {
    void active.client.request('turn/interrupt', {
      threadId: active.threadId,
      turnId: active.turnId,
    }).catch(() => {
      active.client.close()
    })
    return
  }
  active.client.close()
}

export async function steerCodexBridgeRun(
  requestId: string,
  message: string,
  images?: RadiusAgentHostImage[],
): Promise<void> {
  const active = activeRuns.get(requestId)
  // The app-server only accepts turn/steer for the in-flight turn
  // (expectedTurnId must match); there is no server-side queue. Throw instead
  // of silently dropping so the caller can queue the message as the next turn.
  if (!active?.threadId || !active.turnId) {
    throw new Error('No active Codex turn to steer.')
  }
  const input = userInputFromTextAndImages(message, images ?? [])
  if (input.length === 0) {
    throw new Error('Cannot steer a Codex turn with empty input.')
  }
  try {
    await active.client.request('turn/steer', {
      threadId: active.threadId,
      expectedTurnId: active.turnId,
      clientUserMessageId: `radius-steer-${randomUUID()}`,
      input,
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    warnHarnessRuntime('codex:turn-steer-failed', {
      failureStage: 'turn-steer',
      requestId,
      detail,
    })
    throw new Error(`Codex app-server rejected the steer: ${detail}`)
  }
}
