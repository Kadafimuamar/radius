import { app } from 'electron'

import type { RadiusAgentHostBrowserHarnessContext } from '@shared/agent-runtime/agent-host-contracts'

import { withBrowserInputTarget } from '../cursor/activity-scope.ts'
import { showCursorBeforeInput } from '../cursor/browser-harness-cursor-input.ts'
import { browserSessions } from '../session/index.ts'
import {
  runBrowserHarnessCode,
  type BrowserRunActionTraceMode,
} from '../user-runtime/index.ts'
import { isBrowserRunActionTraceMode } from '../user-runtime/action-trace.ts'
import { resolveFailureSnapshotDir } from '../user-runtime/failure-snapshot.ts'
import {
  getBrowserHarnessStorageRoots,
  loadBrowserHarnessHelperModules,
} from '../workspace/workspace.ts'

import { parseBrowserRunInput } from './browser-harness-inputs.ts'
import {
  diffBrowserHarnessTargets,
  normalizeBrowserHarnessTab,
} from './browser-harness-observation.ts'
import { captchaSkillInjectionFor } from './captcha-skill-injection.ts'
import { domainSkillDisclosureForUrl } from './domain-skill-disclosure.ts'
import {
  captureBrowserScreenshot,
  getDomSummary,
  getVisibleDom,
} from './browser-harness-observe-ops.ts'

import { createSessionAgentTabsBridge, normalizedOpenedPage } from './session-tabs.ts'
import {
  captureTargetDeltaAround,
  getTargetSnapshots,
  observe,
} from './shared.ts'

export function resolveBrowserRunActionTraceMode(): BrowserRunActionTraceMode {
  const explicit = process.env.INSPECTOR_BROWSER_RUN_ACTION_TRACE
  if (isBrowserRunActionTraceMode(explicit)) return explicit
  return process.env.INSPECTOR_AGENT_HARNESS === '1' ? 'evidence' : 'off'
}

/** Where `full`-mode failure snapshots go; null in every other mode. */
export function resolveFailureSnapshotDirForMode(mode: BrowserRunActionTraceMode): string | null {
  return mode === 'full' ? resolveFailureSnapshotDir(app.getPath('userData')) : null
}

/**
 * Backing implementation for the `browser_run` tool. Builds the per-call
 * runtime options, runs the user code, then returns the result alongside a
 * target delta covering tabs that opened/closed during the call.
 */
export async function runCode(
  context: RadiusAgentHostBrowserHarnessContext | undefined,
  input: unknown,
): Promise<Record<string, unknown>> {
  const { code, timeoutMs, groupTitle } = parseBrowserRunInput(input)
  const beforeTargets = getTargetSnapshots(context)
  const session = browserSessions.for(context)
  const { page, created } = await session.ensureActivePageWithInfo(context, {
    allowCreate: false,
    ...(groupTitle ? { groupTitle } : {}),
  })
  const wc = page.wc
  const roots = getBrowserHarnessStorageRoots(app.getPath('userData'), context)
  const helpers = await loadBrowserHarnessHelperModules(roots)
  const actionTraceMode = resolveBrowserRunActionTraceMode()
  const failureSnapshotDir = resolveFailureSnapshotDirForMode(actionTraceMode)
  // Snapshot the trusted context before exposing anything to the browser_run
  // sandbox so user scripts cannot mutate context.identity paths to redirect
  // workspace-scoped operations such as tab.screenshot({ path }).
  const trustedContext = context ? structuredClone(context) : undefined
  const result = await withBrowserInputTarget(wc.id, () => runBrowserHarnessCode({
    code,
    timeoutMs,
    wc,
    gotoUrl: (gotoTarget, gotoTimeoutMs, label, waitUntil) => page.goto(gotoTarget, { timeoutMs: gotoTimeoutMs, label, waitUntil }),
    context: trustedContext,
    helpers,
    getDomSummary: () => getDomSummary(wc),
    getVisibleDom: (maxChars) => getVisibleDom(wc, maxChars),
    getObservation: () => observe(wc, trustedContext),
    captureScreenshot: (screenshotInput, label) => captureBrowserScreenshot(wc, trustedContext, screenshotInput, label),
    captureTargetDelta: (action) => captureTargetDeltaAround(trustedContext, action),
    actionTraceMode,
    ...(failureSnapshotDir ? { failureSnapshotDir } : {}),
    agentTabs: createSessionAgentTabsBridge(context),
    cursor: {
      move: (cursorInput) => showCursorBeforeInput(context, wc, cursorInput),
    },
  }))
  const afterTargets = getTargetSnapshots(context)
  const domainSkillAvailable = await domainSkillDisclosureForUrl(context, session, wc.getURL())
  // The cell may have selected another page (browser.tabs.open / claim); probe
  // the one the agent is on now. Reads activePage directly so a closed page
  // is not replaced by this check.
  const currentPage = session.activePage?.isLive() ? session.activePage : null
  const captchaSkill = await captchaSkillInjectionFor(session, currentPage?.wc ?? wc)
  return {
    ...result,
    tab: normalizeBrowserHarnessTab(context, wc),
    targetDelta: diffBrowserHarnessTargets(beforeTargets, afterTargets),
    ...(domainSkillAvailable ? { domainSkillAvailable } : {}),
    ...(captchaSkill ? { captchaSkill } : {}),
    ...(created ? { opened: normalizedOpenedPage(page), background: true } : {}),
  }
}
