import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { IpcMainInvokeEvent } from 'electron'
import { RadiusAppViewHost, RADIUS_APP_VIEW_IPC, type AppViewElectronPorts, type AppViewOwner, type NativeAppViewInfo } from '../../src/main/features/apps/app-view-host'
import { RadiusAppRuntime } from '../../src/main/features/apps/runtime'
import { type AppArtifact, type AppInstallation, type AppInstance, type AppManifest, type AppPrincipal, type AppRun, type AppWorkerExecutor, type JsonObject, type JsonValue } from '../../src/shared/apps/contract'

const user: AppPrincipal = { kind: 'user', id: 'lifecycle-test-user' }
const empty = { type: 'object', properties: {}, additionalProperties: false }
const preloadPath = fileURLToPath(new URL('../../src/preload/apps.ts', import.meta.url))
const adminPreloadPath = fileURLToPath(new URL('../../src/preload/apps-admin.ts', import.meta.url))
const profile = { storagePath: '/test-profile' }
type Reply = { ok: true; value: JsonValue } | { ok: false; error: { code: string; message: string } }
type Handler = (event: IpcMainInvokeEvent, request: unknown) => Promise<Reply>

// Only Electron's native boundary is mocked. Every page request goes through
// real document admission, request parsing, principal mapping and runtime state.
class Contents extends EventEmitter {
  destroyed = false
  readonly session = profile
  readonly mainFrame: { url: string; detached: boolean }
  constructor(readonly id: number, public info: NativeAppViewInfo) {
    super(); this.mainFrame = { url: info.url, detached: false }
  }
  isDestroyed() { return this.destroyed }
  getURL() { return this.info.url }
  getTitle() { return 'Lifecycle fixture' }
  getAppViewInfo() { return this.info }
  getLastWebPreferences() {
    return { sandbox: true, nodeIntegration: false, contextIsolation: true, nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false, webviewTag: false, webSecurity: true, allowRunningInsecureContent: false, javascript: true }
  }
  setWindowOpenHandler() {}
  stop() {}
  close() { this.info = { ...this.info, revoked: true }; this.destroyed = true; this.emit('destroyed') }
}

