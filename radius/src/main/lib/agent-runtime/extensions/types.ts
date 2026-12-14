import type { AgentEvent, CanonicalRadiusEventInput } from '@inspector/chat-core'
import type { TurnRuntimeDiagnostic } from '@main/lib/observability/agent-turn-diagnostics'
import type {
  BrowserShellChatEndPayload,
  BrowserShellPermissionReplyPayload,
  BrowserShellPlanReplyPayload,
  BrowserShellPlanReplyResponse,
  BrowserShellChatStartRequest,
  BrowserShellRuntimeProvider,
} from '@shared/chat/contracts'
import type {
  RadiusAgentHostBrowserHarnessControlLease,
  RadiusAgentHostBrowserHarnessRpcConfig,
  RadiusAgentHostImage,
} from '@shared/agent-runtime/agent-host-contracts'
import type {
  AgentHarnessModelCatalogListInput,
  AgentHarnessRuntimeProviderModelCatalog,
} from '@shared/agent-runtime/harness-model-catalog'
import type { AgentHarnessSlashCommand } from '@shared/agent-runtime/harness-slash-commands'
import type {
  AgentHarnessProcessAppHtmlGenerateParams,
  AgentHarnessProcessAppHtmlOutput,
} from '@shared/agent-runtime/agent-harness-process-protocol'
import type {
  BrowserShellAgentCredentialSource,
  BrowserShellAgentCredentialType,
} from '@shared/agent-auth/contracts'

export type RuntimeManagedAgentExtensionId = 'pi' | 'codex' | 'claude-code' | (string & {})
export type RuntimeManagedAgentRawAdapter = 'pi' | 'codex' | 'claude-code' | (string & {})
export type RuntimeAgentCanonicalEventInput = Omit<
  CanonicalRadiusEventInput,
  'conversationId' | 'turnId' | 'seq' | 'source' | 'runId'
> & {
  runId?: string
  source?: CanonicalRadiusEventInput['source']
}

export type RuntimeAgentConversationTitleSource =
  | 'harness-native'
  | 'harness-generated'
  | 'harness-preview'
  | (string & {})

export type RuntimeAgentConversationTitleReplacePolicy =
  | 'if-generic'
  | 'if-not-user'
  | 'always'

export interface RuntimeAgentConversationTitleUpdate {
  title: string
  source?: RuntimeAgentConversationTitleSource
  replacePolicy?: RuntimeAgentConversationTitleReplacePolicy
  raw?: unknown
}

export interface RuntimeAgentTurnSink {
  /** The provider has an active native turn that can accept steering. */
  readyForSteer?(): void
  reportDiagnostic?(signal: TurnRuntimeDiagnostic): void
  emitEvent(event: AgentEvent, modelId: string): void
  emitCanonicalEvents?(events: RuntimeAgentCanonicalEventInput[], modelId: string): void
  updateConversationTitle?(update: RuntimeAgentConversationTitleUpdate): void
  end(payload: BrowserShellChatEndPayload): void
  authFallback(message: string): void
}

export interface RuntimeAgentTurnStartInput {
  requestId: string
  chatId: string
  cwd: string
  environment?: Record<string, string>
  /** Main-process decrypted values; ephemeral and never renderer-visible. */
  secretValues?: Record<string, string>
  request: BrowserShellChatStartRequest
  runId?: string
  sink: RuntimeAgentTurnSink
  browserHarnessControlLease?: RadiusAgentHostBrowserHarnessControlLease
  browserHarnessRpc?: RadiusAgentHostBrowserHarnessRpcConfig
  /** Trusted effective Radius product skill files resolved by the main process. */
  radiusProductSkillPaths?: string[]
  /** Trusted local Claude plugin roots for the effective Radius product skills. */
  radiusProductSkillPluginPaths?: string[]
}

export interface RuntimeAgentTurnSteerInput {
  requestId: string
  message: string
  /** File references/previews are prepared into message before reaching the harness. */
  images?: RadiusAgentHostImage[]
}

export interface RuntimeAgentTurnAbortInput {
  requestId: string
}

