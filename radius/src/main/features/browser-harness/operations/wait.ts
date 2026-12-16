import type { RadiusAgentHostBrowserHarnessContext } from '@shared/agent-runtime/agent-host-contracts'

import { getBrowserPageSession } from '../page-session/index.ts'
import { browserSessions } from '../session/index.ts'

import { parseBrowserWaitInput } from './browser-harness-inputs.ts'
import { normalizeBrowserHarnessTab } from './browser-harness-observation.ts'
import { sleep, urlPatternMatcher, withTimeout } from './browser-harness-utils.ts'

import { observe } from './shared.ts'

/**
 * Backing implementation for `browser_wait`. Supports three modes:
 *   - 'timeout': sleep for the requested duration.
 *   - 'url':     poll until the page URL matches the pattern.
 *   - 'load':    poll `document.readyState` until it reaches the requested state.
 */
export async function wait(
  context: RadiusAgentHostBrowserHarnessContext | undefined,
  input: unknown,
): Promise<Record<string, unknown>> {
  const { kind, urlPattern, loadState, timeoutMs } = parseBrowserWaitInput(input)
  const wc = (await browserSessions.for(context).ensureActivePage(context, { readOnly: true })).wc
  const startedAt = Date.now()

  if (kind === 'timeout') {
    await sleep(timeoutMs)
  } else {
    await withTimeout((async () => {
      const matchesUrl = kind === 'url' && urlPattern ? urlPatternMatcher(urlPattern) : null
      while (true) {
        if (matchesUrl && matchesUrl(wc.getURL())) return
        if (kind === 'load') {
          const readyState = await getBrowserPageSession(wc).evaluatePageFunction('document.readyState', [], { world: 'main', readonly: false }).catch(() => '')
          if (loadState === 'domcontentloaded' && (readyState === 'interactive' || readyState === 'complete')) return
          if (loadState === 'load' && readyState === 'complete') return
        }
        await sleep(100)
      }
    })(), timeoutMs, 'browser_wait')
  }

  return {
    ok: true,
    kind,
    ...(urlPattern ? { urlPattern } : {}),
    ...(kind === 'load' ? { loadState } : {}),
    elapsedMs: Date.now() - startedAt,
    tab: normalizeBrowserHarnessTab(context, wc),
    observation: await observe(wc, context),
  }
}
