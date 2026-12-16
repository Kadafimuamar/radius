import type { BrowserShellRuntimeProvider } from '@shared/chat/contracts'
import type {
  AgentHarnessModelCatalogListInput,
  AgentHarnessRuntimeProviderRuntimeCatalog,
} from '@shared/agent-runtime/harness-model-catalog'

import type {
  RuntimeManagedAgentExtension,
  RuntimeManagedAgentExtensionId,
  RuntimeManagedAgentRawAdapter,
} from './types.ts'

export type AgentHarnessExtensionKind = 'agent-harness'
export type AgentHarnessCapability =
  | 'chat.turn.start'
  | 'chat.turn.steer'
  | 'chat.turn.abort'
  | 'chat.plan.respond'
  | 'browser.dynamic-tools'
  | 'permissions.radius-ui'
  /**
   * The harness can block on user questions rendered by Radius's question
   * card. Helpers for emitting/answering these prompts live in
   * `@main/lib/agent-runtime/user-questions.ts`.
   */
  | 'questions.radius-ui'
  | (string & {})

export interface AgentHarnessBinaryReference {
  agent: string
  versionSource?: string
}

export type AgentHarnessPackageSource = 'bundled' | 'installed' | 'dev'
export type InstalledAgentHarnessStatusState =
  | 'ready'
  | 'disabled'
  | 'invalid'
  | 'conflict'
  | 'unsupported-platform'
  | 'process-error'

export interface AgentHarnessExternalProcessActivation {
  type: 'external-process'
  command: string
  args?: readonly string[]
  cwd?: string
  envAllowlist?: readonly string[]
  catalogSource?: 'manifest' | 'rpc'
}

export interface AgentHarnessMainProcessActivation {
  type: 'main-process'
}

export type AgentHarnessActivation =
  | AgentHarnessMainProcessActivation
  | AgentHarnessExternalProcessActivation

export interface AgentHarnessPlatformSupport {
  platform: NodeJS.Platform | (string & {})
  arch: NodeJS.Architecture | (string & {})
  command?: string
  args?: readonly string[]
  sha256?: string
}

export interface AgentHarnessPackageVerification {
  sha256?: Record<string, string>
}

/**
 * How the transcript groups this harness's tool rows into interleaved
 * "Exploring …"/"Ran …" batches.
 *
 * - `all`: every non-plan/non-standalone tool joins the batch (codex,
 *   claude-code style)
 * - `explore-and-edits`: only explore-like and edit tools join; other tools
 *   render as their own rows (cursor style)
 *
 * Omitted → no interleaved grouping. Declared here (not via `capabilities`)
 * because it is a presentation mode, not a host-API grant. chat-turn-service
 * stamps it onto `turn.started` payloads so journals replay with the mode
 * the turn ran under.
 */
export interface AgentHarnessTranscriptCapabilities {
  interleavedTools?: 'all' | 'explore-and-edits'
}

export interface AgentHarnessManifest {
  schemaVersion: 1
  id: RuntimeManagedAgentExtensionId
  kind: AgentHarnessExtensionKind
  version: string
  entry: string
  activation?: AgentHarnessActivation
  runtime: {
    provider: BrowserShellRuntimeProvider
    rawAdapter: RuntimeManagedAgentRawAdapter
    label?: string
    harness?: string
    transcript?: AgentHarnessTranscriptCapabilities
  }
  capabilities?: readonly AgentHarnessCapability[]
  binaries?: readonly AgentHarnessBinaryReference[]
  platforms?: readonly AgentHarnessPlatformSupport[]
  verification?: AgentHarnessPackageVerification
  runtimeCatalog?: AgentHarnessRuntimeProviderRuntimeCatalog
}

export type AgentHarnessHostLogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface AgentHarnessHostApi {
  apiVersion: 1
  environment: 'main'
  extensionId: RuntimeManagedAgentExtensionId
  hasCapability(capability: AgentHarnessCapability): boolean
  requireCapability(capability: AgentHarnessCapability): void
  log(level: AgentHarnessHostLogLevel, message: string, details?: Record<string, unknown>): void
}

export interface AgentHarnessExtensionModule {
  activate(host: AgentHarnessHostApi, manifest: AgentHarnessManifest): RuntimeManagedAgentExtension
}

export interface BundledAgentHarnessExtensionDefinition {
  turnHost?: RuntimeManagedAgentExtension['turnHost']
  manifestYaml: string
  module: AgentHarnessExtensionModule
  sourceLabel: string
  modelCatalog?(input?: AgentHarnessModelCatalogListInput): AgentHarnessRuntimeProviderRuntimeCatalog
}

export type AgentHarnessTrustLevel = 'bundled' | 'dev' | 'signed'
export type AgentHarnessActivationMode = 'main-process-bundled' | 'external-process-required'

export interface AgentHarnessExtensionDescriptor {
  manifest: AgentHarnessManifest
  manifestPath?: string
  extensionRoot?: string
  sourceLabel: string
  trustLevel: AgentHarnessTrustLevel
  activationMode: AgentHarnessActivationMode
  packageSource?: AgentHarnessPackageSource
  disabled?: boolean
  modelCatalog?(input?: AgentHarnessModelCatalogListInput): AgentHarnessRuntimeProviderRuntimeCatalog
}

export interface InstalledAgentHarnessStatus {
  id: RuntimeManagedAgentExtensionId
  provider?: BrowserShellRuntimeProvider
  source: AgentHarnessPackageSource
  state: InstalledAgentHarnessStatusState
  label?: string
  message?: string
  extensionRoot?: string
  manifestPath?: string
  trustLevel?: AgentHarnessTrustLevel
}
