import type { RadiusAgentHostBrowserHarnessContext } from '@shared/agent-runtime/agent-host-contracts'

import { browserSessions } from '../session/index.ts'

import { BROWSER_STATE_TIMEOUT_MS } from './browser-harness-constants.ts'
import { parseBrowserVisibleDomInput } from './browser-harness-inputs.ts'
import { withTimeout } from './browser-harness-utils.ts'

import { observe } from './shared.ts'

export async function visibleDom(
  context: RadiusAgentHostBrowserHarnessContext | undefined,
  input: unknown,
): Promise<Record<string, unknown>> {
  const { maxChars } = parseBrowserVisibleDomInput(input)
  const wc = (await browserSessions.for(context).ensureActivePage(context, { readOnly: true })).wc
  const observation = await withTimeout(
    observe(wc, context, maxChars),
    BROWSER_STATE_TIMEOUT_MS,
    'browser_visible_dom',
  )
  return {
    ok: true,
    ...observation.visibleDom,
    observation,
  }
}
