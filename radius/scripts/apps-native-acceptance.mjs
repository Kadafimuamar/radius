#!/usr/bin/env node
// Owned-process native acceptance, not a runtime bypass. App operations use
// the public CLI or the actual installed document's narrow preload bridge.
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { createWriteStream } from 'node:fs'
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { WebSocket } from 'ws'
import { assertProbeDisplayInventory, assertProbeDisplayIsolation, assertProbeDisplayPreflight, probeDisplayWasRemoved } from './native-browser-probe-display-state.mjs'
import { acceptanceAuthEnvironment, acceptanceBuildFiles, assertAcceptanceLaunch, completeAcceptanceResult, disposableAcceptanceSession, resolveAcceptanceTarget } from './apps-acceptance-target.mjs'
import { acceptanceWindowBounds, showAcceptanceWindow } from './apps-acceptance-window.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repository = process.env.RADIUS_APPS_REPOSITORY
assert.ok(repository, 'Set RADIUS_APPS_REPOSITORY to the standalone apps checkout')
const runDir = process.env.RADIUS_APPS_ACCEPTANCE_DIR || await mkdtemp(join(tmpdir(), 'radius-apps-native-'))
const record = (name, value) => writeFile(join(runDir, name), JSON.stringify(value, null, 2) + '\n')
const inventory = () => JSON.parse(execFileSync('/usr/bin/swift', [join(root, 'scripts/apps-display-inventory.swift')], { encoding: 'utf8', timeout: 20_000 }))
const pause = ms => new Promise(r => setTimeout(r, ms))
const event = (stage, details = {}) => console.log(JSON.stringify({ stage, ...details }))
async function wait(check, label, timeout = 60_000) {
  const end = Date.now() + timeout
  let last
  while (Date.now() < end) {
    try { const result = await check(); if (result) return result } catch (error) { last = error }
    await pause(150)
  }
  throw new Error(`Timeout: ${label}${last ? ` (${last.message})` : ''}`)
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([new Promise(r => child.once('exit', r)), pause(5000)])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await new Promise(r => child.once('exit', r))
  }
}
await mkdir(runDir, { recursive: true, mode: 0o700 })

if (!process.argv.includes('--leased')) {
  assert.equal((await readdir(runDir)).length, 0, 'Acceptance output directory must be new and empty')
  const skill = process.env.RADIUS_VIRTUAL_DISPLAY_SKILL
  assert.ok(skill, 'Set RADIUS_VIRTUAL_DISPLAY_SKILL to the verified display skill directory')
  for (const path of acceptanceBuildFiles) await access(join(root, path))
  // Reuse the skill sources but keep binaries and compiler caches owned by
  // this run, so another task's display runner cannot be replaced or reused.
  const bin = join(runDir, 'display-skill/scripts'), moduleCache = join(runDir, 'module-cache')
  await mkdir(bin, { recursive: true }); await mkdir(moduleCache)
  const compilerEnv = { ...process.env, CLANG_MODULE_CACHE_PATH: moduleCache, SWIFT_MODULECACHE_PATH: moduleCache }
  const runnerSource = await readFile(join(skill, 'scripts/virtual-display-run.swift'), 'utf8')
  assert.ok(runnerSource.includes('acquirePooledSerial'), 'Use the current pooled-serial virtual-display skill')
  for (const file of ['build.sh', 'virtual-display-run', 'virtual-display-run.swift',
    'virtual-display-bridge.mm', 'virtual-display-bridge.h', 'colorsync-display-gc.swift']) {
    await copyFile(join(skill, 'scripts', file), join(bin, file))
  }
  execFileSync(join(bin, 'build.sh'), [], { env: compilerEnv, timeout: 60_000 })
  const hygiene = execFileSync(join(bin, '.build/colorsync-display-gc'), [], { encoding: 'utf8', timeout: 20_000 })
  await writeFile(join(runDir, 'colorsync-dry-run.txt'), hygiene)
  const stale = /stale: (\d+)/.exec(hygiene)
  assert.ok(stale, 'ColorSync dry run must report stale display count')
  assert.ok(Number(stale[1]) <= 20, 'Stop and request ColorSync registry cleanup before creating another display')
  const before = inventory()
  assertProbeDisplayPreflight(before)
  await record('displays-before.json', before)
  const child = spawn(join(bin, 'virtual-display-run'), [
    '--name', 'Codex Radius Apps Acceptance', '--refresh', '100', '--min-refresh', '100',
    '--metadata', join(runDir, 'display-lease.json'), '--', process.execPath,
    fileURLToPath(import.meta.url), '--leased',
  ], { env: { ...compilerEnv, RADIUS_APPS_ACCEPTANCE_DIR: runDir }, stdio: 'inherit' })
  let interrupted = false
  // Signal the owned Node child cooperatively, not the Swift lease owner:
  // the display must outlive Electron, even if the outer command is interrupted.
  const interrupt = () => { interrupted = true; void writeFile(join(runDir, 'stop-request'), 'stop\n') }
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt)
  const code = await new Promise((res, rej) => { child.once('error', rej); child.once('exit', code => res(code)) })
  const lease = JSON.parse(await readFile(join(runDir, 'display-lease.json'), 'utf8'))
  // The display backend briefly creates a teardown helper. Wait only for
  // observations to settle; never mutate or ignore unexpected displays.
  let after, removed = false
  const observations = [], deadline = Date.now() + 10_000
  do {
    after = inventory()
    removed = probeDisplayWasRemoved(after.screens, lease.displayID) && !after.online.some(d => d.displayID === lease.displayID)
    observations.push({ at: Date.now(), inventory: after })
    if (removed && JSON.stringify(after) === JSON.stringify(before)) break
    await pause(100)
  } while (Date.now() < deadline)
  await record('displays-after.json', after)
  await record('display-teardown-observations.json', observations)
  const teardown = { displayRemoved: removed,
    originalDisplaysPreserved: JSON.stringify(after) === JSON.stringify(before), interrupted, childExitCode: code }
  await record('teardown.json', teardown)
  const scenario = await readFile(join(runDir, 'scenario-result.json'), 'utf8').then(JSON.parse,
    error => ({ passed: false, error: `Scenario did not produce a result: ${error.message}` }))
  const result = completeAcceptanceResult(scenario, teardown)
  await record('result.json', result)
  assert.ok(removed, 'Leased display must disappear')
  assert.deepEqual(after.online, before.online, 'Original online display configuration must be restored')
  assert.deepEqual(after.screens, before.screens, 'Original AppKit display configuration must be restored')
  event('native acceptance finished', { runDir, code })
  process.exitCode = result.passed ? 0 : 1
} else {
  await acceptance()
}

