import { ipcMain } from 'electron'
import {
  AGENT_TABS_USER_CONTROL_CHANNEL,
  type AgentTabUserControlRequest,
  type AgentTabUserControlResponse,
} from '@shared/tabs/agent-tabs'
import { agentTabsController } from './agent-tabs-controller'
import { getBrowserHarnessTurn } from '../rpc/browser-harness-turn-registry'
import { takeOverBrowserHarnessControlLease } from '../rpc/browser-harness-control-lease'
import { unregisterBrowserHarnessCursorTurn } from '../cursor/browser-harness-cursor'
import { browserSessions } from '../session/index'

export function registerAgentTabUserControl(
  cancelTurn: (request: { requestId: string; turnId: string }) => void,
): void {
  ipcMain.handle(AGENT_TABS_USER_CONTROL_CHANNEL, async (event, request: AgentTabUserControlRequest): Promise<AgentTabUserControlResponse> => {
    if (!request || (request.action !== 'take-control' && request.action !== 'stop')) return { ok: false }
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return { ok: false }
    const lease = request.controlLease
    if (!getBrowserHarnessTurn(lease) || !agentTabsController.ownsRenderer(lease, event.sender)) {
      return { ok: false, error: 'The agent no longer controls this tab.' }
    }
    // Revoke before any async cleanup: even input already waiting for cursor
    // arrival must fail its final lease check. Chat reconnection cannot revive it.
    if (!takeOverBrowserHarnessControlLease(lease)) return { ok: false }
    unregisterBrowserHarnessCursorTurn(lease)
    const restoringPresentation = browserSessions.restorePagePresentationForOwner(lease)
    if (request.action === 'stop') cancelTurn(lease)
    try {
      await restoringPresentation
    } finally {
      await agentTabsController.releaseOwner({ controlLease: lease })
    }
    return { ok: true }
  })
}
