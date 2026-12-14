import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import {
  CHAT_VISUALIZATION_LOAD,
  CHAT_VISUALIZATION_MCP_CALL_TOOL,
  CHAT_VISUALIZATION_MCP_READ_RESOURCE,
  CHAT_VISUALIZATION_PREPARE_FRAME,
  CHAT_VISUALIZATION_RELEASE_FRAME,
  CHAT_VISUALIZATION_SAVE_STATE,
  type ChatVisualizationApi,
  type VisualizationMcpCallToolRequest,
  type VisualizationMcpReadResourceRequest,
  type VisualizationStateRequest,
} from '@shared/chat/visualization-contracts'
import type { VisualizationIdentity } from '@inspector/chat-core/visualization'
import type { ChatStorage } from './chat-storage-contracts'
import {
  guardVisualizationNavigation,
  prepareVisualizationFrame,
  registerVisualizationProtocolForSession,
  releaseVisualizationFrame,
} from './chat-visualization-protocol'
import { mcpAppsManager, type McpAppsManager } from '../mcp/mcp-apps-manager'

function assertChatFrame(event: IpcMainInvokeEvent): void {
  // In particular, the opaque-origin visualization child must never call IPC.
  const owner = BrowserWindow.fromWebContents(event.sender)
  if (!owner || owner.webContents !== event.sender || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('Visualization storage is only available to the chat host.')
  }
}

export type ChatVisualizationStorageDeps = Pick<
  ChatStorage,
  | 'loadVisualization'
  | 'captureMcpAppVisualization'
  | 'readVisualizationAssets'
  | 'getVisualizationMcpServer'
  | 'saveVisualization'
>

export function registerChatVisualizationHandlers(
  store: ChatVisualizationStorageDeps,
  mcpManager: Pick<McpAppsManager, 'fetchUiResource' | 'callAppTool' | 'readAppResource'> = mcpAppsManager,
): void {
  ipcMain.handle(CHAT_VISUALIZATION_LOAD, async (event, identity: VisualizationIdentity) => {
    assertChatFrame(event)
    try {
      return await store.loadVisualization(identity)
    } catch (error) {
      if (identity?.kind !== 'mcp-app' || !identity.mcpApp) throw error
      const fetched = await mcpManager.fetchUiResource({
        serverId: identity.mcpApp.serverId,
        resourceUri: identity.mcpApp.resourceUri,
        workspacePath: identity.workspacePath,
      })
      return store.captureMcpAppVisualization({
        conversationId: identity.conversationId,
        sourceId: identity.sourceId,
        path: identity.path,
        serverId: identity.mcpApp.serverId,
        toolName: identity.mcpApp.toolName,
        callId: identity.mcpApp.callId,
        resourceUri: identity.mcpApp.resourceUri,
        html: fetched.html,
        mimeType: fetched.mimeType,
        uiMeta: fetched.uiMeta,
        toolInput: identity.mcpApp.toolInput,
        toolResult: identity.mcpApp.toolResult,
      })
    }
  })
  ipcMain.handle(CHAT_VISUALIZATION_SAVE_STATE, (event, request: VisualizationStateRequest) => {
    assertChatFrame(event)
    return store.saveVisualization(request)
  })
  ipcMain.handle(CHAT_VISUALIZATION_PREPARE_FRAME, async (event, request: Parameters<ChatVisualizationApi['prepareFrame']>[0]) => {
    assertChatFrame(event)
    await store.saveVisualization({ conversationId: request.conversationId, artifactId: request.artifactId })
    const rawAssets = await store.readVisualizationAssets(request.conversationId, request.artifactId)
    const assets: Record<string, { mimeType: string; data: Buffer }> = {}
    for (const [assetId, entry] of Object.entries(rawAssets)) {
      assets[assetId] = { mimeType: entry.mimeType, data: Buffer.from(entry.data) }
    }
    assertChatFrame(event)
    registerVisualizationProtocolForSession(event.sender.session)
    guardVisualizationNavigation(event.sender)
    return prepareVisualizationFrame(request.conversationId, request.document, {
      kind: request.options?.kind,
      csp: request.options?.csp,
      permissions: request.options?.permissions,
      assets,
    })
  })
  ipcMain.handle(CHAT_VISUALIZATION_RELEASE_FRAME, (event, request: Parameters<ChatVisualizationApi['releaseFrame']>[0]) => {
    assertChatFrame(event)
    releaseVisualizationFrame(request.conversationId, request.url)
  })
  ipcMain.handle(CHAT_VISUALIZATION_MCP_CALL_TOOL, async (event, request: VisualizationMcpCallToolRequest) => {
    assertChatFrame(event)
    // Authoritative server lookup from persisted artifact prevents a renderer
    // from redirecting an app view's tool call to a different MCP server.
    const authoritativeServerId = await store.getVisualizationMcpServer(request.conversationId, request.artifactId)
    if (!authoritativeServerId) {
      throw new Error('This view is not bound to an MCP App server.')
    }
    return mcpManager.callAppTool({
      serverId: authoritativeServerId,
      name: request.name,
      arguments: request.arguments,
      workspacePath: request.workspacePath,
    })
  })
  ipcMain.handle(CHAT_VISUALIZATION_MCP_READ_RESOURCE, async (event, request: VisualizationMcpReadResourceRequest) => {
    assertChatFrame(event)
    if (request.uri.startsWith('asset://')) {
      const assetId = decodeURIComponent(request.uri.slice('asset://'.length))
      const rawAssets = await store.readVisualizationAssets(request.conversationId, request.artifactId)
      const asset = rawAssets[assetId]
      if (!asset) throw new Error(`Asset not found: ${request.uri}`)
      return {
        contents: [{
          uri: request.uri,
          mimeType: asset.mimeType,
          blob: Buffer.from(asset.data).toString('base64'),
        }],
      }
    }
    const authoritativeServerId = await store.getVisualizationMcpServer(request.conversationId, request.artifactId)
    if (!authoritativeServerId) {
      throw new Error('This view is not bound to an MCP App server.')
    }
    return mcpManager.readAppResource({
      serverId: authoritativeServerId,
      uri: request.uri,
      workspacePath: request.workspacePath,
    })
  })
}
