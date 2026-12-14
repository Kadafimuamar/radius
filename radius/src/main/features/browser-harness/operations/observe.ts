import type { WebContents } from 'electron'

import type { RadiusAgentHostBrowserHarnessContext } from '@shared/agent-runtime/agent-host-contracts'

import { browserSessions } from '../session/index.ts'

import { BROWSER_STATE_TIMEOUT_MS } from './browser-harness-constants.ts'
import { parseBrowserObserveInput } from './browser-harness-inputs.ts'
import {
  normalizeBrowserHarnessTab,
  type BrowserHarnessObservation,
} from './browser-harness-observation.ts'
import { captureBrowserScreenshot } from './browser-harness-observe-ops.ts'
import { captchaSkillInjectionFor } from './captcha-skill-injection.ts'
import { statePart, withTimeout } from './browser-harness-utils.ts'

import { observe } from './shared.ts'
import { waitForPageQuiet } from '../user-runtime/after-action.ts'

/**
 * Backing implementation for the `browser_observe` tool. When the caller asks
 * for a screenshot we capture it first because the screenshot path bundles a
 * fresh observation; otherwise we just observe.
 */
export async function observeBrowser(
  context: RadiusAgentHostBrowserHarnessContext | undefined,
  input: unknown,
): Promise<Record<string, unknown>> {
  const session = browserSessions.for(context)
  const wc = (await session.ensureActivePage(context, { readOnly: true })).wc
  const result = await observeActivePage(context, wc, input)
  const captchaSkill = await captchaSkillInjectionFor(session, wc)
  return captchaSkill ? { ...result, captchaSkill } : result
}

async function observeActivePage(
  context: RadiusAgentHostBrowserHarnessContext | undefined,
  wc: WebContents,
  input: unknown,
): Promise<Record<string, unknown>> {
  const parsed = parseBrowserObserveInput(input)
  // Evidence frames: the judge's per-step proof used to come from the agent's
  // decisive checkpoint, captured after the page had settled. Without
  // checkpoints the harness captures the frame itself; `quietMs` makes it wait
  // for the page to stop changing first so the judge does not see a mid
  // re-render ("no evidence the filter was applied": 3 → 13 verdicts when the
  // checkpoints went away on fleet-fvs-1007-r3).
  if (parsed.quietMs > 0) await waitForPageQuiet(wc, parsed.quietMs).catch(() => undefined)

  if (parsed.screenshot) {
    const screenshotResult = await statePart(
      'browser_observe screenshot',
      captureBrowserScreenshot(wc, context, parsed.screenshotInput, 'browser_observe screenshot', { preserveAxBaseline: parsed.preserveAxBaseline }),
    )
    if ('error' in screenshotResult) {
      const observation = await statePart('browser_observe observation', observe(wc, context, parsed.maxChars, { preserveAxBaseline: parsed.preserveAxBaseline }))
      return {
        ok: false,
        tab: normalizeBrowserHarnessTab(context, wc),
        observation,
        dom: observation && typeof observation === 'object' && 'dom' in observation ? observation.dom : null,
        ...(parsed.visibleDom && observation && typeof observation === 'object' && 'visibleDom' in observation
          ? { visibleDom: observation.visibleDom }
          : {}),
        screenshot: screenshotResult,
      }
    }

    const observation = screenshotResult.observation as BrowserHarnessObservation | undefined
    return {
      ok: true,
      tab: screenshotResult.tab,
      observation,
      dom: observation?.dom ?? null,
      ...(parsed.visibleDom ? { visibleDom: observation?.visibleDom ?? null } : {}),
      screenshot: screenshotResult.screenshot ?? {
        width: screenshotResult.width,
        height: screenshotResult.height,
        deviceScaleFactor: screenshotResult.deviceScaleFactor,
        mimeType: screenshotResult.mimeType,
        dataBytes: screenshotResult.dataBytes,
      },
      image: screenshotResult.image,
    }
  }

  const observation = await withTimeout(
    observe(wc, context, parsed.maxChars, { preserveAxBaseline: parsed.preserveAxBaseline }),
    BROWSER_STATE_TIMEOUT_MS,
    'browser_observe',
  )
  return {
    ok: true,
    tab: normalizeBrowserHarnessTab(context, wc),
    observation,
    dom: observation.dom,
    ...(parsed.visibleDom ? { visibleDom: observation.visibleDom } : {}),
  }
}

export async function getState(
  context: RadiusAgentHostBrowserHarnessContext | undefined,
): Promise<Record<string, unknown>> {
  return observeBrowser(context, { screenshot: true })
}
