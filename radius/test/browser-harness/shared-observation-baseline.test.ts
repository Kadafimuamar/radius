import assert from 'node:assert/strict'
import test from 'node:test'

import { agentTabOwnerId } from '../../src/shared/tabs/agent-tabs.ts'
import { nativeAgentTabOwnership } from '../../src/main/features/browser-harness/agent-tabs/native-agent-tab-ownership.ts'
import { buildBrowserHarnessObservation } from '../../src/main/features/browser-harness/operations/browser-harness-observation.ts'
import { getBrowserPageSession } from '../../src/main/features/browser-harness/page-session/index.ts'
import { FakeWebContents, makeHarnessContext } from './helpers/session-fakes.ts'

test('shared observations preserve the current controller’s accessibility baseline', async (t) => {
  const contents = new FakeWebContents(17, 'https://example.test/')
  const wc = contents.asWebContents()
  wc.getZoomFactor = () => 1
  const first = makeHarnessContext({ turnId: 'first' })
  const second = makeHarnessContext({ turnId: 'second' })
  const flags: boolean[] = []
  t.mock.method(getBrowserPageSession(wc), 'observe', async (_text: number, _ax: number, options: { preserveAxBaseline: boolean }) => {
    flags.push(options.preserveAxBaseline)
    return {}
  })
  const firstOwner = agentTabOwnerId(first.controlLease)!
  const secondOwner = agentTabOwnerId(second.controlLease)!
  t.after(() => {
    nativeAgentTabOwnership.deleteOwner(firstOwner)
    nativeAgentTabOwnership.deleteOwner(secondOwner)
    contents.destroy()
  })

  nativeAgentTabOwnership.claimControl(wc.id, firstOwner, { ownership: 'borrowed' })
  await buildBrowserHarnessObservation(wc, second)
  await buildBrowserHarnessObservation(wc, first)
  await buildBrowserHarnessObservation(wc, first, { preserveAxBaseline: true })

  nativeAgentTabOwnership.deleteOwner(firstOwner)
  nativeAgentTabOwnership.claimControl(wc.id, secondOwner, { ownership: 'borrowed' })
  await buildBrowserHarnessObservation(wc, first)
  await buildBrowserHarnessObservation(wc, second)
  assert.deepEqual(flags, [true, false, true, true, false])
})
