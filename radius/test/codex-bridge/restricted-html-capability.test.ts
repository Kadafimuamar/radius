import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { assertCodexRestrictedHtmlCapability } from '../../src/main/lib/codex/restricted-html-capability.ts'
import { CODEX_RESTRICTED_HTML_REVIEWED_RUNTIME_VERSION } from '../../src/main/lib/codex/restricted-html-policy.ts'
import { prepareRadiusAppAgentLaunch, createRadiusAppAgentRunner } from '../../src/main/lib/codex/restricted-html-runner.ts'
import { appHtmlFailure, parseAppHtmlUsageBudget, parseAppHtmlGenerateParams, parseAppHtmlPolicy, unwrapAppHtmlResult } from '../../src/main/lib/agent-runtime/extensions/app-html.ts'
import { resolveAgentRuntimeVersion } from '../../src/main/lib/agent-runtime/binary-installer.ts'

const input = () => ({ runId: 'run', appId: 'app', prompt: 'Only admitted data', untrustedContext: '',
  scratchDirectory: '/host-owned/nonexistent-scratch', usageBudget: { maxTotalTokens: 4000 }, signal: new AbortController().signal })

test('subscription policy requires no spending ceiling, but is explicit and mutually exclusive with legacy budgets', () => {
  assert.deepEqual(parseAppHtmlPolicy({ authentication: 'subscription' }), { authentication: 'subscription' })
  const { signal, usageBudget, ...base } = input()
  assert.equal(signal.aborted, false)
  assert.deepEqual(parseAppHtmlGenerateParams({ ...base, authentication: 'subscription' }), { ...base, authentication: 'subscription' })
  for (const policy of [{ authentication: 'api' }, { authentication: 'subscription', maxCostUsd: 1 }, {}, null]) {
    assert.throws(() => parseAppHtmlPolicy(policy), { code: 'INVALID_REQUEST' })
  }
  assert.throws(() => parseAppHtmlGenerateParams({ ...base, authentication: 'subscription', usageBudget }), { code: 'INVALID_REQUEST' })
  assert.throws(() => parseAppHtmlGenerateParams(base), { code: 'INVALID_REQUEST' })
  assert.doesNotThrow(() => assertCodexRestrictedHtmlCapability('0.171.0', { authentication: 'subscription' }, 'darwin'))
  assert.throws(() => assertCodexRestrictedHtmlCapability('0.172.0', { authentication: 'subscription' }, 'darwin'), { reason: 'NATIVE_RUNTIME_UNVERIFIED' })
})

test('nightly upgrades do not silently qualify the new runtime for restricted generation', async () => {
  const meta = JSON.parse(await readFile(new URL('./protocol-snapshot/meta.json', import.meta.url), 'utf8'))
  assert.equal(meta.codexVersion, '0.177.1')
  assert.equal(resolveAgentRuntimeVersion({ agentId: 'codex' }), meta.codexVersion)
  assert.equal(CODEX_RESTRICTED_HTML_REVIEWED_RUNTIME_VERSION, '0.164.0')
  assert.throws(() => assertCodexRestrictedHtmlCapability(meta.codexVersion, input().usageBudget, 'darwin'), {
    code: 'CAPABILITY_UNAVAILABLE', reason: 'NATIVE_RUNTIME_UNVERIFIED',
  })
  assert.throws(() => assertCodexRestrictedHtmlCapability(meta.codexVersion, { authentication: 'subscription' }, 'darwin'), {
    code: 'CAPABILITY_UNAVAILABLE', reason: 'NATIVE_RUNTIME_UNVERIFIED',
  })
})

test('required budgets reject omissions, non-finite/invalid numbers, and unknown semantic limits', () => {
  for (const value of [undefined, null, {}, [], { maxTotalTokens: 0 }, { maxTotalTokens: -1 },
    { maxTotalTokens: 1.5 }, { maxTotalTokens: Infinity }, { maxTotalTokens: NaN },
    { maxTotalTokens: Number.MAX_SAFE_INTEGER + 1 }, { maxTotalTokens: '4000' },
    { maxTotalTokens: 4000, maxCostUsd: 0 }, { maxTotalTokens: 4000, maxCostUsd: Infinity },
    { maxTotalTokens: 4000, maxCostUsd: NaN }, { maxTotalTokens: 4000, maxCostUsd: undefined },
    { maxTotalTokens: 4000, maxOutputTokens: 10 }, { timeoutMs: 1 }]) {
    assert.throws(() => parseAppHtmlUsageBudget(value), { code: 'INVALID_REQUEST' })
  }
  assert.deepEqual(parseAppHtmlUsageBudget({ maxTotalTokens: 4000, maxCostUsd: 0.1 }), { maxTotalTokens: 4000, maxCostUsd: 0.1 })
})