export interface RuntimeAgentAppHtmlInput extends AgentHarnessProcessAppHtmlGenerateParams {
  signal: AbortSignal
}

export type RuntimeAgentAppHtmlOutput = AgentHarnessProcessAppHtmlOutput

/** Restricted, ephemeral generation; never a chat turn or a browser/tool grant. */
export interface RuntimeAgentAppHtmlCapability {
  /** Protocol version only; not a claim that a particular native profile is available. */
  version: 1
  /** No inference, downloads or login UI. Checks native authentication and all
   * restrictions for this auth/budget policy; throws a sanitized error if unavailable.
   * Absence is NOT a supported/available generation lane. */
  check?(policy: import('@shared/agent-runtime/agent-harness-process-protocol').AgentHarnessProcessAppHtmlPolicy): Promise<void>
  /** Explicit negotiation: older budget-only workers must not receive subscription work. */
  subscriptionAuth?: true
  /** Settles after native cleanup, including cancellation. Unsupported runtimes fail closed. */
  generate(input: RuntimeAgentAppHtmlInput): Promise<RuntimeAgentAppHtmlOutput>
}

export type RuntimeAgentPlanResponseInput = BrowserShellPlanReplyPayload
export type RuntimeAgentPlanResponseResult = Extract<BrowserShellPlanReplyResponse, { ok: true }>

export interface RuntimeAgentPlanController {
  respond(input: RuntimeAgentPlanResponseInput): Promise<RuntimeAgentPlanResponseResult> | RuntimeAgentPlanResponseResult
}

export interface RuntimeAgentPermissionController {
  /** True only when the reply matched and settled an in-flight harness prompt. */
  respond(input: BrowserShellPermissionReplyPayload): Promise<boolean> | boolean
}

export interface RuntimeAgentAuthStatusInput {
  setupLaneId?: string
  secretValues?: Record<string, string>
}

export interface RuntimeAgentAuthApiKeyInput {
  setupLaneId: string
  apiKey: string
}

export interface RuntimeAgentAuthClearInput {
  setupLaneId: string
}

export interface RuntimeAgentAuthStatus {
  connected: boolean
  credentialSource: BrowserShellAgentCredentialSource
  credentialType: BrowserShellAgentCredentialType
  description?: string
  providerLabel?: string
  authLabel?: string
  canClear?: boolean
}

export interface RuntimeAgentAuthSaveResult {
  modelCatalog?: AgentHarnessRuntimeProviderModelCatalog
}

export interface RuntimeAgentAuthController {
  status(input?: RuntimeAgentAuthStatusInput): Promise<RuntimeAgentAuthStatus> | RuntimeAgentAuthStatus
  saveApiKey?(input: RuntimeAgentAuthApiKeyInput): Promise<RuntimeAgentAuthSaveResult | void> | RuntimeAgentAuthSaveResult | void
  clear?(input: RuntimeAgentAuthClearInput): Promise<void> | void
}

export type RuntimeAgentSettingsFieldValue = string | number | boolean | null

export interface RuntimeAgentSettingsStatusInput {
  setupLaneId?: string
  secretValues?: Record<string, string>
}

export interface RuntimeAgentSettingsSubmitInput {
  setupLaneId: string
  values: Record<string, RuntimeAgentSettingsFieldValue>
  secretValues?: Record<string, string>
}

export interface RuntimeAgentSettingsClearInput {
  setupLaneId: string
}

export interface RuntimeAgentSettingsExecuteInput {
  actionId: string
  setupLaneId?: string
  signal?: AbortSignal
}

export type RuntimeAgentSettingsStatus = RuntimeAgentAuthStatus
export type RuntimeAgentSettingsSubmitResult = RuntimeAgentAuthSaveResult

export interface RuntimeAgentSettingsExecuteResult extends RuntimeAgentSettingsSubmitResult {
  openFilePath?: string
}

