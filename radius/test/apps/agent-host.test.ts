import assert from 'node:assert/strict'
import test from 'node:test'
import { createAppAgentHost } from '../../src/main/features/apps/agent-host'
import { APP_GENERATION_POLICY, type JsonObject } from '../../src/shared/apps/contract'
import { RuntimeAgentAppHtmlError } from '../../src/main/lib/agent-runtime/extensions/app-html'
import type { RuntimeAgentAppHtmlCapability } from '../../src/main/lib/agent-runtime/extensions/types'

function fixture(overrides: Partial<RuntimeAgentAppHtmlCapability> = {}) {
  const calls: unknown[] = []
  const harness = { id: 'test.selected', metadata: { label: 'Selected native agent' }, appHtml: {
    version: 1 as const,
    subscriptionAuth: true as const,
    check: async (policy: unknown) => { assert.deepEqual(policy, APP_GENERATION_POLICY) },
    generate: async (input: unknown) => { calls.push(input); return { html: '<h1>Fixture</h1>' } },
    ...overrides,
  } }
  const host = createAppAgentHost({ listHarnesses: async () => [harness] })
  const input = { runId: 'run-test', appId: 'app-test', prompt: 'App-owned prompt', context: '{"activity":[]}',
    configuration: { agentHarnessId: harness.id }, scratchDirectory: '/private/tmp/test-not-used',
    ...APP_GENERATION_POLICY, signal: new AbortController().signal }
  return { host, harness, calls, input }
}

test('selected harness receives only restricted input, budget and cancellation; no credentials/chat authority', async () => {
  const f = fixture()
  const status = await f.host.generationStatus!(f.input.configuration)
  assert.equal(status.available, true)
  assert.deepEqual(status.selectedAgent, { id: f.harness.id, label: 'Selected native agent' })
  await f.host.generate!(f.input)
  assert.deepEqual(f.calls, [{ runId: f.input.runId, appId: f.input.appId, prompt: f.input.prompt,
    untrustedContext: f.input.context, scratchDirectory: f.input.scratchDirectory, ...APP_GENERATION_POLICY,
    signal: f.input.signal }])
})

test('selection is explicit, never inferred from the only/first/default authenticated agent', async () => {
  const f = fixture()
  for (const configuration of [{}, { agentHarnessId: 'removed' }, { agentHarnessId: 7 }] as JsonObject[]) {
    assert.equal((await f.host.generationStatus!(configuration)).available, false)
    await assert.rejects(f.host.generate!({ ...f.input, configuration }), { code: 'CAPABILITY_UNAVAILABLE' })
  }
  assert.equal(f.calls.length, 0)
})

test('a protocol version or generate function does not attest availability', async () => {
  const f = fixture({ check: undefined })
  assert.equal((await f.host.generationStatus!(f.input.configuration)).available, false)
  await assert.rejects(f.host.generate!(f.input), { code: 'CAPABILITY_UNAVAILABLE' })
  assert.equal(f.calls.length, 0)
})

test('auth expiry is rechecked at execution and never falls back to another harness', async () => {
  let connected = true
  const f = fixture({ check: async () => { if (!connected) throw new RuntimeAgentAppHtmlError('CAPABILITY_UNAVAILABLE', 'NATIVE_AUTH_REQUIRED') } })
  assert.equal((await f.host.generationStatus!(f.input.configuration)).available, true)
  connected = false
  await assert.rejects(f.host.generate!(f.input), { code: 'CAPABILITY_UNAVAILABLE', message: /Connect the selected agent/ })
  assert.equal(f.calls.length, 0)
})

test('provider errors are sanitized and unknown completion is preserved', async () => {
  for (const code of ['RUN_FAILED', 'EFFECT_UNKNOWN'] as const) {
    const f = fixture({ generate: async () => { throw Object.assign(new Error('SECRET /auth.json'), { code }) } })
    await assert.rejects(f.host.generate!(f.input), error => {
      assert.equal((error as { code: string }).code, code)
      assert.doesNotMatch(String(error), /SECRET|auth.json/)
      return true
    })
  }
})

test('cancellation before or during availability check cannot start generation', async () => {
  const controller = new AbortController()
  const f = fixture({ check: async () => { controller.abort() } })
  await assert.rejects(f.host.generate!({ ...f.input, signal: controller.signal }), { code: 'CANCELLED' })
  await assert.rejects(f.host.generate!({ ...f.input, signal: controller.signal }), { code: 'CANCELLED' })
  assert.equal(f.calls.length, 0)
})

test('registry replacement during preflight cannot redirect execution', async () => {
  const f = fixture()
  let reads = 0
  const host = createAppAgentHost({ listHarnesses: async () => ++reads === 1 ? [f.harness] : [{ ...f.harness }] })
  await assert.rejects(host.generate!(f.input), { code: 'CAPABILITY_UNAVAILABLE', message: /changed/ })
  assert.equal(f.calls.length, 0)
})

test('native budget rejection remains unavailable even with a selected harness', async () => {
  const f = fixture({ check: async () => { throw new RuntimeAgentAppHtmlError('CAPABILITY_UNAVAILABLE', 'NATIVE_USAGE_BUDGET_UNSUPPORTED') } })
  const status = await f.host.generationStatus!(f.input.configuration)
  assert.equal(status.available, false)
  assert.match(status.unavailable!, /legacy request/)
  assert.equal(f.calls.length, 0)
})