async function fixture(t: TestContext, options: { mode?: 'none' | 'multiple'; grants?: string[]; worker?: AppWorkerExecutor; isAvailable?: () => boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'radius-view-lifecycle-'))
  const opened: AppArtifact[] = []
  const worker: AppWorkerExecutor = options.worker ?? { async execute(input, call) {
    if (input.metadata.instanceId) {
      await call('storage.compareAndSet', { expectedRevision: 0, value: { privateState: true } })
    }
    return call('artifacts.publish', { title: input.metadata.configuration.title ?? 'Stateless report', html: '<h1>Private report body</h1>' })
  } }
  const runtime = await RadiusAppRuntime.create({ root: join(root, 'runtime'), worker,
    isAvailable: options.isAvailable, host: { openArtifact: async artifact => {
      opened.push(artifact); return { tabId: `tab_${opened.length}` }
    } } })
  const app = new EventEmitter()
  const contents = new Map<number, Contents>()
  const handlers = new Map<string, Handler>()
  const calls: { principal: AppPrincipal; operation: string; input: unknown }[] = []
  const owner: AppViewOwner = {
    session: profile, webContents: { id: 1, isDestroyed: () => false }, isCurrent: () => true,
    adoptTab: async input => ({ id: input.tabId }),
    createAppTab(input) {
      const wc = new Contents(contents.size + 2, {
        version: 1, viewId: input.id, mode: input.mode, url: input.url, ownerWebContentsId: 1,
        storageId: randomUUID(), storageDomain: 'radiusapps', inMemory: true, fixedPartition: true,
        preload: input.preload ?? null,
        preloadSha256: input.preload ? createHash('sha256').update(readFileSync(input.preload)).digest('hex') : null,
        sessionPreloads: false, contentViewPreloads: false, revoked: false,
      })
      contents.set(wc.id, wc)
      app.emit('web-contents-created', {}, wc)
      return { webContents: wc, webContentsHandleId: wc.id + 100 }
    },
  }
  const viewHost = new RadiusAppViewHost({ preloadPath, adminPreloadPath, selectOwner: async () => owner,
    electron: { app, ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
      removeHandler: (channel: string) => handlers.delete(channel) },
    session: { fromPartition: () => assert.fail('views cannot create or switch profile sessions') },
    webContents: { fromId: (id: number) => contents.get(id) } } as unknown as AppViewElectronPorts,
    dispatch: async (principal, operation, input) => {
      calls.push({ principal, operation, input }); return runtime.dispatch(principal, operation, input)
    },
  })
  t.after(async () => { await viewHost.dispose(); await runtime.close(); await rm(root, { recursive: true, force: true }) })
  let installations = 0
  async function install() {
    const mode = options.mode ?? 'multiple'
    const manifest: AppManifest = {
      schemaVersion: 2, apiVersion: 'radius.apps/1', id: `dev.test.lifecycle${++installations}`, name: 'Lifecycle fixture', version: '1.0.0',
      worker: { entry: 'worker.js' }, instances: { mode, stateSchemaVersion: 1 },
      configurationSchema: { type: 'object', properties: { title: { type: 'string' } }, additionalProperties: false },
      requires: { ...(mode === 'none' ? {} : { state: { capability: 'storage.instance' as const, scope: { instance: 'self' } } }),
        publish: { capability: 'artifacts.write', scope: { owner: 'self' } },
        read: { capability: 'artifacts.read', scope: { owner: 'self' } }, open: { capability: 'artifacts.open', scope: { owner: 'self' } } },
      provides: { actions: { generate: { title: 'Generate', contexts: ['app'], inputSchema: empty,
        outputSchema: { type: 'object', properties: { artifactId: { type: 'string' } }, required: ['artifactId'], additionalProperties: false },
        requires: [...(mode === 'none' ? [] : ['state']), 'publish'], implementation: { kind: 'handler', export: 'generate' } } },
      views: { main: { title: 'Lifecycle fixture', entry: 'index.html', placement: 'tab' } }, events: {},
      triggers: { morning: { kind: 'schedule', action: 'generate', input: {}, suggested: { localTime: '08:30' } } } },
    }
    const source = join(root, `source-${installations}`)
    await mkdir(source)
    await writeFile(join(source, 'radius-app.json'), JSON.stringify(manifest))
    await writeFile(join(source, 'worker.js'), 'export async function generate() {}')
    await writeFile(join(source, 'index.html'), '<!doctype html><title>Lifecycle fixture</title>')
    return await runtime.dispatch(user, 'apps.install', { path: source, grants: options.grants ?? Object.keys(manifest.requires) }) as unknown as AppInstallation
  }
  const installation = await install()
  const createInstance = async (title: string, target = installation) => await runtime.dispatch(user, 'instances.create', {
    installationId: target.id, configuration: { title },
  }) as unknown as AppInstance
  const open = async (target = installation, instanceId?: string) => {
    const opened = await viewHost.open({ kind: 'app', installationId: target.id, ...(instanceId ? { instanceId } : {}),
      epoch: target.epoch, releaseDigest: target.releaseDigest, title: 'Lifecycle fixture', entry: 'index.html',
      files: new Map([['index.html', Buffer.from('<title>Lifecycle fixture</title>')]]) }) as JsonObject
    const wc = [...contents.values()].find(candidate => candidate.getURL() === opened.url)!
    const event = { sender: wc, senderFrame: wc.mainFrame } as unknown as IpcMainInvokeEvent
    const send = (request: unknown) => handlers.get(RADIUS_APP_VIEW_IPC)!(event, request)
    const hello = await send({ method: 'hello' })
    assert.equal(hello.ok, true)
    const nonce = (value(hello) as JsonObject).nonce
    return { call: (method: string, input: JsonObject = {}) => send({ ...input, method, nonce }) }
  }
  return { runtime, installation, install, createInstance, open, opened, calls }
}
function value(reply: Reply): JsonValue {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.value
}
function denied(reply: Reply, code = 'PERMISSION_DENIED'): void {
  assert.equal(reply.ok, false)
  assert.equal(reply.error.code, code)
}

