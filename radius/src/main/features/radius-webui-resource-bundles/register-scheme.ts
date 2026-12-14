import { app, protocol } from 'electron'

import { BROWSER_SHELL_FILE_PREVIEW_SCHEME } from '@main/lib/files/file-preview-stream'
import { RADIUS_WEBUI_PRIVILEGED_SCHEME } from '@shared/radius-webui-resource-bundles'
import { CHAT_VISUALIZATION_SCHEME } from '@shared/chat/visualization-contracts'

let registered = false

/**
 * Declare Radius's internal resource schemes before Electron becomes ready.
 *
 * Route handlers and bridge allowlists remain session-scoped and are installed
 * after ready by the resource-bundle loader. Chromium security privileges are
 * process-global and must exist before any profile can navigate to `radius://`
 * or stream an authenticated local preview.
 */
export function registerRadiusWebUiSchemeBeforeReady(): void {
  if (registered) return
  if (app.isReady()) {
    throw new Error('Radius WebUI scheme registration must run before app is ready')
  }
  protocol.registerSchemesAsPrivileged([
    RADIUS_WEBUI_PRIVILEGED_SCHEME,
    { scheme: CHAT_VISUALIZATION_SCHEME, privileges: { standard: true, secure: true } },
    {
      scheme: BROWSER_SHELL_FILE_PREVIEW_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
    // radius-app-view is owned by the native app-tab primitive in all processes.
    // Do not re-register it or broaden its privileges from JavaScript.
  ])
  registered = true
}
