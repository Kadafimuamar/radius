import assert from 'node:assert/strict'
import test from 'node:test'

import {
  getInferenceProviderDefinition,
  parseInferenceProviderId,
  DEFAULT_INFERENCE_PROVIDER_ID,
} from '../../src/shared/agent-auth/inference-providers'
import { loadSourceDeclarations } from '../helpers/source-declarations'

// Runs the real agent-auth connect/cancel bookkeeping that Settings and
// onboarding (NUX) share for one provider OAuth login. Pi's login, Electron
// dialogs and the broadcast are fakes.

type LoginOptions = {
  signal: AbortSignal
  onDeviceCode: (info: { userCode: string; verificationUri: string }) => void
  shouldOpenDeviceCodeInBrowser: () => boolean
}

function harness() {
  const logins: Array<LoginOptions & { provider: string; finish: () => void }> = []
  const effects: string[] = []
  const auth = loadSourceDeclarations('src/main/lib/agent-auth/agent-auth-service.ts', [
    'UNOWNED_AGENT_AUTH_SUBSCRIBER', 'connectInFlightByProvider', 'isAgentAuthCancellationError',
    'notifyAgentAuthDeviceCodeSubscriber', 'connectAgentAuthOnce', 'agentAuthSubscriberKey',
    'connectAgentAuth', 'cancelAgentAuth', 'cancelAgentAuthForOwner',
  ], {
    getInferenceProviderDefinition, parseInferenceProviderId, DEFAULT_INFERENCE_PROVIDER_ID,
    loginToOAuthProvider: (provider: string, options: LoginOptions) => new Promise<void>((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('Login cancelled'), { name: 'AbortError' })))
      logins.push({ ...options, provider, finish: resolve })
    }),
    shell: { openExternal: async () => {} },
    BrowserWindow: { getFocusedWindow: () => null },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    getRadiusDialogIcon: () => undefined,
    resetIdleSessions: () => effects.push('reset-idle-pi-sessions'),
    emitAgentAuthChanged: () => effects.push('auth-changed'),
  })
  return { auth, logins, effects }
}

const DEVICE_CODE = { userCode: 'ABCD-1234', verificationUri: 'https://auth.example/device' }

test('Settings and onboarding share one provider login and each receives the device code', async () => {
  const { auth, logins, effects } = harness()
  const settingsCodes: unknown[] = []
  const nuxCodes: unknown[] = []
  const settings = auth.connectAgentAuth('openai-codex', { owner: 'settings', onDeviceCode: (info: unknown) => settingsCodes.push(info) })
  const nux = auth.connectAgentAuth('openai-codex', { owner: 'nux', openDeviceCodeInBrowser: false, onDeviceCode: (info: unknown) => nuxCodes.push(info) })
  assert.equal(logins.length, 1, 'the second surface joins the in-flight login')
  assert.equal(settings, nux)

  logins[0].onDeviceCode(DEVICE_CODE)
  assert.deepEqual([settingsCodes, nuxCodes], [[DEVICE_CODE], [DEVICE_CODE]])
  assert.equal(logins[0].shouldOpenDeviceCodeInBrowser(), true, 'Settings still wants the browser opened')

  logins[0].finish()
  const result = await settings
  assert.equal(result.ok, true)
  assert.deepEqual(effects, ['reset-idle-pi-sessions', 'auth-changed'])
})

test('closing Settings keeps the onboarding subscriber’s login alive', async () => {
  const { auth, logins } = harness()
  const nuxCodes: unknown[] = []
  const pending = auth.connectAgentAuth('openai-codex', { owner: 'settings' })
  auth.connectAgentAuth('openai-codex', { owner: 'nux', openDeviceCodeInBrowser: false, onDeviceCode: (info: unknown) => nuxCodes.push(info) })

  assert.deepEqual([...auth.cancelAgentAuthForOwner('settings')], ['openai-codex'], 'Settings is released from the login')
  assert.equal(logins[0].signal.aborted, false, 'onboarding still owns the login, so it is not aborted')
  assert.equal(logins[0].shouldOpenDeviceCodeInBrowser(), false, 'only onboarding remains, and it shows the code itself')
  logins[0].onDeviceCode(DEVICE_CODE)
  assert.deepEqual(nuxCodes, [DEVICE_CODE])

  assert.equal(auth.cancelAgentAuth('openai-codex', 'settings'), false, 'Settings is no longer subscribed')
  assert.equal(auth.cancelAgentAuth('openai-codex', 'nux'), true)
  assert.equal(logins[0].signal.aborted, true, 'the last subscriber leaving aborts the login')
  const result = await pending
  assert.equal(result.canceled, true)
  assert.match(result.message, /login canceled/)
})

test('a late onboarding subscriber is replayed the device code already shown', () => {
  const { auth, logins } = harness()
  auth.connectAgentAuth('openai-codex', { owner: 'settings' })
  logins[0].onDeviceCode(DEVICE_CODE)
  const lateCodes: unknown[] = []
  auth.connectAgentAuth('openai-codex', { owner: 'nux', onDeviceCode: (info: unknown) => lateCodes.push(info) })
  assert.deepEqual(lateCodes, [DEVICE_CODE])
})

test('a throwing device-code subscriber does not stop the others', () => {
  const { auth, logins } = harness()
  const received: unknown[] = []
  auth.connectAgentAuth('openai-codex', { owner: 'settings', onDeviceCode: () => { throw new Error('window gone') } })
  auth.connectAgentAuth('openai-codex', { owner: 'nux', onDeviceCode: (info: unknown) => received.push(info) })
  const warn = console.warn
  console.warn = () => {}
  try {
    logins[0].onDeviceCode(DEVICE_CODE)
  } finally {
    console.warn = warn
  }
  assert.deepEqual(received, [DEVICE_CODE])
})

test('cancelling without an owner aborts the login for everyone; unknown providers report nothing to cancel', async () => {
  const { auth, logins } = harness()
  const pending = auth.connectAgentAuth('anthropic', { owner: 'settings' })
  auth.connectAgentAuth('anthropic', { owner: 'nux' })
  assert.equal(auth.cancelAgentAuth('anthropic'), true)
  assert.equal(logins[0].signal.aborted, true)
  assert.equal((await pending).canceled, true)
  assert.equal(auth.cancelAgentAuth('anthropic'), false)
  assert.deepEqual([...auth.cancelAgentAuthForOwner('settings')], [])

  // After a cancelled login a new connect starts a fresh one.
  auth.connectAgentAuth('anthropic', { owner: 'settings' })
  assert.equal(logins.length, 2)
})