test('real runtime returns only bound metadata, preserves legacy methods, and rejects cross-owner IDs', async t => {
  const f = await fixture(t)
  const first = await f.createInstance('First'), second = await f.createInstance('Second')
  const foreignInstallation = await f.install(), foreign = await f.createInstance('Foreign', foreignInstallation)
  const pages = await Promise.all([
    f.open(f.installation, first.id), f.open(f.installation, second.id), f.open(foreignInstallation, foreign.id),
  ])
  const runIds: string[] = [], artifactIds: string[] = []
  for (const page of pages) {
    const run = value(await page.call('invoke', { action: 'generate', input: {} })) as JsonObject
    runIds.push(run.id as string)
    await f.runtime.idle()
    const receipt = value(await page.call('getRun', { runId: run.id })) as JsonObject
    assert.equal(receipt.status, 'succeeded')
    artifactIds.push((receipt.result as JsonObject).artifactId as string)
    assert.equal(Object.hasOwn(receipt, 'configuration'), false)
    assert.equal(Object.hasOwn(receipt, 'usageBudget'), false, 'worker receipts do not advertise an agent budget')
  }
  const [page] = pages
  const description = value(await page.call('describe')) as JsonObject
  assert.equal((description.installation as JsonObject).id, f.installation.id)
  const generation = description.generation as JsonObject
  assert.equal(generation.profile, 'restricted-generation')
  assert.equal(generation.available, false)
  assert.equal(typeof generation.unavailable, 'string')
  assert.equal(generation.usageBudget, undefined)
  assert.equal(generation.authentication, 'subscription')
  assert.deepEqual(description.executionProfiles, ['quickjs-worker'])
  const metadata = value(await page.call('getInstance')) as JsonObject
  assert.deepEqual(metadata, { id: first.id, installationId: first.installationId, configuration: { title: 'First' },
    configurationRevision: 1, stateSchemaVersion: 1, revision: 1, createdAt: first.createdAt })
  const runs = value(await page.call('listRuns')) as JsonObject[]
  assert.deepEqual(runs.map(run => run.id), [runIds[0]])
  for (const key of ['input', 'result', 'configuration', 'context', 'callerId', 'releaseDigest', 'fingerprint', 'idempotencyKey']) {
    assert.equal(Object.hasOwn(runs[0], key), false, key)
  }
  const artifacts = value(await page.call('listArtifacts')) as JsonObject[]
  assert.deepEqual(artifacts.map(artifact => artifact.id), [artifactIds[0]])
  assert.deepEqual(Object.keys(artifacts[0]).sort(), ['id', 'installationId', 'instanceId', 'runId', 'releaseDigest', 'title', 'createdAt'].sort())
  assert.deepEqual(value(await page.call('openArtifact', { artifactId: artifactIds[0] })), { tabId: 'tab_1' })
  assert.equal(f.opened[0].html, '<h1>Private report body</h1>')
  for (const index of [1, 2]) {
    denied(await page.call('getRun', { runId: runIds[index] }))
    denied(await page.call('cancelRun', { runId: runIds[index] }))
    denied(await page.call('openArtifact', { artifactId: artifactIds[index] }))
  }
  assert.equal(f.opened.length, 1)
  for (const [index, instance] of [first, second, foreign].entries()) {
    await f.runtime.dispatch(user, 'triggers.configure', { installationId: instance.installationId, instanceId: instance.id,
      trigger: 'morning', enabled: false, localTime: `0${index + 7}:30`, timeZone: 'UTC' })
  }
  const triggers = value(await page.call('listTriggers')) as JsonObject[]
  assert.equal(triggers.length, 1)
  assert.equal(triggers[0].instanceId, first.id)
  triggers[0].enabled = true
  assert.equal((value(await page.call('listTriggers')) as JsonObject[])[0].enabled, false, 'returned snapshots cannot mutate bindings')
  denied(await page.call('listTriggers', { enabled: true }))
  denied(await page.call('call', { operation: 'triggers.configure', input: {} }))
  const events = value(await page.call('events')) as JsonObject
  assert.ok((events.events as JsonObject[]).length > 0)
  assert.ok((events.events as JsonObject[]).every(event => event.instanceId === first.id))
  const cancelled = value(await page.call('cancelRun', { runId: runIds[0] })) as JsonObject
  assert.deepEqual(cancelled, runs[0], 'terminal cancellation returns metadata without replay or payload')

  // Deliberately exercise an unbound root without selecting either sibling.
  const root = await f.open()
  f.calls.length = 0
  assert.equal(value(await root.call('getInstance')), null)
  assert.deepEqual(f.calls.map(call => call.operation), ['apps.describe'])
  assert.deepEqual((value(await root.call('listRuns')) as JsonObject[]).map(run => run.id), runIds.slice(0, 2))
  assert.deepEqual((value(await root.call('listArtifacts')) as JsonObject[]).map(artifact => artifact.id), artifactIds.slice(0, 2))
  assert.deepEqual((value(await root.call('listTriggers')) as JsonObject[]).map(binding => binding.instanceId), [first.id, second.id])
  const missing = await f.open(f.installation, 'instance_missing')
  denied(await missing.call('getInstance'), 'NOT_FOUND')
})

