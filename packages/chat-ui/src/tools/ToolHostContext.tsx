/**
 * Host-injected services for the shared tool view renderer.
 *
 * Each chat host (desktop Electron app, browser shell, future surfaces)
 * provides a `ToolHostContext` value with their own MCP approval flow,
 * "open in editor" affordance, screenshot/navigate adapters, and chat
 * streaming state. Tool views read from `useToolHostContext()` instead
 * of importing from app-specific paths so the same components work in
 * every host.
 *
 * Sane defaults are provided for every field. A view rendered without
 * a provider still renders correctly (just without host-only chrome).
 */

import * as React from 'react'
import type { Components } from 'react-markdown'
import type { VisualizationHost } from '@inspector/chat-core/visualization'

import type { AgentPermissionDecisionId, AgentPlanProposal } from '@inspector/chat-core'
import type { BrowserToolTargetInfo } from '@inspector/chat-core/agent/browser-harness'
import type { AssistantMarkdownFileLink } from '../markdown/assistantMarkdownComponents'

import type { McpApprovalMode } from './Mcp'

/** Pending MCP tool call awaiting user approval. */
export interface ToolHostMcpPendingToolCall {
  callId: string
  runId: string
  serverId: string
  serverName: string
  toolName: string
  args: Record<string, unknown>
  requestedAtMs: number
}

/** Image data extracted from an MCP tool result for preview modals. */
export interface ToolHostImage {
  data: string
  mimeType: string
}

export interface ToolHostPlanReply {
  proposal: AgentPlanProposal
  actionId: string
  markdown: string
  guidance?: string
  editedMarkdown?: string
}

/** Optional render function for "open in editor" affordance on file paths. */
export type OpenInEditor = (filePath: string, options?: {
  workspacePath?: string
}) => void | Promise<void>

export type RenderOpenInEditor = (filePath: string, options?: {
  workspacePath?: string
  variant?: 'button' | 'link'
  size?: 'sm' | 'md'
  showLabel?: boolean
  className?: string
  children?: React.ReactNode
}) => React.ReactNode

/** Radius-specific (desktop only) view renderers. */
export interface InspectorToolRenderers {
  isNavigateTool?(toolName?: string): boolean
  isVisualTool?(toolName?: string): boolean
  renderNavigate?(args: {
    url?: string
    isRunning: boolean
    resultText?: string
  }): React.ReactNode
  renderScreenshot?(args: {
    images: ToolHostImage[]
    resultText: string
    isRunning: boolean
    onImageClick?: (image: ToolHostImage) => void
  }): React.ReactNode
  /**
   * Hook-like getter the McpView calls to extract resolved screenshot
   * images out of an MCP tool result. Desktop wires this through
   * `useInspectorScreenshots`. Default returns just the raw text.
   */
  useInspectorScreenshotData?(input: {
    toolName?: string
    result: unknown
    isCompleted: boolean
  }): { resultText: string; resultImages: ToolHostImage[] }
}