for (const budget of [{ maxTotalTokens: 1 }, { maxTotalTokens: 4000 }, { maxTotalTokens: 4000, maxCostUsd: 0.1 }]) {
  test(`the configured nightly pin fails before native access for required budget ${JSON.stringify(budget)}`, async () => {
    let resolved = false
    // Do not inject resolveVersion: exercise the production manifest resolver.
    await assert.rejects(prepareRadiusAppAgentLaunch({ ...input(), usageBudget: budget }, {
      platform: 'darwin', nativeHome: '/must-not-read-native-home',
      sourceEnv: { CODEX_API_KEY: 'fixture-not-a-user-key' },
      resolveCommand: async () => { resolved = true; throw new Error('Must not resolve/install/launch a native executable') },
      verifyCommand: async () => { throw new Error('Must not launch or read a native executable') },
    }), { code: 'CAPABILITY_UNAVAILABLE', reason: 'NATIVE_RUNTIME_UNVERIFIED' })
    assert.equal(resolved, false)
  })

  test(`0.164.0 fails before native access for required budget ${JSON.stringify(budget)}`, async () => {
    let resolved = false
    const request = { ...input(), usageBudget: budget }
    await assert.rejects(prepareRadiusAppAgentLaunch(request, {
      resolveVersion: () => '0.164.0', platform: 'darwin',
      nativeHome: '/must-not-read-native-home', sourceEnv: { CODEX_API_KEY: 'fixture-not-a-user-key' },
      resolveCommand: async () => { resolved = true; throw new Error('Must not resolve/install/launch a native executable') },
      verifyCommand: async () => { throw new Error('Must not launch or read a native executable') },
    }), { code: 'CAPABILITY_UNAVAILABLE', reason: 'NATIVE_USAGE_BUDGET_UNSUPPORTED' })
    assert.equal(resolved, false)
  })
}

test('unreviewed pins, including the previous version, cannot inherit its native attestation', () => {
  for (const pin of ['0.159.2', '0.164.1', '0.165.0', '0.171.0', '', '0.164.0+modified']) {
    assert.throws(() => assertCodexRestrictedHtmlCapability(pin, input().usageBudget, 'darwin'), {
      code: 'CAPABILITY_UNAVAILABLE', reason: 'NATIVE_RUNTIME_UNVERIFIED',
    })
  }
  for (const platform of ['linux', 'win32'] as const) {
    assert.throws(() => assertCodexRestrictedHtmlCapability('0.164.0', input().usageBudget, platform), {
      code: 'CAPABILITY_UNAVAILABLE', reason: 'NATIVE_PLATFORM_UNSUPPORTED',
    })
  }
})

test('default preparation never falls back to chat, even with a supplied process factory', async () => {
  let created = false
  const runner = createRadiusAppAgentRunner({ createClient: () => { created = true; throw new Error('Must not launch') } })
  await assert.rejects(runner(input()), { code: 'CAPABILITY_UNAVAILABLE' })
  assert.equal(created, false)
})

test('safe capability reason survives worker serialization while arbitrary diagnostics do not', () => {
  let failure: unknown
  try { assertCodexRestrictedHtmlCapability('0.164.0', input().usageBudget, 'darwin') } catch (error) { failure = error }
  const wire = appHtmlFailure(failure)
  assert.match(wire.error.message, /in-flight inference/)
  assert.throws(() => unwrapAppHtmlResult(wire), { code: 'CAPABILITY_UNAVAILABLE', reason: 'NATIVE_USAGE_BUDGET_UNSUPPORTED' })
  for (const reason of ['SECRET /native/auth.json', '__proto__', 'toString']) {
    const rejected = appHtmlFailure({ code: 'CAPABILITY_UNAVAILABLE', reason, message: 'SECRET /native/auth.json' })
    assert.equal(rejected.error.reason, undefined)
    assert.doesNotMatch(JSON.stringify(rejected), /SECRET|auth\.json/)
  }
})
