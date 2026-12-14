import type { WebContents } from 'electron'
import type { RadiusAgentHostBrowserHarnessControlLease } from '@shared/agent-runtime/agent-host-contracts'
import { agentTabOwnerId } from '@shared/tabs/agent-tabs'
import { AgentTabsOwnershipStore } from '@shared/tabs/agent-tabs-ownership-store'
import { browserTabIdentityOf } from '../session/page-factory.ts'
import { getBrowserHarnessRendererTabIdentity } from '../session/renderer-tab-identity.ts'

/** One application-policy owner. Native ids survive window transfer and host reload. */
export const nativeAgentTabOwnership = new AgentTabsOwnershipStore()

export function browserTabControlId(wc: WebContents): number {
  const known = getBrowserHarnessRendererTabIdentity(wc)
  return known ? Number(known.browserTabId) : browserTabIdentityOf(wc) ?? wc.id
}

export function hasOtherBrowserTabController(
  wc: WebContents,
  lease: RadiusAgentHostBrowserHarnessControlLease | undefined,
): boolean {
  return nativeAgentTabOwnership.hasOtherController(browserTabControlId(wc), agentTabOwnerId(lease))
}
