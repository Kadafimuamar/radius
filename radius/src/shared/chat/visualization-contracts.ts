import type { McpAppResourceContent, McpAppToolCallResult } from '@inspector/chat-core/mcp-apps'
import type {
  VisualizationIdentity,
  VisualizationPrepareFrameOptions,
  VisualizationSnapshot,
  VisualizationWidgetState,
} from '@inspector/chat-core/visualization'

export const CHAT_VISUALIZATION_SCHEME = 'radius-visualization'

export const CHAT_VISUALIZATION_LOAD = 'browser-shell:chat-visualization:load'
export const CHAT_VISUALIZATION_SAVE_STATE = 'browser-shell:chat-visualization:save-state'
export const CHAT_VISUALIZATION_PREPARE_FRAME = 'browser-shell:chat-visualization:prepare-frame'
export const CHAT_VISUALIZATION_RELEASE_FRAME = 'browser-shell:chat-visualization:release-frame'
export const CHAT_VISUALIZATION_MCP_CALL_TOOL = 'browser-shell:chat-visualization:mcp-call-tool'
export const CHAT_VISUALIZATION_MCP_READ_RESOURCE = 'browser-shell:chat-visualization:mcp-read-resource'

export interface VisualizationStateRequest {
  conversationId: string
  artifactId: string
  widgetState?: VisualizationWidgetState
  designState?: Record<string, unknown>
}

export interface VisualizationMcpCallToolRequest {
  conversationId: string
  artifactId: string
  serverId: string
  name: string
  arguments?: Record<string, unknown>
  workspacePath?: string
}

export interface VisualizationMcpReadResourceRequest {
  conversationId: string
  artifactId: string
  serverId?: string
  uri: string
  workspacePath?: string
}

export interface ChatVisualizationApi {
  load: (request: VisualizationIdentity) => Promise<VisualizationSnapshot>
  saveState: (request: VisualizationStateRequest) => Promise<void>
  prepareFrame: (request: {
    conversationId: string
    artifactId: string
    document: string
    options?: VisualizationPrepareFrameOptions
  }) => Promise<string>
  releaseFrame: (request: { conversationId: string; url: string }) => Promise<void>
  callMcpTool: (request: VisualizationMcpCallToolRequest) => Promise<McpAppToolCallResult>
  readMcpResource: (request: VisualizationMcpReadResourceRequest) => Promise<{ contents: McpAppResourceContent[] }>
}