async function cdp(url) {
  const socket = new WebSocket(url)
  await new Promise((res, rej) => { socket.once('open', res); socket.once('error', rej) })
  let next = 0
  const requests = new Map()
  socket.on('message', bytes => {
    const value = JSON.parse(String(bytes)), pending = requests.get(value.id)
    if (!pending) return
    requests.delete(value.id); clearTimeout(pending.timer)
    if (value.error) pending.reject(new Error(value.error.message)); else pending.resolve(value.result)
  })
  socket.on('close', () => { for (const p of requests.values()) { clearTimeout(p.timer); p.reject(new Error('CDP disconnected')) }; requests.clear() })
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next
    const timer = setTimeout(() => { requests.delete(id); reject(new Error(`CDP timeout ${method}`)) }, 15_000)
    requests.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }))
  })
  return { close: () => socket.close(), call, async evaluate(expression) {
    const value = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true })
    if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text)
    return value.result?.value
  } }
}
async function port() {
  const server = createServer(); await new Promise(r => server.listen(0, '127.0.0.1', r))
  const value = server.address().port; await new Promise(r => server.close(r)); return value
}

async function acceptance() {
  const before = JSON.parse(await readFile(join(runDir, 'displays-before.json'), 'utf8'))
  const leased = inventory(), lease = JSON.parse(await readFile(process.env.CODEX_VIRTUAL_DISPLAY_METADATA, 'utf8'))
  assertProbeDisplayPreflight(before)
  assertProbeDisplayInventory(leased)
  const displayEvidence = assertProbeDisplayIsolation(before.screens, leased.screens, lease)
  assert.equal(leased.online.length, before.online.length + 1)
  const initialBounds = acceptanceWindowBounds(leased.online.find(display => display.displayID === lease.displayID))
  await record('display-isolation.json', { ...displayEvidence, online: leased.online })
  const packagedApp = process.env.RADIUS_APPS_PACKAGED_APP
  const target = await resolveAcceptanceTarget({ root, packagedApp,
    electron: packagedApp ? undefined : process.env.RADIUS_ELECTRON_EXEC_PATH || execFileSync(process.execPath,
      [join(root, 'scripts/resolve-electron-exec-path.cjs')], { encoding: 'utf8' }).trim() })
  const electron = target.executable, hashes = target.hashes
  await record('build-identity.json', { root, electron, hostCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    trackedDiffSha256: createHash('sha256').update(execFileSync('git', ['diff', '--binary'], { cwd: root })).digest('hex'),
    publicAppsCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim(), hashes, target })
  const { snapshotBundle } = await import(pathToFileURL(join(repository, 'tooling/bundle.mjs')))
  const { validateAppBundleFiles, appRevocationSigningMessage } = await import(pathToFileURL(join(repository, 'vendor/apps-sdk/release.js')))
  const { canonicalAppJson } = await import(pathToFileURL(join(repository, 'vendor/apps-sdk/index.js')))
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const publisherId = 'test.native.acceptance', keyId = 'ephemeral-native'
  await record('trust.json', { [keyId]: { publisherId, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() } })
  const releases = new Map(), snapshots = {}
  function envelope(files) {
    const bundle = validateAppBundleFiles(files)
    const payload = { appId: bundle.manifest.id, version: bundle.manifest.version, apiVersion: bundle.manifest.apiVersion, publisherId, digest: bundle.digest, files }
    const release = { schemaVersion: 1, keyId, payload, signature: sign(null, Buffer.from(canonicalAppJson(payload)), privateKey).toString('base64') }
    releases.set(bundle.digest, { release, manifest: bundle.manifest }); return release
  }
  for (const slug of ['reading-queue', 'focus-layout', 'scheduled-report-lab']) {
    snapshots[slug] = await snapshotBundle(join(repository, 'apps', slug, 'bundle'))
    envelope(snapshots[slug].files)
  }
  let revocations = [], escapeRequests = 0
  const server = createServer((req, res) => {
    if (req.url === '/escape') escapeRequests++
    const catalog = { schemaVersion: 1, releases: [...releases].map(([digest, { manifest }]) => ({
      appId: manifest.id, version: manifest.version, apiVersion: manifest.apiVersion, publisherId,
      digest, manifest, releaseUrl: `/api/radius-apps/releases/${digest}`,
    })) }
    const data = req.url === '/api/radius-apps' ? catalog : req.url === '/api/radius-apps/revocations'
      ? { schemaVersion: 1, revocations } : releases.get(req.url?.split('/').at(-1))?.release
    if (data) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)) }
    else { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><title>Acceptance source</title><h1>Synthetic local source</h1>') }
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`
  const profile = join(runDir, 'user-data'), home = join(runDir, 'home'), registry = join(runDir, 'registry')
  for (const path of [home, registry, join(profile, 'agent-runtimes')]) await mkdir(path, { recursive: true, mode: 0o700 })
  await writeFile(join(profile, 'agent-runtimes/.radius-provisioning.json'), JSON.stringify({ schemaVersion: 1, agents: { codex: { retention: 'evicted' }, 'claude-code': { retention: 'evicted' } } }))
  if (target.packaged) await writeFile(join(profile, 'workos-auth-session.json'), JSON.stringify(disposableAcceptanceSession()), { mode: 0o600 })
  const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR || tmpdir(), HOME: home, CFFIXED_USER_HOME: home, LANG: 'en_US.UTF-8',
    RADIUS_HOME: join(home, '.radius'), RADIUS_AUTOMATION_REGISTRY_DIR: registry,
    BROWSER_SHELL_USER_DATA_DIR: profile, BROWSER_SHELL_SKIP_STARTUP_NUX: '1',
    BROWSER_SHELL_SUPPRESS_WINDOW_ACTIVATION: '1', BROWSER_SHELL_KEEP_WINDOWS_HIDDEN: '1',
    BROWSER_SHELL_INITIAL_WINDOW_BOUNDS: [initialBounds.x, initialBounds.y, initialBounds.width, initialBounds.height].join(','),
    BSHELL_TEST_BRIDGE: '1', ...acceptanceAuthEnvironment(target.packaged), RADIUS_EXPERIMENTAL_APPS: '1',
    RADIUS_APPS_CATALOG_URL: origin + '/api/radius-apps', RADIUS_APPS_ALLOW_LOOPBACK_HTTP: '1',
    RADIUS_APPS_TRUST_KEYS_FILE: join(runDir, 'trust.json'), RADIUS_SWIFT_OMNIBAR: '1', VITE_RADIUS_NATIVE_SHELL: '1',
  }
  let child, main, shell, sockets = [], launchNumber = 0
  const stages = []
  const pass = (name, details = {}) => { stages.push({ name, ...details }); event('passed', { name }) }
  const cleanup = async () => { for (const s of sockets) s.close(); sockets = []; await stop(child) }
  let stopping = false
  const interrupted = () => { if (stopping) return; stopping = true; void cleanup().finally(() => process.exit(130)) }
  process.once('SIGINT', interrupted); process.once('SIGTERM', interrupted)
  const stopWatcher = setInterval(() => { void access(join(runDir, 'stop-request')).then(interrupted, () => {}) }, 250)
  let debugPort
  async function launch() {
    assert.equal(stopping, false, 'Acceptance was stopped')
    await access(join(runDir, 'stop-request')).then(() => { throw new Error('Acceptance was stopped') }, () => {})
    debugPort = await port(); const mainPort = await port(); launchNumber++
    child = spawn(electron, [...target.appArguments, `--inspect=127.0.0.1:${mainPort}`, `--remote-debugging-port=${debugPort}`, '--use-mock-keychain', '--experimental-isolated-app-tabs'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    event('launch', { pid: child.pid, runDir, launchNumber })
    const log = createWriteStream(join(runDir, `electron-${launchNumber}.log`))
    child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false }); child.once('exit', () => log.end())
    const inspectorTarget = async p => { assert.equal(child.exitCode, null, 'Radius exited during startup'); return (await (await globalThis.fetch(`http://127.0.0.1:${p}/json/list`)).json())[0] }
    const mainTarget = await wait(() => inspectorTarget(mainPort), 'main inspector')
    main = await cdp(mainTarget.webSocketDebuggerUrl); sockets.push(main)
    await wait(() => main.evaluate('process.mainModule.require("electron").app.isReady()'), 'Electron ready')
    const geometry = await main.evaluate(`(() => { const e = process.mainModule.require('electron'); return { displays: e.screen.getAllDisplays(), primary: e.screen.getPrimaryDisplay(), versions: process.versions, packaged: e.app.isPackaged, userData: e.app.getPath('userData'), appPath:e.app.getAppPath(), executable:process.execPath, earlySchemeEnvironment:process.env.ELECTRON_EARLY_REGISTER_SCHEMES ?? null } })()`)
    assertAcceptanceLaunch(target, geometry, profile)
    const display = geometry.displays.find(d => d.id === lease.displayID)
    assert.ok(display, 'Electron must see the exact leased ID')
    assert.deepEqual(display.bounds, { x: lease.pointBounds.x, y: geometry.primary.bounds.height - lease.pointBounds.y - lease.pointBounds.height, width: lease.pointBounds.width, height: lease.pointBounds.height })
    assert.equal(geometry.userData, profile)
    const bounds = acceptanceWindowBounds(display.bounds)
    assert.deepEqual(bounds, initialBounds, 'Initial native bounds must match the live leased display')
    await wait(async () => {
      const targets = await (await globalThis.fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
      const target = targets.find(t => t.type === 'page' && t.url.includes('/out/renderer/index.html'))
      if (!target) return false
      shell = await cdp(target.webSocketDebuggerUrl); sockets.push(shell); return true
    }, 'host renderer')
    await wait(() => shell.evaluate(`(() => {
      if (!window.browserShell || !window.webContents) return false;
      const state = window.webContents.getCurrentWindowSnapshot();
      return state.membershipComplete && state.ids.length > 0;
    })()`), 'initial native profile tab ready')
    const windows = await main.evaluate(`(() => { const e=process.mainModule.require('electron'); return e.BrowserWindow.getAllWindows().map(w => ({ id:w.id, visible:w.isVisible(), url:w.webContents.getURL() })) })()`)
    assert.ok(windows.length); assert.ok(windows.every(w => !w.visible), 'No window may show before display containment verification')
    const window = windows.find(w => w.url.includes('/out/renderer/index.html'))
    assert.ok(window)
    const shown = await main.evaluate(`(${showAcceptanceWindow.toString()})(process.mainModule.require('electron').BrowserWindow, ${window.id}, ${JSON.stringify(bounds)}, ${JSON.stringify(display.bounds)})`)
    assert.equal(shown.visible, true); assert.equal(shown.focused, false)
    await record(`launch-${launchNumber}.json`, { electron, pid: child.pid, ...geometry, ...shown })
    await record('native-api-source.json', await shell.evaluate(`({ create: window.webContents.create.toString(), createTab: window.webContents.createTab.toString() })`))
    await main.evaluate(`(() => {
      globalThis.__radiusAppsNativeEvidence = [];
      process.mainModule.require('electron').app.prependListener('web-contents-created', (_event,wc) => {
        try { globalThis.__radiusAppsNativeEvidence.push({id:wc.id,preferences:wc.getLastWebPreferences(),storagePath:wc.session.storagePath, appView:wc.getAppViewInfo?.() ?? null}); }
        catch(error) { globalThis.__radiusAppsNativeEvidence.push({error:String(error)}); }
      });
    })()`)
    await wait(async () => { const result = await cli('list'); return Array.isArray(result) }, 'public apps CLI')
    pass('native launch isolated before first show', { launchNumber, version: geometry.versions.electron })
  }
  async function cliOutput(args, format) {
    const executable = target.packaged ? join(target.appPath, 'Contents/Resources/cli/radius') : process.execPath
    const prefix = target.packaged ? [] : [join(root, '../packages/radius-cli/dist/radius')]
    const { stdout } = await promisify(execFile)(executable, [...prefix, 'apps', ...args, format, '--timeout-ms', '15000'], { env, encoding: 'utf8', timeout: 20_000 })
    return stdout
  }
  const cli = async (...args) => JSON.parse(await cliOutput(args, '--json'))
  const dev = async (...args) => {
    // Read only the disposable profile inventory created by this owned process.
    // Never infer the user's current/everyday profile from an ambient registry.
    const { profiles } = JSON.parse(await readFile(join(profile, 'browser-shell-profiles.json'), 'utf8'))
    assert.equal(profiles.length, 1, 'Developer acceptance requires exactly one disposable profile')
    return (await cliOutput(['dev', ...args, '--once', '--profile', profiles[0].id], '--jsonl'))
      .trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  }
  const call = (operation, input = {}) => cli('call', operation, '--input', JSON.stringify(input))
  const receipt = admission => wait(async () => { const r = await cli('run', admission.id); return !['queued', 'running', 'cancelling'].includes(r.status) && r }, 'run receipt')
  const invoke = async (installation, action, input = {}, extra = {}) => receipt(await call('apps.invoke', { installationId: installation.id, action, input, idempotencyKey: randomUUID(), ...extra }))
  const snap = () => shell.evaluate('window.webContents.getCurrentWindowSnapshot()')
  const activate = id => shell.evaluate(`window.webContents.activateTab(${Number(id)})`)
  async function viewTarget(url) {
    const target = await wait(async () => (await (await globalThis.fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find(t => t.url === url), 'installed document')
    const client = await cdp(target.webSocketDebuggerUrl); sockets.push(client); return client
  }
  async function screenshot(client, name) { const shot = await client.call('Page.captureScreenshot', { format: 'png' }); await writeFile(join(runDir, name), Buffer.from(shot.data, 'base64')) }
  try {
    await launch()
    await runScenarios({ cli, dev, call, invoke, receipt, snap, activate, viewTarget, screenshot, launch, cleanup, pass, snapshots, envelope, releases, saveEvidence: record,
      morningBriefDirectory: join(repository, 'apps/morning-brief'),
      revoke: value => { revocations = [value] }, signRevocation: payload => ({ schemaVersion: 1, keyId, payload, signature: sign(null, appRevocationSigningMessage(payload), privateKey).toString('base64') }),
      publisherId, origin, escapeCount: () => escapeRequests, getShell: () => shell, getMain: () => main })
    await record('scenario-result.json', { passed: true, stages, runDir, packaged: target.packaged, authentication: target.packaged ? 'disposable-offline-fixture' : 'development-bypass', productionLoginValidated: false, digests: Object.fromEntries(Object.entries(snapshots).map(([slug, s]) => [slug, s.digest])), privateKeyPersisted: false, modelCalls: 0, globalInput: false })
  } catch (error) {
    if (main) await record('native-creation-evidence.json', await main.evaluate('globalThis.__radiusAppsNativeEvidence').catch(() => null))
    await record('scenario-result.json', { passed: false, stages, error: error.stack, runDir })
    throw error
  } finally {
    await cleanup(); await new Promise(r => server.close(r))
    clearInterval(stopWatcher)
    process.removeListener('SIGINT', interrupted); process.removeListener('SIGTERM', interrupted)
  }
}

async function runScenarios(context) {
  if (process.env.RADIUS_APPS_BOUNDARY_DIAGNOSTIC === '1') {
    const { runNativeBoundaryDiagnostic } = await import('./apps-native-boundary-diagnostic.mjs')
    await runNativeBoundaryDiagnostic(context)
    throw new Error('Diagnostic completed; installed-app tabs remain blocked by the native single-profile TabStripModel boundary. This is not a full acceptance pass.')
  }
  const { runAppsNativeScenarios } = await import('./apps-native-scenarios.mjs')
  await runAppsNativeScenarios(context)
  const { runAppsDeveloperPreviewScenario } = await import('./apps-developer-preview-scenario.mjs')
  await runAppsDeveloperPreviewScenario(context)
}