export interface RuntimeAgentSettingsController {
  status?(input?: RuntimeAgentSettingsStatusInput): Promise<RuntimeAgentSettingsStatus> | RuntimeAgentSettingsStatus
  submit?(input: RuntimeAgentSettingsSubmitInput): Promise<RuntimeAgentSettingsSubmitResult | void> | RuntimeAgentSettingsSubmitResult | void
  clear?(input: RuntimeAgentSettingsClearInput): Promise<void> | void
  execute?(input: RuntimeAgentSettingsExecuteInput): Promise<RuntimeAgentSettingsExecuteResult | void> | RuntimeAgentSettingsExecuteResult | void
}

/**
 * Opt-in stale-resume advice for a harness. When declared, Radius warns before a
 * send that would resume a long-idle, large conversation whose re-ingestion is
 * billed against subscription usage limits (mirrors the Claude Code CLI's
 * stale-session warning). Harnesses without the block never warn.
 */
export interface RuntimeAgentResumeCapability {
  policy: {
    /** Warn only when the conversation has been idle at least this long. */
    staleAfterMinutes: number
    /** Warn only when the estimated transcript is at least this many tokens. */
    minEstimatedTokens: number
  }
  /**
   * Whether a resume would actually bill against subscription usage limits
   * (e.g. Claude subscription OAuth vs. an API key). Must be cheap — this runs
   * on the send path, so no CLI probes or network calls.
   */
  billsAgainstUsageLimits(): Promise<boolean> | boolean
  /**
   * Slash command that compacts the session before resuming (e.g. '/compact').
   * Omit when the harness has no summarize-first affordance; the warning then
   * offers only proceed/cancel.
   */
  summarizeCommand?: string
}

export interface RuntimeManagedAgentExtension {
  id: RuntimeManagedAgentExtensionId
  provider: BrowserShellRuntimeProvider
  rawAdapter: RuntimeManagedAgentRawAdapter
  metadata?: {
    label?: string
    harness?: string
  }
  resume?: RuntimeAgentResumeCapability
  appHtml?: RuntimeAgentAppHtmlCapability
  models?: {
    list(input?: AgentHarnessModelCatalogListInput): AgentHarnessRuntimeProviderModelCatalog
    /**
     * Fetch the live per-account catalog using the harness's own resolved
     * credentials. Rejects when no credential is configured or the upstream
     * request fails; the host decides when to call and caches the result.
     */
    fetch?(input?: AgentHarnessModelCatalogListInput): Promise<AgentHarnessRuntimeProviderModelCatalog>
  }
  /**
   * Slash commands the harness elevates into the composer `/` popup. When
   * present, the registry stamps the result onto the provider's runtime
   * catalog (overriding any `commands` the catalog factory or manifest
   * declared), so the renderer sees one merged list per provider. Return only
   * curated commands — never TUI-only CLI commands Radius can't deliver.
   * Harnesses whose commands are static can skip this facet and declare them
   * directly on their runtime catalog / manifest `runtimeCatalog.commands`.
   */
  commands?: {
    list(input?: AgentHarnessModelCatalogListInput): readonly AgentHarnessSlashCommand[]
  }
  settings?: RuntimeAgentSettingsController
  auth?: RuntimeAgentAuthController
  /** Relay Radius permission/question decisions into this harness process. */
  permissions?: RuntimeAgentPermissionController
  /** Native plan review/continuation controller owned by this harness. */
  plan?: RuntimeAgentPlanController
  turn: {
    start(input: RuntimeAgentTurnStartInput): Promise<void>
    /**
     * Deliver a user message into the in-flight turn.
     *
     * Contract: resolve only once the harness has actually accepted the
     * message into the live turn's context; throw when it cannot (turn
     * already ended, harness rejected it, no session). Omit entirely when
     * the provider cannot steer. Never resolve without delivering, drop the
     * message, or substitute a notice — the chat turn service treats a
     * rejection as "not delivered" and re-delivers the message as the next
     * turn, so faking success here is the only way to lose user input.
     */
    steer?(input: RuntimeAgentTurnSteerInput): Promise<void> | void
    abort(input: RuntimeAgentTurnAbortInput): Promise<void> | void
  }
}
