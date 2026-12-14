/* global require, process, __dirname */
/* eslint-disable @typescript-eslint/no-require-imports -- Electron fixture is CommonJS. */
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const { writeFileSync, mkdirSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { execFileSync } = require('node:child_process')
const { nativeShellStateDelta, writeNativeShellState, sanitizeNativeBrowserShellState } =
  require(process.env.RADIUS_SHELL_DELTA_RUNTIME)
const addon = require(process.env.RADIUS_NATIVE_SHELL_ADDON ||
  resolve(__dirname, '../../../native/macos-native-browser-shell/build/Release/native_browser_shell_bridge.node'))
const output = process.env.RADIUS_SHELL_DELTA_OUTPUT
assert(output)
// This fixture must not acquire windows or accessibility focus on the user's desktop.
assert.match(execFileSync('/usr/sbin/sysctl', ['-n', 'hw.model'], { encoding: 'utf8' }), /^VirtualMac/)
mkdirSync(output, { recursive: true })
app.setPath('userData', join(output, 'profile'))
app.on('window-all-closed', () => {})
app.whenReady().then(async () => {
  app.setActivationPolicy('accessory')
  const window = new BrowserWindow({ show: false, width: 1000, height: 700 })
  const shellId = 'delta-runtime'
  const writes = []
  let state = sanitizeNativeBrowserShellState({
    shellId, revision: 1, nativeRevision: 1, nativeLayoutRevision: 1,
    activeTabId: 1, sidebarWidth: 320,
    tabs: [{ tabId: 1, title: 'One', active: true }, { tabId: 2, title: 'Two' }],
  })
  try {
    await window.loadURL('data:text/html,<title>Native delta qualification</title>')
    assert.equal(typeof addon.updateNativeBrowserShellStateV2, 'function')
    assert.equal(addon.showNativeBrowserShellWithModelOwner(shellId, window.getNativeWindowHandle(),
      window.getNativeWindowHandle(), JSON.stringify(state), () => {}, () => {}), true)
    const send = payload => {
      writes.push(JSON.parse(payload))
      return addon.updateNativeBrowserShellStateV2(shellId, payload)
    }
    const publish = patch => {
      const next = { ...state, ...patch, revision: state.revision + 1 }
      assert.equal(writeNativeShellState(send, next, state), true)
      state = next
    }
    publish({ activeTabId: 2, tabs: state.tabs.map(tab => ({ ...tab, active: tab.tabId === 2 })) })
    const stale = nativeShellStateDelta({ ...state, revision: 1 }, { ...state, revision: 3 })
    assert.equal(addon.updateNativeBrowserShellStateV2(shellId, JSON.stringify(stale)), false)
    publish({ tabs: [state.tabs[1], { ...state.tabs[0], tabId: 3, title: 'Added' }, state.tabs[0]] })
    publish({ tabs: state.tabs.slice(0, 2), profileName: 'Updated profile' })
    assert.equal(writes.length, 3)
    assert(writes.every(value => value.updateType === 'tab-delta-v1'), 'No hidden full-state recovery')
    const acceptedRevision = state.revision
    // Simulate a dropped/externally superseded publication. The production
    // writer must recover exactly once, then resume deltas from that snapshot.
    const staleBase = { ...state, revision: 1 }
    assert.equal(writeNativeShellState(send, { ...state, revision: state.revision + 1 }, staleBase), true)
    state = { ...state, revision: state.revision + 1 }
    assert.equal(writes.length, 5)
    assert.equal(writes[4].updateType, undefined)
    publish({ profileName: 'Recovered' })
    assert.equal(writes[5].updateType, 'tab-delta-v1')
    addon.hideNativeBrowserShell(shellId)
    assert.equal(addon.updateNativeBrowserShellStateV2(shellId, JSON.stringify(state)), false)
    writeFileSync(join(output, 'shell-delta.json'), JSON.stringify({
      passed: true, versions: process.versions, acceptedRevision, finalRevision: state.revision,
      updateKinds: writes.map(value => value.updateType || 'full'), globalInput: false,
      scope: 'Real Node/Objective-C++/Swift attach/update/recovery; not visible-frame or full Radius qualification',
    }, null, 2))
  } finally { window.destroy() }
  app.exit(0)
}).catch(error => {
  writeFileSync(join(output, 'shell-delta-error.txt'), error.stack || String(error))
  app.exit(1)
})