export interface ToolHostContextValue {
  visualization?: VisualizationHost
  /** True while the agent is actively streaming. Drives spinner / shimmer. */
  isGlobalStreaming: boolean
  /** Minimum time between routine tool labels. Hosts can opt into slower sampling. */
  activityLabelIntervalMs?: 1000 | 3500
  /**
   * Brand mark id for a harness provider (from the harness runtime catalog's
   * `brand` field) — drives the mark on subagent/question rows. Hosts that
   * don't wire it fall back to the quarantined legacy name mapping.
   */
  brandForProvider?: (provider?: string) => string | undefined
  /** Active MCP tool calls awaiting user approval. */
  pendingMcpToolCalls: ToolHostMcpPendingToolCall[]
  /** User approves a single MCP tool call. */
  approveTool?: (callId: string, runId: string) => void
  /** User skips a single MCP tool call. */
  skipTool?: (callId: string, runId: string) => void
  /** User cancels an MCP tool call. */
  cancelTool?: (callId: string, runId: string) => void
  /** User approves all pending MCP tool calls in this run. */
  approveAllTools?: (runId: string) => void
  /** Current MCP approval mode. */
  approvalMode: McpApprovalMode
  /** Persist a new MCP approval mode preference. */
  setApprovalMode?: (mode: McpApprovalMode) => void
  /** Workspace cwd, used for "open in editor" link wiring. */
  workspacePath?: string
  /**
   * Renders host-specific "open in editor" affordance. When undefined,
   * tool views render the file path as plain text.
   */
  renderOpenInEditor?: RenderOpenInEditor
  /** Opens a file in the host editor without rendering host chrome. */
  openInEditor?: OpenInEditor
  /** Open an image in the host's image preview modal. */
  onPreviewImage?: (image: ToolHostImage) => void
  /** Host-specific markdown href normalization, e.g. local file links. */
  normalizeMarkdownHref?: (href: string) => string
  resolveMarkdownImageSrc?: (src: string) => string | null | Promise<string | null>
  /** Host-specific markdown file-link detection after href normalization. */
  fileLinkFromMarkdownHref?: (href: string, normalizedHref: string) => AssistantMarkdownFileLink | null
  /** Opens a normalized markdown file link through the host's tab router. */
  openMarkdownFileHref?: (href: string) => boolean
  /** Opens any chat link through the host's origin-aware tab router. */
  openLinkHref?: (href: string) => boolean
  /** Renders a host-resolved favicon for browser activity. */
  renderBrowserActivityIcon?: (args: {
    target: BrowserToolTargetInfo
    className?: string
  }) => React.ReactNode
  /** Warm icon data for collapsed tool rows without mounting their contents. */
  preloadBrowserActivityIcons?: (targets: readonly BrowserToolTargetInfo[]) => void
  /** Radius-specific view overrides (desktop only). */
  inspector?: InspectorToolRenderers
  /** Markdown renderers for compact tool surfaces (TaskView). */
  compactMarkdownComponents?: Partial<Components>
  /** Optional shimmer style override; defaults to chat-ui's shimmerTextStyles. */
  shimmerStyle?: React.CSSProperties
  /**
   * Reply to an agent permission prompt the runner attached to a
   * pending tool call. Hosts wire this to their IPC channel; when
   * undefined, the approval card renders disabled buttons (so we
   * still indicate the gate without offering a non-functional click).
   */
  onPermissionReply?: (args: {
    permissionId: string
    requestId: string
    decision: AgentPermissionDecisionId
    guidance?: string
    /** Question-card replies: provider answer key (or question text) → chosen answer. */
    answers?: Record<string, string>
  }) => void | Promise<{ ok: true } | { ok: false; error: string }>
  /** Relay a native plan action to the originating harness. */
  onPlanReply?: (args: ToolHostPlanReply) => void | Promise<void>
}

const defaultValue: ToolHostContextValue = {
  isGlobalStreaming: false,
  pendingMcpToolCalls: [],
  approvalMode: 'run_everything',
}

/**
 * Default no-op screenshot extractor. Hosts that don't wire an inspector
 * implementation get plain-text MCP result content with no images.
 */
export function useDefaultInspectorScreenshotData(): { resultText: string; resultImages: ToolHostImage[] } {
  return { resultText: '', resultImages: [] }
}

const ToolHostContext = React.createContext<ToolHostContextValue>(defaultValue)
ToolHostContext.displayName = 'ToolHostContext'

export interface ToolHostProviderProps {
  value: ToolHostContextValue
  children: React.ReactNode
}

export function ToolHostProvider({ value, children }: ToolHostProviderProps) {
  return <ToolHostContext.Provider value={value}>{children}</ToolHostContext.Provider>
}

export function useToolHostContext(): ToolHostContextValue {
  return React.useContext(ToolHostContext)
}