test('artifact read and open grants are independent at the real lifecycle bridge', async t => {
  const f = await fixture(t, { grants: ['state', 'publish'] })
  const instance = await f.createInstance('Report'), page = await f.open(f.installation, instance.id)
  const run = value(await page.call('invoke', { action: 'generate', input: {} })) as JsonObject
  await f.runtime.idle()
  const receipt = value(await page.call('getRun', { runId: run.id })) as JsonObject
  const artifactId = (receipt.result as JsonObject).artifactId
  denied(await page.call('listArtifacts'))
  denied(await page.call('openArtifact', { artifactId }))
  for (const grant of ['read', 'open']) {
    const installation = await f.runtime.dispatch(user, 'apps.grants', { installationId: f.installation.id,
      grants: ['state', 'publish', grant] }) as unknown as AppInstallation
    const current = await f.open(installation, instance.id)
    const listed = await current.call('listArtifacts'), opened = await current.call('openArtifact', { artifactId })
    if (grant === 'read') { assert.equal((value(listed) as JsonObject[])[0].id, artifactId); denied(opened) }
    else { denied(listed); assert.deepEqual(value(opened), { tabId: 'tab_1' }) }
  }
  denied(await page.call('getInstance'), 'PERMISSION_DENIED')
  assert.equal(f.opened.length, 1)
})

test('stateless getInstance validates installation/profile authority before returning null', async t => {
  let available = true
  const f = await fixture(t, { mode: 'none', isAvailable: () => available })
  const page = await f.open()
  assert.equal(value(await page.call('getInstance')), null)
  for (const method of ['listRuns', 'listArtifacts', 'listTriggers']) assert.deepEqual(value(await page.call(method)), [])
  const run = value(await page.call('invoke', { action: 'generate', input: {} })) as JsonObject
  await f.runtime.idle()
  assert.equal((value(await page.call('listRuns')) as JsonObject[])[0].id, run.id)
  assert.equal(Object.hasOwn((value(await page.call('listArtifacts')) as JsonObject[])[0], 'instanceId'), false)
  available = false
  denied(await page.call('getInstance'), 'APP_DISABLED')
  available = true
  const disabled = await f.runtime.dispatch(user, 'apps.disable', { installationId: f.installation.id }) as unknown as AppInstallation
  const current = await f.open(disabled)
  denied(await current.call('getInstance'), 'APP_DISABLED')
})

test('cancelRun aborts only an owned active run and invalid IDs cannot dispatch side effects', async t => {
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  const f = await fixture(t, { worker: { async execute(_input, _call, signal) {
    started()
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  } } })
  const first = await f.createInstance('First'), second = await f.createInstance('Second')
  const page = await f.open(f.installation, first.id), other = await f.open(f.installation, second.id)
  const run = value(await page.call('invoke', { action: 'generate', input: {} })) as JsonObject
  await ready
  denied(await other.call('cancelRun', { runId: run.id }))
  assert.equal((await f.runtime.dispatch(user, 'runs.get', { runId: run.id }) as unknown as AppRun).status, 'running')
  for (const [method, key] of [['cancelRun', 'runId'], ['openArtifact', 'artifactId']]) {
    for (const invalid of [undefined, '', 'bad\nID', 'x'.repeat(513)]) {
      denied(await page.call(method, invalid === undefined ? {} : { [key]: invalid }), 'INVALID_ARGUMENT')
    }
    denied(await page.call(method, { [key]: 'missing' }), 'NOT_FOUND')
  }
  const cancelled = value(await page.call('cancelRun', { runId: run.id })) as JsonObject
  assert.equal(cancelled.id, run.id)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(Object.hasOwn(cancelled, 'result'), false)
  assert.equal(Object.hasOwn(cancelled, 'configuration'), false)
  assert.deepEqual(cancelled.error, { code: 'CANCELLED' })
  assert.deepEqual(f.opened, [])
})
