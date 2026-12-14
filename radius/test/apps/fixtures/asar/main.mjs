import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { URL } from 'node:url'
import process from 'node:process'
import console from 'node:console'
import { Buffer } from 'node:buffer'
import { setTimeout, clearTimeout } from 'node:timers'
import electron from 'electron'
import { RadiusAppRuntime, QuickJsAppWorkerExecutor, RadiusAppViewHost } from './services.mjs'

const { app, BrowserWindow, session, webContents } = electron
const dir = process.env.RADIUS_APPS_ASAR_DIR
assert.ok(dir)
app.setPath('userData', join(dir, 'user-data'))
app.setActivationPolicy?.('prohibited')
app.dock?.hide()
app.commandLine.appendSwitch('experimental-isolated-app-tabs')
// The native app-tab primitive registers its fixed scheme in every process.
// Re-registering it here trips Chromium's duplicate-scheme DCHECK.
const user = { kind: 'user', id: 'asar-fixture' }
let runtime, views, worker, server
const windows = [], cases = []
const observedContents = new Map()
const startedAt = Date.now()
let phaseSequence = 0
let requests = 0
// Main-process getters only: diagnostics must not depend on the renderer IPC
// being diagnosed. Never log environment, invocation inputs, or page content.
function inspect(getter) {
  try { return getter() } catch { return 'unavailable' }
}
function localURL(value) {
  if (value === '' || value === 'about:blank') return value
  try {
    const url = new URL(value)
    return url.protocol === 'radius-app-view:' ? `${url.protocol}//${url.host}${url.pathname}` : `${url.protocol}[redacted]`
  } catch { return '[invalid URL]' }
}
function contentsState(wc) {
  const state = { id: wc.id, destroyed: wc.isDestroyed() }
  if (state.destroyed) return state
  return { ...state, osProcessId: inspect(() => wc.getOSProcessId()),
    loading: inspect(() => wc.isLoading()), url: inspect(() => localURL(wc.getURL())),
    appView: inspect(() => {
      const info = wc.getAppViewInfo?.()
      if (!info) return null
      const { mode, ownerWebContentsId, fixedPartition, inMemory, revoked, preload, preloadSha256, storageId } = info
      return { mode, ownerWebContentsId, fixedPartition, inMemory, revoked, preload, preloadSha256, storageId }
    }) }
}
function snapshot() {
  return { activeWorkers: inspect(() => worker?.activeWorkerCount ?? 0),
    contents: [...observedContents.values()].map(wc => inspect(() => contentsState(wc))) }
}
function evidence(event, details = {}) {
  const line = JSON.stringify({ event, elapsedMs: Date.now() - startedAt, pid: process.pid, ...details })
  appendFileSync(join(dir, 'phases.jsonl'), `${line}\n`)
  console.log(`[apps-asar] ${line}`)
}
async function phase(name, action, timeoutMs = 8_000) {
  const id = ++phaseSequence, start = Date.now()
  evidence('phase-start', { id, phase: name, timeoutMs })
  let pending, deadline
  try {
    pending = setTimeout(() => evidence('phase-pending', { id, phase: name, ...snapshot() }), 2_000)
    const result = await Promise.race([
      Promise.resolve().then(action),
      new Promise((_resolve, reject) => {
        deadline = setTimeout(() => {
          const error = new Error(`ASAR phase ${name} timed out after ${timeoutMs}ms`)
          error.code = 'ERR_ASAR_PHASE_TIMEOUT'; error.phase = name
          reject(error)
        }, timeoutMs)
      }),
    ])
    evidence('phase-done', { id, phase: name, durationMs: Date.now() - start })
    return result
  } catch (error) {
    evidence('phase-failed', { id, phase: name, durationMs: Date.now() - start,
      timedOut: error.code === 'ERR_ASAR_PHASE_TIMEOUT', errorName: error.name, ...snapshot() })
    throw error
  } finally {
    clearTimeout(pending); clearTimeout(deadline)
  }
}
function observeContents(wc) {
  observedContents.set(wc.id, wc)
  const record = (event, details = {}) => evidence(event, { contents: inspect(() => contentsState(wc)), ...details })
  record('contents-created')
  for (const event of ['did-start-loading', 'dom-ready', 'did-finish-load', 'did-stop-loading', 'destroyed']) {
    wc.on(event, () => record(event))
  }
  wc.on('did-start-navigation', (_event, url, isSameDocument, isMainFrame) =>
    record('did-start-navigation', { url: localURL(url), isSameDocument, isMainFrame }))
  wc.on('did-navigate', (_event, url) => record('did-navigate', { url: localURL(url) }))
  wc.on('did-fail-load', (_event, errorCode, _description, url, isMainFrame) =>
    record('did-fail-load', { errorCode, url: localURL(url), isMainFrame }))
  wc.on('render-process-gone', (_event, details) =>
    record('render-process-gone', { reason: details.reason, exitCode: details.exitCode }))
  wc.on('preload-error', (_event, _path, error) => record('preload-error', { errorName: error.name }))
}
function hidden(options) {
  const window = new BrowserWindow({ width: 800, height: 600, ...options, show: false })
  windows.push(window)
  window.on('show', () => { console.error('Fixture window was shown'); app.exit(2) })
  return window
}
async function loaded(wc, name) {
  await phase(`load.${name}`, async () => {
    assert.ok(wc, 'Expected native app WebContents')
    const end = Date.now() + 10_000
    while (Date.now() < end) {
      if (wc.isDestroyed()) throw new Error('App contents was rejected')
      if (!wc.isLoading() && wc.getURL().startsWith('radius-app-view://')) {
        evidence('document-loaded', { phase: `load.${name}`, contents: contentsState(wc) })
        return
      }
      await new Promise(r => setTimeout(r, 30))
    }
    throw new Error('ASAR document did not load')
  }, 10_000)
}
// Main-only test instrumentation, not an app capability or a replacement for
// the preload bridge. Keep native IPC, CSP, and artifact script policy intact.
async function execute(wc, name, expression) {
  const debuggerSession = wc.debugger
  const phaseName = `cdp.Runtime.evaluate.${name}`
  let attachedByHelper = false
  const detached = () => { attachedByHelper = false }
  try {
    return await phase(phaseName, async () => {
      assert.equal(wc.isDestroyed(), false, 'Cannot evaluate destroyed app contents')
      if (!debuggerSession.isAttached()) {
        debuggerSession.on('detach', detached)
        debuggerSession.attach('1.3')
        attachedByHelper = true
      }
      const { result, exceptionDetails } = await debuggerSession.sendCommand('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true, timeout: 7_000,
        allowUnsafeEvalBlockedByCSP: false,
      })
      if (exceptionDetails) {
        // Do not log arbitrary renderer exception text or evaluated content.
        const error = new Error(`CDP evaluation ${name} raised a renderer exception`)
        error.code = 'ERR_ASAR_CDP_EXCEPTION'; error.phase = phaseName
        throw error
      }
      return result.value
    }, 8_000)
  } finally {
    // Outside the phase callback so timeout also detaches. A detach event
    // relinquishes ownership: never detach a later or pre-existing session.
    try {
      if (attachedByHelper && !wc.isDestroyed() && debuggerSession.isAttached()) debuggerSession.detach()
    } finally {
      debuggerSession.removeListener('detach', detached)
    }
  }
}
// Do not top-level-await readiness in Electron's ESM entry: application
// readiness waits for module initialization to finish.
void app.whenReady().then(async () => {
evidence('ready', { appPath: app.getAppPath(), electronVersion: process.versions.electron,
  workerOnly: process.env.RADIUS_APPS_ASAR_WORKER_ONLY === '1' })
let fixtureReport
try {
  assert.ok(app.getAppPath().endsWith('/app.asar'))
  app.prependListener('web-contents-created', (_event, wc) => observeContents(wc))
  const ownerSession = session.fromPartition('persist:asar-native-owner')
  const owner = hidden({ webPreferences: { session: ownerSession, contentviewTag: true,
    contextIsolation: false, nodeIntegration: true } })
  await phase('load.owner', () => owner.loadURL('about:blank'), 10_000)
  const ordinary = owner.createBrowserTab({ url: 'about:blank', active: true })
  assert.ok(ordinary?.webContents)
  worker = new QuickJsAppWorkerExecutor()
  views = new RadiusAppViewHost({ electron, preloadPath: join(app.getAppPath(), 'apps.js'),
    adminPreloadPath: join(app.getAppPath(), 'apps-admin.js'),
    dispatch: (p, operation, input) => phase(`invoke.preload.${operation}`, () => runtime.dispatch(p, operation, input)),
    selectOwner: async () => ({ session: ownerSession, webContents: owner.webContents,
      isCurrent: () => !owner.isDestroyed(),
      createAppTab: descriptor => owner.createAppTab(descriptor),
      adoptTab: async ({ tabId }) => {
        assert.ok(owner.getBrowserTabs().some(tab => `tab_${tab.webContentsHandleId}` === tabId))
        return { id: tabId }
      },
    }),
  })
  runtime = await phase('runtime.create', () => RadiusAppRuntime.create({ root: join(dir, 'ledger'), worker, host: {
    openView: ({ bundle, installation, instance, view }) => views.open({ kind: 'app', installationId: installation.id,
      instanceId: instance?.id, epoch: installation.epoch, releaseDigest: bundle.digest,
      title: bundle.manifest.provides.views[view].title, entry: bundle.manifest.provides.views[view].entry,
      files: new Map(Object.entries(bundle.files).map(([path, value]) => [path, Buffer.from(value, 'base64')])),
    }),
    openArtifact: artifact => views.open({ kind: 'artifact', installationId: artifact.installationId,
      instanceId: artifact.instanceId, releaseDigest: artifact.releaseDigest, title: artifact.title,
      entry: 'index.html', files: new Map([['index.html', Buffer.from(artifact.html)]]),
    }),
    revokeViews: (installationId, instanceId) => views.revoke(installationId, instanceId),
  } }))
  const call = (op, input = {}) => phase(`invoke.user.${op}`, () => runtime.dispatch(user, op, input))
  const queue = await call('apps.install', { path: join(dir, 'reading-queue'), grants: ['queueState'] })
  const instance = await call('instances.create', { installationId: queue.id, configuration: { title: 'ASAR queue' } })
  const archiveRun = await call('apps.invoke', { installationId: queue.id, instanceId: instance.id, action: 'add', input: { title: 'Archive worker state', url: 'https://example.test/worker' }, idempotencyKey: 'archive-worker' })
  await phase('idle.archive-worker', () => runtime.idle())
  const archiveReceipt = await call('runs.get', { runId: archiveRun.id })
  assert.equal(archiveReceipt.status, 'succeeded', JSON.stringify(archiveReceipt))
  assert.deepEqual(archiveReceipt.result, { revision: 1 })
  cases.push('real production runtime invokes sibling QuickJS worker inside app.asar and persists state')
  if (process.env.RADIUS_APPS_ASAR_WORKER_ONLY === '1') {
    fixtureReport = { passed: true, cases, hiddenOnly: true, archiveWorker: true,
      archivePreload: false, isPackaged: app.isPackaged, appPath: app.getAppPath(), versions: process.versions,
      scope: 'ASAR QuickJS worker and durable runtime only; no preload or native app-tab proof' }
    return
  }
  const view = await call('views.open', { installationId: queue.id, instanceId: instance.id, view: 'main' })
  const wc = webContents.fromId(Number(view.tabId.slice(4))); await loaded(wc, 'queue')
  assert.ok(wc.getAppViewInfo().preload.includes('/app.asar/'))
  assert.equal(wc.getAppViewInfo().inMemory, true)
  assert.equal(wc.getAppViewInfo().fixedPartition, true)
  assert.equal(wc.session, ownerSession)
  evidence('native-admission-attested', { contents: contentsState(wc) })
  const exposed = await execute(wc, 'exposure', `({app:typeof radiusApp,require:typeof require,node:typeof process,admin:typeof radiusAppsAdmin,shell:typeof browserShell})`)
  assert.deepEqual(exposed, { app: 'object', require: 'undefined', node: 'undefined', admin: 'undefined', shell: 'undefined' })
  assert.equal(await execute(wc, 'local-form-event', `(() => {
    const form = document.createElement('form'); let handled = false;
    form.addEventListener('submit', event => { event.preventDefault(); handled = true });
    document.body.append(form); form.requestSubmit(); form.remove(); return handled;
  })()`), true, 'Local JavaScript form handlers must run without allowing form navigation')
  const rejected = await execute(wc, 'typed-admission-error', `radiusApp.invoke('undeclaredAction', {}).then(
    () => ({ allowed: true }), error => ({ code: error.code, message: error.message })
  )`)
  assert.equal(rejected.code, 'NOT_FOUND', 'Admission error codes must survive the real context bridge')
  assert.equal(typeof rejected.message, 'string')
  const admitted = await execute(wc, 'invoke-add', `radiusApp.invoke('add',{title:'Saved through ASAR preload',url:'https://example.test/asar'})`)
  await phase('idle.preload-invoke', () => runtime.idle())
  const receipt = await execute(wc, 'get-run', `radiusApp.getRun(${JSON.stringify(admitted.id)})`)
  assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt))
  cases.push('actual archive preload → IPC admission → archive QuickJS worker → durable state')
  server = createServer((_req, res) => { requests++; res.end('must not reach') })
  await phase('network-canary.listen', () => new Promise((resolve, reject) => {
    server.once('error', reject); server.listen(0, '127.0.0.1', resolve)
  }))
  assert.equal(await execute(wc, 'network-denial', `fetch('http://127.0.0.1:${server.address().port}/escape').then(()=>false,()=>true)`), true)
  assert.equal(requests, 0)
  cases.push('no renderer Node/admin/shell access; network request blocked before loopback server')
  const report = await call('apps.install', { path: join(dir, 'scheduled-report-lab'), grants: ['reports'] })
  const reportInstance = await call('instances.create', { installationId: report.id, configuration: { title: 'ASAR synthetic report', timeZone: 'UTC' } })
  const generated = await call('apps.invoke', { installationId: report.id, instanceId: reportInstance.id, action: 'generate', input: {}, idempotencyKey: 'asar-report' })
  await phase('idle.report-worker', () => runtime.idle())
  const published = await call('runs.get', { runId: generated.id })
  assert.equal(published.status, 'succeeded', JSON.stringify(published))
  const artifact = await call('artifacts.open', { artifactId: published.result.artifactId })
  const artifactWc = webContents.fromId(Number(artifact.tabId.slice(4))); await loaded(artifactWc, 'report')
  const prefs = artifactWc.getLastWebPreferences()
  assert.equal(prefs.javascript, false); assert.equal(prefs.nodeIntegration, false)
  assert.equal(artifactWc.getAppViewInfo().preload, null)
  assert.equal(artifactWc.getAppViewInfo().preloadSha256, null)
  assert.notEqual(artifactWc.getAppViewInfo().storageId, wc.getAppViewInfo().storageId)
  assert.equal(artifactWc.session, ownerSession)
  const hostile = await phase('invoke.hostile-artifact.open', () => views.open({ kind: 'artifact', installationId: report.id,
    releaseDigest: report.releaseDigest, title: 'Hostile artifact fixture', entry: 'index.html',
    files: new Map([['index.html', Buffer.from(`<title>Inert artifact</title><body>
      <script>document.title='executed';fetch('http://127.0.0.1:${server.address().port}/script')</script>
      <img src="http://127.0.0.1:${server.address().port}/image" onerror="document.title='executed'">
      <svg onload="document.title='executed'"></svg>Inert report</body>`)]]) }))
  const hostileWc = webContents.fromId(Number(hostile.tabId.slice(4))); await loaded(hostileWc, 'hostile-artifact')
  assert.equal(hostileWc.getTitle(), 'Inert artifact')
  assert.equal(requests, 0)
  cases.push('native artifact tabs attest no preload, disable hostile document scripts and deny remote resources')
  await call('apps.grants', { installationId: queue.id, grants: [] })
  if (!wc.isDestroyed()) {
    assert.equal(wc.getAppViewInfo()?.revoked, true, 'Live view must attest native revocation')
    // Only an actual page-side rejection counts; CDP transport errors,
    // exceptionDetails, and timeouts propagate and fail the fixture.
    assert.equal(await execute(wc, 'revocation', 'radiusApp.describe().then(()=>false,()=>true)'), true)
  }
  evidence('native-revocation-attested', { destroyed: wc.isDestroyed(), contents: inspect(() => contentsState(wc)) })
  cases.push('grant revocation retires the admitted view')
  assert.ok(windows.every(w => w.isDestroyed() || !w.isVisible()))
  fixtureReport = { passed: true, cases, hiddenOnly: true, archiveWorker: true,
    archivePreload: true, nativeTabs: true, isPackaged: app.isPackaged, appPath: app.getAppPath(), versions: process.versions,
    scope: 'Actual holder-backed native app tabs and ASAR worker/preload; no Radius auth, visible delivery, or signing proof' }
} catch (error) {
  console.error(error)
  fixtureReport = { passed: false, cases, error: error.stack, failedPhase: error.phase, diagnostics: snapshot() }
  process.exitCode = 1
} finally {
  // A timeout does not cancel the underlying operation. Continue all independent
  // teardown steps, mark any failure, then app.exit; the parent's 40s cap remains.
  const cleanupErrors = []
  const cleanup = async (name, action) => {
    try { await phase(`cleanup.${name}`, action, 2_000) }
    catch (error) { cleanupErrors.push({ phase: `cleanup.${name}`, error: error.stack }); process.exitCode = 1 }
  }
  await cleanup('runtime', () => runtime?.close())
  await cleanup('views', () => views?.dispose())
  await cleanup('windows', () => {
    for (const window of windows) if (!window.isDestroyed()) window.destroy()
  })
  await cleanup('server', () => server && new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  await cleanup('worker-count', () => assert.equal(worker?.activeWorkerCount ?? 0, 0))
  if (cleanupErrors.length) fixtureReport = { ...fixtureReport, passed: false, cleanupErrors }
  try {
    await phase('result.write', () => writeFile(join(dir, 'result.json'), JSON.stringify(fixtureReport, null, 2)), 2_000)
  } catch (error) {
    console.error(error); process.exitCode = 1
  } finally {
    evidence('exit', { code: process.exitCode || 0, ...snapshot() })
    app.exit(process.exitCode || 0)
  }
}
}).catch(error => { console.error(error); app.exit(1) })
