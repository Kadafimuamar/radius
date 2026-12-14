// Disposable Tart guest ONLY. Real native warning + production force-close;
// app.relaunch is an explicit SDK stand-in, never a real update installation.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow, dialog, screen, session } from 'electron'

const vmName = 'radius-slack-weekly-b-20261204'
assert.equal(process.platform, 'darwin', 'macOS Tart guest required')
assert.equal(process.env.RADIUS_RESTART_DISPOSABLE_GUEST, '1')
assert.equal(process.env.RADIUS_RESTART_TART_VM, vmName)
assert.match(execFileSync('/usr/sbin/sysctl', ['-n', 'hw.model'], { encoding: 'utf8' }).trim(), /^VirtualMac/)
assert.equal(process.versions.electron, '44.2.0-sandbox.2.0.55')
assert.equal(realpathSync(process.execPath), realpathSync(process.env.RADIUS_ELECTRON_EXEC_PATH!))
assert.equal(createHash('sha256').update(readFileSync(process.execPath)).digest('hex'),
  '66c9709da2f4238ab5d49f33ea923d3aab9a902784cd03ac12ef9e12ba5332f0')
const dir = realpathSync(process.env.RADIUS_RESTART_TEST_DIR!)
const token = process.env.RADIUS_RESTART_RUN_TOKEN!
assert.match(token, /^[a-f0-9-]{36}$/)
const phase2 = process.argv.includes('--radius-restart-phase=2')
if (phase2) assert(process.argv.includes(`--radius-restart-token=${token}`))
app.setPath('userData', join(dir, 'profile'))
process.env.RADIUS_HOME = join(dir, 'radius-home')
app.getAppPath = () => process.env.RADIUS_APP_ROOT!
function event(type: string, data: unknown = {}) {
  const entry = { type, pid: process.pid, epochMs: Date.now(), monotonicSeconds: Number(process.hrtime.bigint()) / 1e9, data }
  appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(entry) + '\n')
  console.log(type, JSON.stringify(data))
}
const report = {
  passed: false, token, firstPid: process.pid, secondPid: 0,
  scope: 'Actual native warning and production coordinator/force closer on two owned fixture BrowserWindows; not full Radius. app.relaunch replaces the SDK boundary; no actual update installation.',
  nativeWarnings: 0, nativeHides: 0, nativeUpdates: 0, fallbackDialogs: 0,
  prepareBrowserWindowCloseCalls: 0, closeEventsDuringForce: 0,
  cancelledIntact: false, immutableWarning: false, persistenceCalls: 0,
  persistenceAborted: false, persistenceElapsedMs: 0, allOwnedWindowsDestroyed: false,
  relaunchRequested: false, actualProcessRestart: false, realSDKInstallCalls: 0,
  error: '',
}
const write = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value, null, 2))
const timeout = setTimeout(() => fail(new Error('Owned guest fixture deadline exceeded')), 45000)
function fail(error: unknown) {
  clearTimeout(timeout)
  report.error = String(error instanceof Error ? error.stack : error)
  event('FIXTURE_FAILED', { error: report.error })
  write('result.json', report)
  app.exit(1)
}
async function until(check: () => boolean, message: string, ms = 10000) {
  const deadline = Date.now() + ms
  while (!check()) { assert(Date.now() < deadline, message); await delay(25) }
}

