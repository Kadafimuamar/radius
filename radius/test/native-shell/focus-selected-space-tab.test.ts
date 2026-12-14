import assert from 'node:assert/strict'
import test from 'node:test'
import { focusSelectedSpaceTab } from '../../src/main/features/profiles/window-manager/focus-selected-space-tab'

test('an older Electron cannot substitute application focus inference', () => {
  assert.throws(() => focusSelectedSpaceTab({ id: 1 }), /requires the native active pane focus API/)
})

for (const accepted of [true, false]) {
  test(`Space focus delegates once without reads or retries: ${accepted}`, () => {
    const calls: unknown[] = []
    const window = {
      id: 1,
      getActiveBrowserTabId: () => assert.fail('no app-owned active-tab lookup'),
      getBrowserTab: () => assert.fail('no app-owned metadata serialization'),
      getBrowserTabs: () => assert.fail('no app-owned window scan'),
      focusBrowserTabViewport: () => assert.fail('no inferred target'),
      focusActiveBrowserTabViewport: (...args: unknown[]) => { calls.push(args); return accepted },
    }
    focusSelectedSpaceTab(window)
    assert.deepEqual(calls, [[{ preserveWindowActivation: true }]])
  })
}

test('native focus failure propagates without a fallback or delayed retry', () => {
  let calls = 0
  assert.throws(() => focusSelectedSpaceTab({
    id: 1,
    focusActiveBrowserTabViewport: () => { calls++; throw Error('retired') },
  }), /retired/)
  assert.equal(calls, 1)
})
