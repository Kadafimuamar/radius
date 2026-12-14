import * as mcpAppsModule from '@inspector/chat-core/mcp-apps'
import * as visualizationModule from '@inspector/chat-core/visualization'
import type { McpUiPermissions, McpUiResourceCsp } from '@inspector/chat-core/mcp-apps'
import type { VisualizationKind } from '@inspector/chat-core/visualization'

const {
  buildMcpAppCsp,
  buildMcpAppPermissionsPolicy,
  MCP_APP_ZERO_NETWORK_CSP,
} = (Reflect.get(mcpAppsModule, 'default') ?? mcpAppsModule) as typeof mcpAppsModule
const { VISUALIZATION_CSP } = (Reflect.get(visualizationModule, 'default') ?? visualizationModule) as typeof visualizationModule

const FRAME_ANCESTORS = "frame-ancestors 'self' radius: browser-shell: chrome-extension: file: http://localhost:* http://127.0.0.1:*"
const LEGACY_PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), clipboard-read=(), clipboard-write=()'

export interface VisualizationFrameSecurityPolicy {
  kind?: VisualizationKind
  csp?: McpUiResourceCsp
  permissions?: McpUiPermissions
}

export function resolveFrameSecurityHeaders(policy?: VisualizationFrameSecurityPolicy): {
  csp: string
  permissionsPolicy: string
} {
  const kind = policy?.kind ?? 'visualize'
  if (kind === 'skill-ui') {
    // User-defined skill UIs never receive external network egress, so local
    // workspace/screenshot assets served from `/asset/<id>` cannot be exfiltrated.
    return {
      csp: `${MCP_APP_ZERO_NETWORK_CSP}; sandbox allow-scripts; ${FRAME_ANCESTORS}`,
      permissionsPolicy: buildMcpAppPermissionsPolicy(policy?.permissions),
    }
  }
  if (kind === 'mcp-app') {
    return {
      csp: `${buildMcpAppCsp(policy?.csp)}; sandbox allow-scripts; ${FRAME_ANCESTORS}`,
      permissionsPolicy: buildMcpAppPermissionsPolicy(policy?.permissions),
    }
  }
  return {
    csp: `${VISUALIZATION_CSP}; sandbox allow-scripts; ${FRAME_ANCESTORS}`,
    permissionsPolicy: LEGACY_PERMISSIONS_POLICY,
  }
}