app.whenReady().then(async () => {
  app.setActivationPolicy('accessory')
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !/^(data:|about:|devtools:)/.test(details.url) })
  })
  const displays = screen.getAllDisplays()
  assert.equal(displays.length, 1, 'Use the existing single Tart display, not a host virtual-display lease')
  const display = displays[0]
  event('guest-identity', { vmName, electron: process.versions.electron, display: { id: display.id, bounds: display.bounds, refreshHz: display.displayFrequency } })
  app.on('window-all-closed', () => { /* Relaunch is explicit; never implicit quit. */ })
  app.on('before-quit', () => assert.fail('Fixture must use app.exit, never app.quit'))

  if (phase2) {
    const marker = JSON.parse(readFileSync(join(dir, 'relaunch-marker.json'), 'utf8'))
    assert.equal(marker.token, token)
    assert.notEqual(marker.firstPid, process.pid, 'Relaunch must create a different process')
    write('phase2-started.json', { token, pid: process.pid, firstPid: marker.firstPid })
    await until(() => {
      try { process.kill(marker.firstPid, 0); return false } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
        throw error
      }
    }, 'First process must exit before relaunch acceptance')
    const first = JSON.parse(readFileSync(join(dir, 'phase1-result.json'), 'utf8'))
    assert.equal(first.token, token)
    assert.equal(first.firstPid, marker.firstPid)
    assert.equal(first.allOwnedWindowsDestroyed, true)
    assert.equal(first.relaunchRequested, true)
    assert.equal(first.prepareBrowserWindowCloseCalls, 0)
    Object.assign(report, first, { secondPid: process.pid, actualProcessRestart: true, passed: true })
    event('SECOND_PROCESS_VERIFIED', { firstPid: marker.firstPid, secondPid: process.pid, token })
    const w = new BrowserWindow({ show: false, width: 850, height: 520,
      x: display.workArea.x + 40, y: display.workArea.y + 40 })
    await w.loadURL('data:text/html,' + encodeURIComponent('<body style="font:24px system-ui;padding:48px"><h1>Owned fixture restarted</h1><p>New Electron process verified. SDK relaunch stand-in only; no update installed.</p></body>'))
    w.showInactive()
    event('RELAUNCHED_WINDOW_VISIBLE', { secondPid: process.pid })
    await delay(3000)
    w.destroy()
    event('GLOBAL_RESTART_COMPLETE', { firstPid: marker.firstPid, secondPid: process.pid })
    write('result.json', report)
    clearTimeout(timeout)
    app.exit(0)
    return
  }

  // Forward to the real native addon. N-API exports are non-writable; install
  // a facade in require.cache before the production loader caches the addon.
  const nativePath = join(app.getAppPath(), 'native/macos-worktree-delete-dialog/build/Release/worktree_delete_dialog_bridge.node')
  const require = createRequire(nativePath)
  const native = require(nativePath)
  const nativePayloads: string[] = []
  const facade = Object.create(null)
  for (const key of Object.getOwnPropertyNames(native)) {
    facade[key] = (...args: unknown[]) => {
      if (key === 'showWorktreeDeleteDialog') {
        report.nativeWarnings++
        nativePayloads.push(String(args[2]))
        event('native-warning', { id: args[0], payload: JSON.parse(String(args[2])) })
      }
      if (key === 'updateWorktreeDialog') { report.nativeUpdates++; assert.fail('Warning must never update') }
      if (key === 'hideWorktreeDeleteDialog') { report.nativeHides++; event('native-warning-hidden') }
      const result = native[key](...args)
      if (key === 'showWorktreeDeleteDialog') assert.equal(result, true, 'Actual native overlay must attach')
      return result
    }
  }
  require.cache[require.resolve(nativePath)]!.exports = facade
  dialog.showMessageBox = (() => { report.fallbackDialogs++; throw new Error('Native overlay fallback is not accepted evidence') }) as typeof dialog.showMessageBox
  const { globalRestart, prepareGlobalRestart } = await import('../../../src/main/lib/updates/restart-modal')
  const { UpdateRestartWindowClose } = await import('../../../src/main/windows/update-restart-window-close')
  const originalPrepare = BrowserWindow.prototype.prepareBrowserWindowClose
  assert.equal(typeof originalPrepare, 'function', 'Pinned fork must expose the real preflight API')
  BrowserWindow.prototype.prepareBrowserWindowClose = (() => {
    report.prepareBrowserWindowCloseCalls++
    throw new Error('Forced restart must NEVER call prepareBrowserWindowClose')
  }) as typeof originalPrepare
  let forcing = false
  const windows: BrowserWindow[] = []
  for (const name of ['Pitt', 'Quentin']) {
    const w = new BrowserWindow({ show: false, title: name, width: 1000, height: 700,
      x: display.workArea.x + 30, y: display.workArea.y + 30,
      webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false } })
    windows.push(w)
    await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<body style="font:22px system-ui;padding:40px;background:#edf0f4"><title>${name}</title><h1>${name} - owned restart fixture</h1><p>Real warning and forced close. Synthetic draft. No update installation.</p><textarea id="draft" style="width:85%;height:220px">${name} unsaved draft</textarea></body>`))
    await w.webContents.executeJavaScript(`window.onbeforeunload = event => {
      require('node:fs').appendFileSync(${JSON.stringify(join(dir, 'beforeunload-called'))}, 'called\\n');
      event.preventDefault(); event.returnValue = false; return false;
    }; typeof window.onbeforeunload`)
    w.on('close', e => { e.preventDefault(); if (forcing) report.closeEventsDuringForce++ })
    w.close()
    assert.equal(w.isDestroyed(), false, 'Ordinary close listener must veto closing')
    assert.equal(await w.webContents.executeJavaScript('typeof window.onbeforeunload'), 'function')
    w.showInactive()
  }
  assert.equal(BrowserWindow.getAllWindows().length, 2)
  write('fixture-ready.json', { token, pid: process.pid, displayId: display.id, windowIds: windows.map(w => w.id) })
  event('FIXTURE_READY')
  if (process.env.RADIUS_RESTART_CAPTURE_GATE) {
    await until(() => existsSync(process.env.RADIUS_RESTART_CAPTURE_GATE!), 'Capture gate not opened', 15000)
  }
  await delay(1000)
  const persist = async (signal: AbortSignal): Promise<void> => {
    report.persistenceCalls++
    signal.addEventListener('abort', () => { report.persistenceAborted = true; event('persistence-deadline') }, { once: true })
    event('persistence-start')
    await new Promise<void>(() => {}) // Deliberately unresponsive; production 6s bound must win.
  }
  const cancelled = prepareGlobalRestart(persist, 'fixture.force-restart')
  const firstView = globalRestart.snapshot()!
  assert.equal(firstView.phase, 'confirm')
  assert.equal(report.nativeWarnings, 1)
  await delay(1800)
  assert.deepEqual(globalRestart.snapshot(), firstView, 'Warning is immutable before the decision')
  globalRestart.action('cancel', firstView.revision)
  assert.equal(await cancelled, false)
  assert.equal(globalRestart.active, false)
  assert.equal(report.nativeHides, 1)
  assert.equal(report.persistenceCalls, 0)
  assert.equal(BrowserWindow.getAllWindows().length, 2)
  for (const [index, w] of windows.entries()) {
    assert.equal(w.isDestroyed(), false)
    assert.equal(await w.webContents.executeJavaScript('document.querySelector("#draft").value'), `${['Pitt', 'Quentin'][index]} unsaved draft`)
  }
  report.cancelledIntact = true
  event('CANCEL_KEPT_TWO_WINDOWS_AND_DRAFTS')
  await delay(1500)
  const accepted = prepareGlobalRestart(persist, 'fixture.force-restart')
  const view = globalRestart.snapshot()!
  assert.equal(view.phase, 'confirm')
  assert.equal(report.nativeWarnings, 2, 'Exactly one native warning per attempt')
  const payload = JSON.parse(nativePayloads[1])
  assert.match(payload.detail, /Restarting will stop running tasks/)
  assert.match(payload.detail, /Your saved workspace will reopen/)
  assert.match(payload.detail, /Unsaved changes may be lost/)
  assert.match(payload.detail, /private tabs won’t be restored/)
  assert.doesNotMatch(payload.detail, /force close|destroy|no further confirmation/i)
  assert.equal(payload.defaultAction, 'primary')
  assert.equal(payload.primaryKind, 'danger')
  await delay(2200)
  assert.deepEqual(globalRestart.snapshot(), view)
  assert.equal(report.nativeUpdates, 0)
  report.immutableWarning = true
  const start = Date.now()
  globalRestart.action('accept', view.revision)
  assert.equal(globalRestart.snapshot()?.phase, 'approved')
  assert.equal(globalRestart.committing, false, 'Do not force-close before bounded persistence finishes')
  assert.equal(report.nativeHides, 2, 'Consent hides warning immediately')
  event('CONSENT_WARNING_HIDDEN')
  assert.equal(await accepted, true)
  report.persistenceElapsedMs = Date.now() - start
  assert(report.persistenceElapsedMs >= 5900 && report.persistenceElapsedMs < 10000)
  assert.equal(report.persistenceAborted, true)
  assert.equal(report.persistenceCalls, 1)
  assert.equal(globalRestart.committing, true)
  assert.equal(report.nativeWarnings, 2)
  assert.equal(report.nativeUpdates, 0)
  assert.equal(report.prepareBrowserWindowCloseCalls, 0)
  event('BOUNDED_PERSISTENCE_FINISHED', { elapsedMs: report.persistenceElapsedMs })
  // Optional recorder handshake: the app-filtered warning movie ends before
  // its owned PID exits. Separate token-bound receipts prove actual relaunch.
  if (process.env.RADIUS_RESTART_CAPTURE_STOP_ACK) {
    event('CAPTURE_STOP_REQUEST')
    await until(() => existsSync(process.env.RADIUS_RESTART_CAPTURE_STOP_ACK!), 'Recorder did not finalize', 10000)
  }
  const closer = new UpdateRestartWindowClose(() => BrowserWindow.getAllWindows())
  forcing = true
  assert.equal(await closer.closeAll({ force: true }), true)
  assert(windows.every(w => w.isDestroyed()))
  assert.equal(BrowserWindow.getAllWindows().length, 0)
  assert.equal(report.closeEventsDuringForce, 0)
  assert.equal(existsSync(join(dir, 'beforeunload-called')), false, 'Force destroy bypasses beforeunload')
  assert.equal(report.prepareBrowserWindowCloseCalls, 0)
  report.allOwnedWindowsDestroyed = true
  event('FORCE_CLOSED_TWO_OWNED_WINDOWS')
  globalRestart.dismiss()
  // Explicit SDK stand-in: only this disposable owned process relaunches.
  report.relaunchRequested = true
  write('relaunch-marker.json', { token, firstPid: process.pid, execPath: process.execPath, at: Date.now() })
  write('phase1-result.json', report)
  event('RELAUNCH_STAND_IN', { firstPid: process.pid })
  app.relaunch({ execPath: process.execPath, args: [process.argv[1], '--use-mock-keychain', '--disable-background-networking', '--radius-restart-phase=2', `--radius-restart-token=${token}`] })
  clearTimeout(timeout)
  app.exit(0)
}).catch(fail)
