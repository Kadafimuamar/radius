import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// Keep Apps acceptance guards runnable from the public desktop repository,
// without importing Inspector's private website source fixtures.
const source = readFileSync(new URL('../../src/main/lib/workos-auth/index.ts', import.meta.url), 'utf8')
const registration = source.slice(source.indexOf('export function registerWorkOSAuthProtocol()'), source.indexOf('export async function getWorkOSAuthSession'))
const body = registration.slice(registration.indexOf('{') + 1, registration.lastIndexOf('}'))

test('no-auth local tests cannot replace the OS sign-in callback handler', () => {
  assert.match(registration, /if \(AUTH_BYPASS_ENABLED\) return/)
  assert.ok(registration.indexOf('if (AUTH_BYPASS_ENABLED) return') < registration.indexOf('app.setAsDefaultProtocolClient'))
  assert.match(source, /AUTH_BYPASS_ENABLED = process\.env\.RADIUS_AUTH_BYPASS === '1' && !app\.isPackaged/)
})

test('acceptance opt-out preserves unconfigured OSS and normal authenticated registration', () => {
  for (const configured of [false, true]) for (const bypass of [false, true]) {
    for (const bridge of [undefined, '1']) for (const skip of [undefined, '1']) {
      let registrations = 0
      const run = new Function('isWorkOSAuthConfigured', 'AUTH_BYPASS_ENABLED', 'process', 'isDefaultAppProcess', 'app', 'authDebug', 'WORKOS_AUTH_PROTOCOL', body)
      run(() => configured, bypass, { env: { BSHELL_TEST_BRIDGE: bridge, RADIUS_TEST_SKIP_AUTH_PROTOCOL_REGISTRATION: skip } }, () => false,
        { setAsDefaultProtocolClient: () => { registrations++ } }, () => {}, 'radius-workos-auth')
      assert.equal(registrations, configured && !bypass && !(bridge === '1' && skip === '1') ? 1 : 0)
    }
  }
  const sessionGetter = source.slice(source.indexOf('export async function getWorkOSAuthSession'), source.indexOf('async function openWorkOSAuthorizationUrl'))
  assert.doesNotMatch(sessionGetter, /SKIP_AUTH_PROTOCOL/)
})
