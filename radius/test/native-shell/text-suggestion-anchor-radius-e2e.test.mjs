// Run this file through pnpm test:macos-e2e with RADIUS_E2E_FILES set.
// Exercises the existing BUILT Radius app and selected Electron lane, recording
// artifact hashes rather than claiming a fresh source build. No SMS/Passwords
// database is read.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { setTimeout, clearTimeout } from 'node:timers'
import { setTimeout as pause } from 'node:timers/promises'
import WebSocket from 'ws'
import messagesAssertions from './fixtures/text-suggestion-messages-assertions.cjs'

const radius = resolve(import.meta.dirname, '../..')
const liveMessages = process.env.RADIUS_TEXT_ANCHOR_LIVE_MESSAGES === '1'
const liveSeconds = liveMessages ? 600 : 0
const expectedCodes = (process.env.RADIUS_TEXT_ANCHOR_EXPECTED_CODES || '').split(',').filter(Boolean)
const fixture = `<!doctype html><meta charset="utf-8"><title>Text suggestion anchor regression</title>
<style>body{margin:0;height:1800px;background:white;font:16px Arial}main{padding:180px 40px}
label{display:block;margin-bottom:28px}input{display:block;box-sizing:border-box;width:280px;height:48px;
border:1px solid #168cff;padding:12px;font:16px/22px Arial}h1{font-size:24px}</style>
<main><h1>Owned local sign-in fixture</h1>
<label>Email or username<input id="username" autocomplete="username" spellcheck="false"></label>
<label>Plain text<input id="plain" autocomplete="off" spellcheck="false"></label>
<label>Verification code<input id="otp" autocomplete="one-time-code" inputmode="numeric"></label></main>
<script>window.liveInputEvents=[];document.addEventListener('input',e=>{
if(e.target instanceof HTMLInputElement)window.liveInputEvents.push({id:e.target.id,value:e.target.value,
trusted:e.isTrusted,inputType:e.inputType,time:performance.now()});});</script>`

class Inspector {
  constructor(url) {
    this.pending = new Map(); this.id = 0; this.ws = new WebSocket(url)
    this.ready = new Promise((done, fail) => { this.ws.once('open', done); this.ws.once('error', fail) })
    this.ws.on('message', data => {
      const m = JSON.parse(String(data)), p = this.pending.get(m.id)
      if (!p) return
      this.pending.delete(m.id); clearTimeout(p.timer)
      if (m.error) p.fail(Error(m.error.message)); else p.done(m.result)
    })
    this.ws.on('close', () => {
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.fail(Error('Inspector closed')) }
      this.pending.clear()
    })
  }
  async evaluate(expression, timeout = 15000) {
    await this.ready
    const id = ++this.id
    const result = await new Promise((done, fail) => {
      const timer = setTimeout(() => { this.pending.delete(id); fail(Error('Inspector evaluation timed out')) }, timeout)
      this.pending.set(id, { done, fail, timer })
      this.ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
    })
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    return result.result?.value
  }
  close() { this.ws.close() }
}

async function freePort() {
  const server = createServer()
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const port = server.address().port
  await new Promise(done => server.close(done))
  return port
}

// The geometry probe compiles against the Electron fork's Chromium sources
// and checks the lane's build receipt, so it runs only with a built fork lane
// (pnpm test:macos-e2e with RADIUS_E2E_FILES set); app CI uses the npm fork binary.
const laneSkip = process.platform !== 'darwin'
  ? 'AppKit text-suggestion E2E requires macOS'
  : !process.env.RADIUS_TEXT_ANCHOR_LANE_ROOT || !process.env.RADIUS_TEXT_ANCHOR_BUILD_RECEIPT
    ? 'Needs a built Electron fork lane (RADIUS_TEXT_ANCHOR_LANE_ROOT, RADIUS_TEXT_ANCHOR_BUILD_RECEIPT); run pnpm test:macos-e2e with RADIUS_E2E_FILES set'
    : false

