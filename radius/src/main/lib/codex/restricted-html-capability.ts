import { RuntimeAgentAppHtmlError, parseAppHtmlPolicy } from '../agent-runtime/extensions/app-html.ts'
import type { AgentHarnessProcessAppHtmlPolicy } from '@shared/agent-runtime/agent-harness-process-protocol'
import { CODEX_RESTRICTED_HTML_REVIEWED_RUNTIME_VERSION, CODEX_SUBSCRIPTION_HTML_RUNTIME_VERSION } from './restricted-html-policy.ts'

/** Fail before executable resolution, native home/config/auth access, or spawn.
 *
 * Historical reviewed protocol: 0.164.0 (before nightly advanced to 0.171.0),
 * ThreadStartParams, TurnStartParams, ThreadGoalSetParams, ThreadTokenUsage.
 * The protocol offers usage reporting and goal budgets, not a verified hard
 * ceiling on input + in-flight output/reasoning + retries/child inference.
 * Rollout tracking/auto-compaction likewise is not an attested provider cap.
 * A USD limit additionally needs native price/account-aware enforcement.
 *
 * Subscription execution does not promise a hard token/USD cap. This necessary
 * version gate is not sufficient: preparation verifies the binary and the runner
 * checks tool/context isolation and subscription authentication before inference.
 */
export function assertCodexRestrictedHtmlCapability(
  version: string,
  budget: AgentHarnessProcessAppHtmlPolicy,
  platform: NodeJS.Platform = process.platform,
): void {
  const policy = parseAppHtmlPolicy(budget)
  if (platform !== 'darwin') {
    throw new RuntimeAgentAppHtmlError('CAPABILITY_UNAVAILABLE', 'NATIVE_PLATFORM_UNSUPPORTED')
  }
  if ('authentication' in policy) {
    if (version !== CODEX_SUBSCRIPTION_HTML_RUNTIME_VERSION) throw new RuntimeAgentAppHtmlError('CAPABILITY_UNAVAILABLE', 'NATIVE_RUNTIME_UNVERIFIED')
    return
  }
  if (version !== CODEX_RESTRICTED_HTML_REVIEWED_RUNTIME_VERSION) {
    throw new RuntimeAgentAppHtmlError('CAPABILITY_UNAVAILABLE', 'NATIVE_RUNTIME_UNVERIFIED')
  }
  throw new RuntimeAgentAppHtmlError('CAPABILITY_UNAVAILABLE', 'NATIVE_USAGE_BUDGET_UNSUPPORTED')
}
