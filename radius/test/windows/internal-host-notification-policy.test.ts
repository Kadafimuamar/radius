import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import type { Session } from 'electron'
import { configureInternalHostNotifications } from '../../src/main/windows/internal-host-notification-policy'

function fixture(managed = false) {
  const writes: unknown[] = []
  const defaults = { notifications: 'allow', 'media-stream-mic': 'ask', sound: 'allow' }
  let notifications = [{ setting: 'allow', primaryPattern: 'file:///*' }]
  const host = {
    setContentSettingsPrefs(patch: { defaults: { notifications: string }; clearExceptions: string[] }) {
      writes.push(patch)
      if (!managed) {
        defaults.notifications = patch.defaults.notifications
        if (patch.clearExceptions.includes('notifications')) notifications = []
      }
      return !managed
    },
    getContentSettingsPrefs: () => ({ defaults, exceptions: { notifications } }),
  } as unknown as Session
  const content = {
    setContentSettingsPrefs() { throw new Error('Website session must not be modified') },
    getContentSettingsPrefs() { throw new Error('Website preferences must not be read or copied') },
  } as unknown as Session
  return { host, content, writes, defaults }
}

for (const hostPartition of ['persist:browser-shell-host-default', 'browser-shell-host-private_1']) {
  test(`only the dedicated host notification setting changes: ${hostPartition}`, () => {
    const f = fixture()
    assert.equal(configureInternalHostNotifications({ hostPartition, hostSession: f.host, contentSession: f.content }), true)
    assert.deepEqual(f.writes, [{ defaults: { notifications: 'block' }, clearExceptions: ['notifications'] }])
    assert.deepEqual(f.defaults, { notifications: 'block', 'media-stream-mic': 'ask', sound: 'allow' })
    assert.equal(configureInternalHostNotifications({ hostPartition, hostSession: f.host, contentSession: f.content }), true)
  })
}

for (const hostPartition of [undefined, '', 'persist:profile-default', 'persist:browser-shell-host-', 'browser-shell-host-../profile']) {
  test(`unowned partition is untouched: ${hostPartition}`, () => {
    const f = fixture()
    assert.equal(configureInternalHostNotifications({ hostPartition, hostSession: f.host, contentSession: f.content }), false)
    assert.deepEqual(f.writes, [])
  })
}

test('a host alias cannot change a shared website session', () => {
  const f = fixture()
  assert.equal(configureInternalHostNotifications({ hostPartition: 'persist:browser-shell-host-default', hostSession: f.content, contentSession: f.content }), false)
  assert.deepEqual(f.writes, [])
})

test('managed notification grants are not bypassed or reported as disabled', () => {
  const f = fixture(true)
  assert.equal(configureInternalHostNotifications({ hostPartition: 'persist:browser-shell-host-default', hostSession: f.host, contentSession: f.content }), false)
  assert.equal(f.defaults.notifications, 'allow')
})

test('host policy is installed during window construction before any document load', () => {
  const source = readFileSync(new URL('../../src/main/windows/create-browser-window.ts', import.meta.url), 'utf8')
  const create = source.slice(source.indexOf('export function createBrowserWindow'))
  const policy = create.indexOf('configureInternalHostNotifications({')
  assert(policy > create.indexOf('new BrowserWindow(windowOptions)'))
  assert(policy < create.indexOf('beforeLoad?.('))
  assert(policy < create.indexOf('loadRenderer(window, traceId)'))
  assert.match(create, /contentSession: partition \? session\.fromPartition\(partition\) : session\.defaultSession/)
})