test('real Radius supplies on-page AppKit text-suggestion anchors across layout changes', {
  skip: laneSkip, timeout: 240000 + liveSeconds * 1000,
}, async t => {
  assert(process.env.CODEX_VIRTUAL_DISPLAY_ID, 'Run via pnpm test:macos-e2e with RADIUS_E2E_FILES set (isolated display required)')
  assert(process.env.RADIUS_ELECTRON_EXEC_PATH && process.env.RADIUS_ELECTRON_NODE_HEADERS, 'Exact Electron lane required')
  const executable = await realpath(process.env.RADIUS_ELECTRON_EXEC_PATH)
  const output = await mkdtemp(join(process.env.RADIUS_TEXT_ANCHOR_OUTPUT_ROOT || tmpdir(), 'radius-text-anchor-'))
  t.diagnostic(`Evidence: ${output}`)
  const userData = join(output, 'profile'), home = join(output, 'home')
  await mkdir(join(userData, 'agent-runtimes'), { recursive: true }); await mkdir(home)
  await mkdir(join(output, 'display-probe-profile'))
  await writeFile(join(userData, 'agent-runtimes/.radius-provisioning.json'), JSON.stringify({ schemaVersion: 1,
    agents: { codex: { retention: 'evicted' }, 'claude-code': { retention: 'evicted' } } }))
  await writeFile(join(home, 'config.toml'), 'version = 1\n[appearance]\ntheme = "light"\n')
  const artifacts = {}
  for (const file of ['out/main/main.js', 'out/renderer/index.html', 'native/macos-native-browser-shell/build/Release/libRadiusNativeTabs.dylib']) {
    artifacts[file] = createHash('sha256').update(await readFile(join(radius, file))).digest('hex')
  }
  const receipt = JSON.parse(await readFile(process.env.RADIUS_TEXT_ANCHOR_BUILD_RECEIPT, 'utf8'))
  assert.equal(await realpath(receipt.binary.path), executable, 'receipt must describe the selected executable')
  assert.equal(await realpath(receipt.worktreeRoot), await realpath(process.env.RADIUS_TEXT_ANCHOR_LANE_ROOT), 'receipt lane identity')
  await writeFile(join(output, 'build-inputs.json'), JSON.stringify({ executable, artifacts, receipt,
    note: 'Tests existing built artifacts; hashes identify exactly what was exercised. Receipt does not establish source freshness.' }, null, 2))
  execFileSync('xcrun', ['clang++', '-std=c++20', '-fobjc-arc', '-shared', '-undefined', 'dynamic_lookup',
    '-framework', 'AppKit', '-DNAPI_VERSION=8', '-I', process.env.RADIUS_ELECTRON_NODE_HEADERS,
    join(import.meta.dirname, 'fixtures/text-suggestion-anchor-probe.mm'), '-o', join(output, 'anchor-probe.node')])
  execFileSync('xcrun', ['clang++', '-std=c++20', '-fobjc-arc', '-framework', 'AppKit',
    '-I', join(process.env.RADIUS_TEXT_ANCHOR_LANE_ROOT, 'src'),
    join(import.meta.dirname, 'fixtures/text-suggestion-autofill-geometry-test.mm'), '-o', join(output, 'autofill-geometry-test')])
  t.diagnostic(execFileSync(join(output, 'autofill-geometry-test'), { encoding: 'utf8' }).trim())
  if (process.env.RADIUS_TEXT_ANCHOR_SCREENSHOTS === '1') {
    execFileSync('xcrun', ['clang++', '-std=c++20', '-fobjc-arc', '-framework', 'AppKit',
      '-framework', 'ScreenCaptureKit', '-framework', 'CoreGraphics',
      join(import.meta.dirname, 'fixtures/text-suggestion-window-capture.mm'), '-o', join(output, 'window-capture')])
  }
  const env = { ...process.env, RADIUS_HOME: home, BROWSER_SHELL_USER_DATA_DIR: userData,
    RADIUS_TEXT_ANCHOR_RUN_DIR: output,
    BROWSER_SHELL_SKIP_STARTUP_NUX: '1', BROWSER_SHELL_SUPPRESS_WINDOW_ACTIVATION: '1',
    BROWSER_SHELL_KEEP_WINDOWS_HIDDEN: '0', BSHELL_TEST_BRIDGE: '1', RADIUS_AUTH_BYPASS: '1',
    ELECTRON_EARLY_REGISTER_SCHEMES: JSON.stringify([{ scheme: 'radius', privileges:
      { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]) }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  delete env.ELECTRON_OVERRIDE_DIST_PATH
  // Use a window-free observer; validate against the lease's independently
  // observed AppKit bounds before Radius is allowed to create any visible UI.
  const geometry = execFileSync(executable, [join(import.meta.dirname, 'fixtures/text-suggestion-anchor-radius.cjs'), '--text-anchor-display-probe'],
    { env, encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL' })
  const { textAnchorDisplay: display, primary } = JSON.parse(geometry.split('\n').find(line => line.startsWith('{"textAnchorDisplay":')))
  const point = Object.fromEntries(['X', 'Y', 'WIDTH', 'HEIGHT'].map(k => [k.toLowerCase(), Number(env[`CODEX_VIRTUAL_DISPLAY_POINT_BOUNDS_${k}`])]))
  assert.deepEqual(display.bounds, { x: point.x, y: primary.bounds.height - point.y - point.height, width: point.width, height: point.height })
  assert(display.bounds.width >= 1500 && display.bounds.height >= 1000)
  env.BROWSER_SHELL_INITIAL_WINDOW_BOUNDS = [display.bounds.x + 40, display.bounds.y + 40, 1200, 850].join(',')
  await writeFile(join(output, 'display.json'), JSON.stringify({ display, point, primary }, null, 2))
  const server = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(fixture) })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${server.address().port}`
  const inspectorPort = await freePort()
  // A live system-service check must not substitute the mock keychain used by
  // unattended geometry tests. The profile remains isolated in both modes.
  const keychainFlags = process.env.RADIUS_TEXT_ANCHOR_LIVE_MESSAGES === '1' ? [] : ['--use-mock-keychain']
  const child = spawn(executable, [`--inspect=127.0.0.1:${inspectorPort}`, radius, ...keychainFlags, '--disable-background-networking'],
    { cwd: radius, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const log = createWriteStream(join(output, 'electron.log'))
  child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false })
  let inspector
  const exited = new Promise(done => { child.once('exit', done); child.once('error', done) })
  const watchdog = setTimeout(() => child.kill('SIGTERM'), 210000 + liveSeconds * 1000)
  async function until(check, label) {
    let lastError
    const end = Date.now() + 60000
    while (Date.now() < end) {
      assert.equal(child.exitCode, null, `Radius exited before ${label}; see ${output}/electron.log`)
      try { const value = await check(); if (value) return value } catch (error) { lastError = error }
      await pause(100)
    }
    throw Error(`Timed out: ${label}; ${lastError?.message || ''}; evidence ${output}`)
  }
  try {
    const target = await until(async () => (await (await globalThis.fetch(`http://127.0.0.1:${inspectorPort}/json/list`)).json())[0], 'main inspector')
    inspector = new Inspector(target.webSocketDebuggerUrl)
    await until(() => inspector.evaluate(`(async () => {
      const {BrowserWindow}=process.mainModule.require('electron');
      const w=BrowserWindow.getAllWindows().find(w=>w.getBrowserTabs?.().length);
      return !!w && await w.webContents.executeJavaScript('Boolean(window.browserShell&&window.webContents&&document.querySelector(".window-frame[data-native-sidebar-mode=native]"))');
    })()`), 'real Radius native shell')
    const report = await inspector.evaluate(`process.mainModule.require(${JSON.stringify(join(import.meta.dirname, 'fixtures/text-suggestion-anchor-radius.cjs'))})(${JSON.stringify({ output, origin, displayId: display.id })})`, 150000)
    t.diagnostic(`${report.cases.filter(c => c.passed).length}/${report.cases.length} real-app geometry scenarios passed; actual Messages validation is separate`)
    if (process.env.RADIUS_TEXT_ANCHOR_LIVE_MESSAGES === '1') {
      assert(expectedCodes.length > 0 && new Set(expectedCodes).size === expectedCodes.length &&
        expectedCodes.every(c => /^\d{6}$/.test(c)), 'Live mode requires distinct expected six-digit dummy codes')
      const validation = { passed: false, expectedCount: expectedCodes.length, cases: [],
        realSystemPopup: true, note: 'Requires actual Messages delivery and a native click; no code injection.' }
      let popupProof
      // Deliberately separate human/system-popup validation from geometry
      // assertions. No SMS is generated and no popup result is fabricated.
      await writeFile(join(output, 'live-ready.json'), JSON.stringify({ pid: child.pid, executable,
        origin, display, inspectorPort, geometryPassed: report.passed }, null, 2))
      process.stdout.write(`LIVE MESSAGES CHECK READY: ${output} (${liveSeconds}-second window)\n`)
      for (let i = 0; i < liveSeconds && child.exitCode === null; i++) {
        if (await readFile(join(output, 'live-complete.json'), 'utf8').then(() => true, () => false)) break
        await pause(1000)
        const state = await inspector.evaluate(`(async () => {
          const {BrowserWindow}=process.mainModule.require('electron');
          const w=BrowserWindow.getAllWindows().find(w=>w.getBrowserTabs?.().length);
          try {
            const native=JSON.parse(process.mainModule.require(${JSON.stringify(join(output, 'anchor-probe.node'))}).snapshot(w.getNativeWindowHandle()));
            const active=await w.webContents.executeJavaScript('window.webContents.getCurrentWindowSnapshot().activeTabId');
            const tab=w.getBrowserTabs().find(t=>t.webContentsHandleId===active);
            if (!tab?.webContents?.getURL().startsWith(${JSON.stringify(origin)})) return {native};
            const dom=await tab.webContents.executeJavaScript(\`(() => {
              const e=document.activeElement, r=e?.getBoundingClientRect();
              return {id:e?.id,value:e?.value,focused:document.hasFocus(),now:performance.now(),
                field:r?{x:r.x,y:r.y,width:r.width,height:r.height}:null,
                values:Object.fromEntries([...document.querySelectorAll('input')].map(i=>[i.id,i.value])),
                events:window.liveInputEvents||[]};
            })()\`);
            dom.zoom=tab.webContents.getZoomFactor();
            return {native,dom,pid:process.pid,time:Date.now()};
          }
          catch(error) { return {error:String(error)}; }
        })()`)
        await writeFile(join(output, 'live-native-state.json'), JSON.stringify(state, null, 2))
        popupProof = messagesAssertions.findOnPagePopup(state) || popupProof
        for (const code of expectedCodes) {
          if (!validation.cases.some(c => c.code === code) && messagesAssertions.acceptsTrustedFill(popupProof, state, code)) {
            validation.cases.push({ code, before: popupProof, after: state })
            popupProof = null
          }
        }
        validation.passed = expectedCodes.length > 0 && validation.cases.length === expectedCodes.length
        await writeFile(join(output, 'messages-validation.json'), JSON.stringify(validation, null, 2))
      }
      if (expectedCodes.length) assert(validation.passed, `Live Messages validation incomplete: ${validation.cases.length}/${expectedCodes.length}; ${output}`)
      t.diagnostic(`${validation.cases.length}/${expectedCodes.length} real Messages popup placements and trusted fills verified`)
    }
    const failures = report.cases.filter(c => !c.passed).map(c => `${c.name}: ${c.error?.split('\n')[0]}`)
    assert.equal(report.passed, true, `${report.error || failures.join('\n')}\nEvidence: ${output}`)
    assert.equal(report.cases.length, 21)
    assert.equal(report.messagesPopupTested, false, 'Do not mislabel geometry coverage as actual Messages popup coverage')
  } finally {
    clearTimeout(watchdog)
    inspector?.close()
    child.kill('SIGTERM')
    const hardStop = setTimeout(() => child.kill('SIGKILL'), 5000)
    await exited; clearTimeout(hardStop)
    await new Promise(done => server.close(done))
    await new Promise(done => log.end(done))
  }
})
