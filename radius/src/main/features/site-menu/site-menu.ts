// Browser-shell main-process glue for the native site / page-info menu.
//
// Wires `browser-shell:site-menu:show` IPC from the renderer through to
// the macOS NSMenu bridge in `native-settings-bridge.ts`. The native
// menu is anchored to the address-bar trigger button via the renderer-
// supplied screen point. The user's chosen action token flows back as
// the IPC return value, which the renderer translates into a `cv.*`
// namespace call (cookies/storage/contentSettings/clipboard) so the menu
// stays a thin presentation layer over real browser state.

import { BrowserWindow, ipcMain } from 'electron'

import {
  SITE_MENU_SHOW_CERTIFICATE_CHANNEL,
  SITE_MENU_SHOW_CHANNEL,
  type SiteMenuShowCertificateRequest,
  type SiteMenuShowCertificateResponse,
  type SiteMenuShowRequest,
  type SiteMenuShowResponse,
} from '@shared/site-menu/contracts'
import { certificateChainDer, certificateForTab } from '@main/features/site-menu/site-certificate'
import { createMacNativeSettingsBridge } from '@main/features/settings/native-settings-bridge'
import { getNativeBrowserShellBridge } from '@main/features/native-shell/native-browser-shell-bridge'
import { getNativeBrowserShellIdForWebContents } from '@main/features/native-shell/native-browser-shell'

export function registerSiteMenuHandlers(): void {
  const bridge = createMacNativeSettingsBridge()
  const nativeShellBridge = getNativeBrowserShellBridge()

  ipcMain.handle(
    SITE_MENU_SHOW_CHANNEL,
    (event, request: SiteMenuShowRequest): SiteMenuShowResponse => {
      const normalizedRequest: SiteMenuShowRequest = {
        presentation: request?.presentation === 'page-actions' ? 'page-actions' : undefined,
        pageActionsSessionId: typeof request?.pageActionsSessionId === 'string'
          ? request.pageActionsSessionId.slice(0, 128) : undefined,
        siteControls: request?.siteControls ? {
          adsBlocked: typeof request.siteControls.adsBlocked === 'boolean' ? request.siteControls.adsBlocked : null,
          autoPip: typeof request.siteControls.autoPip === 'boolean' ? request.siteControls.autoPip : null,
          developerMode: typeof request.siteControls.developerMode === 'boolean' ? request.siteControls.developerMode : null,
        } : undefined,
        sourceTabId: Number.isInteger(request?.sourceTabId) && Number(request.sourceTabId) > 0
          ? Number(request.sourceTabId)
          : undefined,
        sourceCellId: request?.sourceCellId === null
          ? null
          : typeof request?.sourceCellId === 'string'
            ? request.sourceCellId.slice(0, 256)
            : undefined,
        url: String(request?.url ?? ''),
        host: String(request?.host ?? ''),
        secure: Boolean(request?.secure),
        adsBlocked: Boolean(request?.adsBlocked),
        autoPip: Boolean(request?.autoPip),
        threatProtection: request?.threatProtection
          ? {
              enabled: Boolean(request.threatProtection.enabled),
              threatRuleCount: Number(request.threatProtection.threatRuleCount) || 0,
              allowRuleCount: Number(request.threatProtection.allowRuleCount) || 0,
              lookalikeTargetCount: Number(request.threatProtection.lookalikeTargetCount) || 0,
              visitedLookalikeTargetCount:
                Number(request.threatProtection.visitedLookalikeTargetCount) || 0,
            }
          : undefined,
        screenX: Number(request?.screenX) || 0,
        screenY: Number(request?.screenY) || 0,
      }

      const nativeShellId = getNativeBrowserShellIdForWebContents(event.sender)
      if (
        process.env.RADIUS_SWIFT_SITE_MENU !== '0' &&
        nativeShellId &&
        nativeShellBridge.isSiteMenuAvailable()
      ) {
        const response = nativeShellBridge.showSiteMenu(nativeShellId, normalizedRequest)
        if (response) return response
        if (normalizedRequest.sourceTabId !== undefined) return { action: null }
      }

      if (normalizedRequest.presentation === 'page-actions' || !bridge.isAvailable()) return { action: null }

      try {
        const result = bridge.showSiteMenu(normalizedRequest)
        return { action: result.action }
      } catch (error) {
        console.error('[browser-shell] site menu bridge error', error)
        return { action: null }
      }
    },
  )

  ipcMain.handle(
    SITE_MENU_SHOW_CERTIFICATE_CHANNEL,
    (
      event,
      request: SiteMenuShowCertificateRequest,
    ): SiteMenuShowCertificateResponse => {
      if (!bridge.isAvailable()) return { shown: false, reason: 'bridge-unavailable' }
      const { certificate, reason } = certificateForTab(
        BrowserWindow.fromWebContents(event.sender),
        Number(request?.tabId),
      )
      const chain = certificateChainDer(certificate)
      if (chain.length === 0) return { shown: false, reason: reason ?? 'no-chain' }
      const ok = bridge.showCertificatePanel(chain)
      return { shown: ok, reason: ok ? undefined : 'panel-rejected' }
    },
  )
}
