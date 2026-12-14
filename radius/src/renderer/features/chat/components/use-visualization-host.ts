import * as React from 'react'
import type { VisualizationHost, VisualizationIdentity } from '@inspector/chat-core/visualization'
import { RADIUS_INTERACTION_DURATION_MS } from '@shared/ui-motion'

export function useVisualizationHost(
  conversationId: string | undefined,
  sendFollowUp: ((prompt: string) => void | Promise<unknown>) | undefined,
  openLink: (href: string) => boolean,
  workspacePath?: string,
): VisualizationHost | undefined {
  return React.useMemo(() => conversationId ? {
    conversationId,
    ...(workspacePath ? { workspacePath } : {}),
    interactionDurationMs: RADIUS_INTERACTION_DURATION_MS,
    viewportSelector: '[data-browser-shell-chat-presentation]',
    load: async (sourceId, reference) => {
      if (!window.browserShell?.visualizations) throw new Error('Visualization support requires the updated Radius host. Restart Radius after building.')
      const identity: VisualizationIdentity = {
        conversationId,
        sourceId,
        path: reference.path,
        ...(workspacePath ? { workspacePath } : {}),
        ...(reference.kind === 'skill-ui' ? {
          kind: 'skill-ui',
          renderer: reference.renderer,
          data: reference.data,
        } : reference.kind === 'mcp-app' ? {
          kind: 'mcp-app',
          mcpApp: {
            serverId: reference.serverId,
            toolName: reference.toolName,
            callId: reference.callId,
            resourceUri: reference.resourceUri,
            toolInput: reference.toolInput,
            toolResult: reference.toolResult,
          },
        } : {}),
      }
      return window.browserShell.visualizations.load(identity)
    },
    saveWidgetState: (artifactId, widgetState) => window.browserShell.visualizations.saveState({ conversationId, artifactId, widgetState }),
    saveDesignState: (artifactId, designState) => window.browserShell.visualizations.saveState({ conversationId, artifactId, designState }),
    prepareFrame: (artifactId, document, options) => window.browserShell.visualizations.prepareFrame({
      conversationId,
      artifactId,
      document,
      ...(options ? { options } : {}),
    }),
    releaseFrame: url => window.browserShell.visualizations.releaseFrame({ conversationId, url }),
    callMcpTool: request => window.browserShell.visualizations.callMcpTool({
      conversationId,
      artifactId: request.artifactId,
      serverId: request.serverId,
      name: request.name,
      arguments: request.arguments,
      ...(workspacePath ? { workspacePath } : {}),
    }),
    readMcpResource: request => window.browserShell.visualizations.readMcpResource({
      conversationId,
      artifactId: request.artifactId,
      serverId: request.serverId,
      uri: request.uri,
      ...(workspacePath ? { workspacePath } : {}),
    }),
    openExternal: href => { if (!openLink(href)) throw new Error('This chat surface cannot open the link.') },
    sendFollowUp: async prompt => {
      if (!sendFollowUp) throw new Error('Follow-ups are unavailable in this chat surface.')
      return sendFollowUp(prompt)
    },
  } : undefined, [conversationId, sendFollowUp, openLink, workspacePath])
}
