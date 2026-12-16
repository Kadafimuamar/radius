import assert from 'node:assert/strict'
import test from 'node:test'
import { pipPriorityViolations } from './fixtures/pip-policy-probe.mjs'

test('PiP policy checks reject the measured running/protected but priority-capped state', () => {
  const protectedState = { pid: 656, resource: { cannotDiscardReasons: ['Tab is displaying content in picture-in-picture'] },
    policy: { pageVisible: false, process: { osProcessId: 656, hasPriorityOverride: false }, hiddenPriorityState: 'off' } }
  assert.deepEqual(pipPriorityViolations(protectedState), [])
  const before = { ...protectedState, policy: { ...protectedState.policy, hiddenPriorityState: 'active',
    process: { osProcessId: 656, hasPriorityOverride: true } } }
  assert.deepEqual(pipPriorityViolations(before), ['hidden-priority-budget-not-off', 'process-priority-override'])
  assert(pipPriorityViolations({ ...protectedState, pid: 9 }).includes('wrong-process-identity'))
  assert(pipPriorityViolations({ ...protectedState, policy: { ...protectedState.policy, pageVisible: true } }).includes('owner-not-hidden'))
  assert(pipPriorityViolations({}).includes('missing-native-pip-protection'))
})
