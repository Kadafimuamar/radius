import assert from 'node:assert/strict'
import test from 'node:test'

import { buildProviderConnectionStatus } from '../../src/renderer/features/chat/components/chat-surface.helpers.ts'
import type { BrowserShellAgentAuthStatuses } from '../../src/shared/agent-auth/contracts.ts'

function statusesFor(entries: Record<string, boolean>): BrowserShellAgentAuthStatuses {
  return Object.fromEntries(
    Object.entries(entries).map(([provider, connected]) => [provider, {
      connected,
      source: connected ? provider : 'none',
      credentialSource: connected ? 'auth-file' : 'none',
      credentialType: connected ? 'api-key' : 'none',
    }]),
  ) as BrowserShellAgentAuthStatuses
}

test('null statuses stay optimistic before the first auth payload arrives', () => {
  assert.deepEqual(buildProviderConnectionStatus(null), {
    'codex-bridge': true,
    'cursor': true,
  })
})

test('real statuses map through verbatim — no hardcoded provider seeds', () => {
  // A reported connected:false must reach the picker as an explicit false;
  // the pre-existing cursor/codex seeds masked exactly this.
  assert.deepEqual(
    buildProviderConnectionStatus(statusesFor({ 'pi': true, 'cursor': false, 'codex-bridge': true })),
    { 'pi': true, 'cursor': false, 'codex-bridge': true },
  )
})

test('providers absent from the payload stay absent (not explicitly disconnected)', () => {
  // getAgentAuthStatuses emits an entry for every registered extension, so a
  // missing provider means its extension isn't registered — its catalog and
  // menu rows don't exist either. Consumers gate on `=== false`, so absence
  // must map to absence, never to a fabricated connected:true.
  const status = buildProviderConnectionStatus(statusesFor({ 'pi': true }))
  assert.deepEqual(status, { 'pi': true })
  assert.equal(status['cursor'], undefined)
})
