import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { registerOAuthProvider, unregisterOAuthProvider } from '@earendil-works/pi-ai/oauth'
import { loginToOAuthProvider } from '../../src/main/lib/agent-auth/provider-auth'

test('demand-loaded OAuth keeps the provider login and isolated credential persistence contract', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'radius-oauth-demand-'))
  t.after(async () => { unregisterOAuthProvider('github-copilot'); await rm(dir, { recursive: true, force: true }) })
  const authPath = join(dir, 'auth.json'), credential = { access: 'fixture-access', refresh: 'fixture-refresh', expires: 12345 }
  let logins = 0
  registerOAuthProvider({
    id: 'github-copilot', name: 'Fixture',
    async login(callbacks) {
      logins++
      callbacks.onDeviceCode({ userCode: 'fixture-code', verificationUri: 'https://invalid.example' })
      return credential
    },
    async refreshToken(value) { return value }, getApiKey: value => value.access,
  })
  let code = ''
  await loginToOAuthProvider('github-copilot', { authPath, openDeviceCodeInBrowser: false,
    openExternal: async () => assert.fail('No real browser or provider request'),
    onDeviceCode: info => { code = info.userCode },
  })
  assert.equal(logins, 1)
  assert.equal(code, 'fixture-code')
  assert.deepEqual(JSON.parse(await readFile(authPath, 'utf8'))['github-copilot'], { type: 'oauth', ...credential })
})

test('cancellation across the import boundary prevents provider login, not just credential persistence', async t => {
  let logins = 0
  registerOAuthProvider({
    id: 'github-copilot', name: 'Fixture',
    async login() { logins++; throw Error('Must not log in') },
    async refreshToken(value) { return value }, getApiKey: value => value.access,
  })
  t.after(() => unregisterOAuthProvider('github-copilot'))
  const controller = new AbortController()
  const pending = loginToOAuthProvider('github-copilot', { signal: controller.signal,
    openExternal: async () => assert.fail('Must not open a browser') })
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(logins, 0)
})
