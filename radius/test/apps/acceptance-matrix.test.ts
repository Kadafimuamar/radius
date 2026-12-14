import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test, type TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { RadiusAutomationCommand } from '@sandbox-technologies/radius-cli/protocol'
import { createElectronAppHost } from '../../src/main/features/apps/electron-host'
import type { AppViewElectronPorts, AppViewSession } from '../../src/main/features/apps/app-view-host'
import { validateAppBundleFiles } from '../../src/main/features/apps/release-verification'
import { appRevocationSigningMessage } from '../../src/main/features/apps/revocation'
import { RadiusAppRuntime } from '../../src/main/features/apps/runtime'
import { RadiusAppsService } from '../../src/main/features/apps/service'
import { QuickJsAppWorkerExecutor } from '../../src/main/features/apps/worker-executor'
import { canonicalAppJson } from '../../src/shared/apps/manifest'
import type { AppArtifact, AppInstallation, AppInstance, AppPrincipal, AppRun, AppWorkerExecutor, JsonObject } from '../../src/shared/apps/contract'

// Opt-in, headless cross-repository acceptance. Service, HTTP client, signature
// verification, durable ledger and bundled QuickJS workers are REAL. Electron
// objects, renderer replies and native effects below are explicitly MOCKS. This
// is not evidence of native tab creation, renderer isolation, or actual display.
// No production keys, auth, model calls, GUI launch, or installed trust edits.
const repository = process.env.RADIUS_APPS_REPOSITORY
const acceptance = { skip: !repository }
const user: AppPrincipal = { kind: 'user', id: 'acceptance-user' }
const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject
let workerRoot: string | undefined
let quickjs: QuickJsAppWorkerExecutor
let snapshotBundle: (path: string) => Promise<{ files: Record<string, string>; digest: string }>

before(async () => {
  if (!repository) return
  const publicTooling = await import(pathToFileURL(join(resolve(repository), 'tooling/bundle.mjs')).href)
  snapshotBundle = publicTooling.snapshotBundle
  workerRoot = await mkdtemp(join(tmpdir(), 'radius-acceptance-worker-'))
  const { buildAppWorker } = await import(new URL('../../scripts/build-app-worker.mjs', import.meta.url).href)
  const built = await buildAppWorker({ rootDir: fileURLToPath(new URL('../..', import.meta.url)), outDir: workerRoot })
  quickjs = new QuickJsAppWorkerExecutor({ workerUrl: pathToFileURL(built.outfile) })
})
after(async () => {
  try { if (quickjs) assert.equal(quickjs.activeWorkerCount, 0) }
  finally { if (workerRoot) await rm(workerRoot, { recursive: true, force: true }) }
})

async function publicBundle(slug: string) {
  const snapshot = await snapshotBundle(join(resolve(repository!), 'apps', slug, 'bundle'))
  const bundle = validateAppBundleFiles(snapshot.files)
  assert.equal(bundle.digest, snapshot.digest, 'public packer and real host agree on the source snapshot digest')
  return bundle
}

function signer() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const publisherId = 'acceptance.ephemeral'
  const keyId = 'test-only'
  return {
    trustKeys: { [keyId]: { publisherId, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() } },
    release(files: Record<string, string>) {
      const bundle = validateAppBundleFiles(files)
      const payload = { appId: bundle.manifest.id, version: bundle.manifest.version, apiVersion: bundle.manifest.apiVersion, publisherId, digest: bundle.digest, files }
      return { schemaVersion: 1, keyId, payload, signature: sign(null, Buffer.from(canonicalAppJson(payload)), privateKey).toString('base64') }
    },
    revocation(bundle: Awaited<ReturnType<typeof publicBundle>>) {
      const payload = { publisherId, appId: bundle.manifest.id, digest: bundle.digest, revokedAt: '2026-11-16T00:00:00.000Z', reason: 'Ephemeral acceptance withdrawal' }
      return { schemaVersion: 1, keyId, payload, signature: sign(null, appRevocationSigningMessage(payload), privateKey).toString('base64') }
    },
  }
}

// Minimal ports for the REAL Electron host adapter. Any attempt to open an
// actual view/session is a test failure, not a silently successful mock.
class MockContents extends EventEmitter {
  mainFrame: { url: string; detached: boolean; processId: number; routingId: number }
  constructor(readonly id: number, readonly session: AppViewSession, readonly title: string, public url: string) {
    super()
    this.mainFrame = { url, detached: false, processId: 1, routingId: id }
  }
  isDestroyed() { return false }
  getURL() { return this.url }
  getTitle() { return this.title }
  navigate() { this.emit('did-start-navigation', {}, this.url, false, true) }
}

function mockNativeHost(profileId: string, runtime: () => RadiusAppRuntime | undefined) {
  const session = { storagePath: `mock:${profileId}` } as AppViewSession
  const target = new MockContents(101, session, 'Captured article', 'https://captured.example.test/article')
  const focused = new MockContents(102, session, 'New focus', 'https://focus.example.test/elsewhere')
  const foreign = new MockContents(201, { storagePath: 'mock:foreign' } as AppViewSession, 'Other profile', 'https://foreign.example.test/')
  const contents = new Map([target, focused, foreign].map(wc => [wc.id, wc]))
  const controls = { focusedTabId: 'tab_101', nativeValid: true, validations: 0, onValidate: undefined as (() => void) | undefined }
  const commands: { command: RadiusAutomationCommand; windowId?: string; focusedTabId: string }[] = []
  const native = {
    app: new EventEmitter(),
    ipcMain: { handle() {}, removeHandler() {} },
    session: { fromPartition() { assert.fail('Headless acceptance must not create an Electron session') } },
    webContents: { fromId: (id: number) => contents.get(id), getAllWebContents: () => [...contents.values()] },
  } as unknown as AppViewElectronPorts
  const host = createElectronAppHost({
    profileId, runtime, electron: native,
    preloadPath: '/mock/acceptance/apps-preload.js', adminPreloadPath: '/mock/acceptance/apps-admin-preload.js',
    browserWindows: async () => [{ windowId: 'window_11', session }],
    sendToRenderer: async (command, windowId) => {
      commands.push({ command, windowId, focusedTabId: controls.focusedTabId })
      assert.equal(command.resource, 'apps')
      assert.equal(windowId, 'window_11')
      if (command.verb === 'host.captureTarget') return { documentId: `mock-renderer:${command.options!.tabId}` }
      if (command.verb === 'host.validateTarget') {
        controls.validations++
        controls.onValidate?.()
        return { valid: controls.nativeValid }
      }
      if (command.verb === 'host.split') return { split: true } // MOCK native effect only.
      assert.fail(`Unexpected native operation: ${command.verb}`)
    },
  })
  return { host, target, controls, commands }
}

async function catalogFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'radius-acceptance-catalog-'))
  const keys = signer()
  const replies = new Map<string, unknown>()
  const summaries: JsonObject[] = []
  const revocations: unknown[] = []
  const paths: string[] = []
  const server = createServer((request, response) => {
    const path = request.url!
    paths.push(path)
    response.setHeader('Content-Type', 'application/json')
    const value = path === '/api/radius-apps' ? { schemaVersion: 1, releases: summaries }
      : path === '/api/radius-apps/revocations' ? { schemaVersion: 1, revocations }
        : replies.get(path.slice('/api/radius-apps/releases/'.length))
    if (value === undefined) response.statusCode = 404
    response.end(JSON.stringify(value ?? { error: 'not found' }))
  })
  const runtimes = new Map<string, () => RadiusAppRuntime | undefined>()
  const mocks = new Map<string, ReturnType<typeof mockNativeHost>>()
  const executions: string[] = []
  const worker: AppWorkerExecutor = { execute(input, call, signal) {
    executions.push(input.exportName)
    return quickjs.execute(input, call, signal)
  } }
  let service: RadiusAppsService | undefined
  t.after(async () => {
    try { await service?.close() }
    finally {
      server.closeAllConnections()
      await new Promise<void>(done => server.close(() => done()))
      await rm(root, { recursive: true, force: true })
    }
  })
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/radius-apps`
  async function restart() {
    await service?.close()
    service = new RadiusAppsService({
      root: join(root, 'profiles'), defaultProfileId: 'profile-a', profiles: () => ['profile-a', 'profile-b'],
      worker, trustKeys: keys.trustKeys, catalog: { endpoint, allowLoopbackHttp: true },
      createHost(profileId, runtime) {
        runtimes.set(profileId, runtime)
        const mock = mockNativeHost(profileId, runtime)
        mocks.set(profileId, mock)
        return mock.host
      },
    })
    await service.start() // No scheduler timers or native startup.
  }
  await restart()
  function advertise(bundle: Awaited<ReturnType<typeof publicBundle>>) {
    const release = keys.release(bundle.files)
    replies.set(bundle.digest, release)
    const { appId, version, apiVersion, publisherId, digest } = release.payload
    const identity = { appId, version, apiVersion, publisherId, digest }
    summaries.push(json({ ...identity, manifest: bundle.manifest, releaseUrl: `/api/radius-apps/releases/${bundle.digest}` }))
    return release
  }
  async function call<T = JsonObject>(operation: string, input: JsonObject = {}, profileId = 'profile-a', access: 'user' | 'agent' = 'user'): Promise<T> {
    return await service!.command(access, { resource: 'apps', verb: 'call', options: { operation, input, profileId } }) as unknown as T
  }
  const runtime = (profileId = 'profile-a') => runtimes.get(profileId)!()!
  const mock = (profileId = 'profile-a') => mocks.get(profileId)!
  async function install(slug = 'reading-queue', grants = ['queueState'], profileId = 'profile-a') {
    const bundle = await publicBundle(slug)
    advertise(bundle)
    const installation = await call<AppInstallation>('apps.installFromCatalog', { digest: bundle.digest, grants }, profileId)
    return { bundle, installation }
  }
  async function instance(installation: AppInstallation, profileId = 'profile-a') {
    return call<AppInstance>('instances.create', { installationId: installation.id, configuration: { title: 'Acceptance queue' } }, profileId)
  }
  async function run(input: JsonObject, profileId = 'profile-a') {
    const admitted = await call<AppRun>('apps.invoke', input, profileId)
    await runtime(profileId).idle()
    return call<AppRun>('runs.get', { runId: admitted.id }, profileId)
  }
  return { advertise, call, executions, install, instance, keys, mock, paths, replies, restart, revocations, run, runtime }
}

function view(installation: AppInstallation, instance: AppInstance): AppPrincipal {
  return { kind: 'view', id: `mock-document:${instance.id}`, installationId: installation.id, instanceId: instance.id, epoch: installation.epoch, releaseDigest: installation.releaseDigest }
}
function invocation(installation: AppInstallation, instance: AppInstance | undefined, action: string, key: string, input: JsonObject = {}): JsonObject {
  return { installationId: installation.id, ...(instance ? { instanceId: instance.id } : {}), action, input, idempotencyKey: key }
}

test('acceptance: loopback catalog review/install is inert until explicit real QuickJS invocation', acceptance, async t => {
  const f = await catalogFixture(t)
  const bundle = await publicBundle('reading-queue')
  f.advertise(bundle)
  const catalog = await f.call<{ releases: JsonObject[] }>('apps.catalog')
  assert.equal(catalog.releases[0].digest, bundle.digest)
  const review = await f.call('apps.review', { digest: bundle.digest })
  assert.equal(review.digest, bundle.digest)
  assert.deepEqual(review.manifest, bundle.manifest)
  assert.deepEqual(await f.call('apps.list'), [], 'review does not install')
  const installation = await f.call<AppInstallation>('apps.installFromCatalog', { digest: review.digest, grants: ['queueState'] })
  const instance = await f.instance(installation)
  await f.runtime().tick()
  assert.deepEqual(f.executions, [])
  assert.deepEqual(f.mock().commands, [])
  assert.deepEqual(await f.call('triggers.list', { installationId: installation.id }), [])
  assert.equal(installation.allowAgentInvocation, false)
  const page = { title: 'Explicit page', url: 'https://example.test/reviewed' }
  const receipt = await f.run(invocation(installation, instance, 'add', 'explicit-add', page))
  assert.equal(receipt.status, 'succeeded')
  assert.deepEqual(receipt.result, { revision: 1 })
  assert.deepEqual(f.executions, ['add'])
  assert.ok(receipt.effects.some(effect => effect.method === 'storage.compareAndSet' && effect.status === 'committed'))
  assert.deepEqual(f.paths, ['/api/radius-apps', `/api/radius-apps/releases/${bundle.digest}`, `/api/radius-apps/releases/${bundle.digest}`, '/api/radius-apps/revocations'])
})

test('acceptance: catalog bytes or an untrusted signature substituted after review cannot install', acceptance, async t => {
  const f = await catalogFixture(t)
  const bundle = await publicBundle('reading-queue')
  f.advertise(bundle)
  await f.call('apps.review', { digest: bundle.digest })
  // Even a valid signature by the same ephemeral publisher cannot replace the
  // reviewed digest with different bytes at its immutable download path.
  const changed = { ...bundle.files, 'worker.js': Buffer.from('export function add() { return { revision: 999 } }').toString('base64') }
  f.replies.set(bundle.digest, f.keys.release(changed))
  await assert.rejects(f.call('apps.installFromCatalog', { digest: bundle.digest, grants: ['queueState'] }), { code: 'INVALID_ARGUMENT' })
  f.replies.set(bundle.digest, signer().release(bundle.files))
  await assert.rejects(f.call('apps.installFromCatalog', { digest: bundle.digest, grants: ['queueState'] }), { code: 'PERMISSION_DENIED' })
  assert.deepEqual(await f.call('apps.list'), [])
  assert.deepEqual(f.executions, [])
})

test('acceptance: HTTP update preserves state, requires current review pins and denies stale view epochs', acceptance, async t => {
  const f = await catalogFixture(t)
  const { bundle, installation } = await f.install()
  const instance = await f.instance(installation)
  const oldView = view(installation, instance)
  const page = { title: 'Before update', url: 'https://example.test/persisted' }
  const saved = await f.run(invocation(installation, instance, 'add', 'before-update', page))
  assert.equal(saved.status, 'succeeded')
  const nextManifest = structuredClone(bundle.manifest)
  const [major, minor, patch] = nextManifest.version.split('.').map(Number)
  nextManifest.version = `${major}.${minor}.${patch + 1}`
  const next = validateAppBundleFiles({ ...bundle.files, 'radius-app.json': Buffer.from(JSON.stringify(nextManifest)).toString('base64') })
  f.advertise(next)
  const review = await f.call('apps.review', { digest: next.digest })
  const update = { installationId: installation.id, digest: review.digest, expectedEpoch: installation.epoch, expectedReleaseDigest: installation.releaseDigest, grants: ['queueState'] }
  await assert.rejects(f.call('apps.updateFromCatalog', { ...update, expectedEpoch: installation.epoch + 1 }), { code: 'STALE_RELEASE' })
  const updated = await f.call<AppInstallation>('apps.updateFromCatalog', update)
  assert.equal(updated.releaseDigest, next.digest)
  assert.ok(updated.epoch > installation.epoch)
  await assert.rejects(f.call('apps.updateFromCatalog', update), { code: 'STALE_RELEASE' })
  await assert.rejects(f.runtime().dispatch(oldView, 'runs.get', { runId: saved.id }), { code: 'PERMISSION_DENIED' })
  const wrongDigest = { ...view(updated, instance), releaseDigest: installation.releaseDigest }
  await assert.rejects(f.runtime().dispatch(wrongDigest, 'apps.invoke', invocation(updated, instance, 'list', 'wrong-digest')), { code: 'PERMISSION_DENIED' })
  const admitted = await f.runtime().dispatch(view(updated, instance), 'apps.invoke', invocation(updated, instance, 'list', 'new-view')) as unknown as AppRun
  await f.runtime().idle()
  const receipt = await f.runtime().dispatch(view(updated, instance), 'runs.get', { runId: admitted.id }) as unknown as AppRun
  assert.equal(receipt.status, 'succeeded')
  assert.deepEqual(receipt.result, { revision: 1, items: [page] })
  assert.equal(Object.hasOwn(receipt, 'configuration'), false)
  assert.deepEqual(f.executions, ['add', 'list'])
})

test('acceptance: signed HTTP revocation survives service restart and blocks reenable/reinstall', acceptance, async t => {
  const f = await catalogFixture(t)
  const { bundle, installation } = await f.install()
  const instance = await f.instance(installation)
  f.revocations.push(f.keys.revocation(bundle))
  assert.deepEqual(await f.call('apps.syncRevocations'), { checked: 1 })
  const description = await f.call<{ installation: AppInstallation }>('apps.describe', { installationId: installation.id })
  assert.equal(description.installation.enabled, false)
  await assert.rejects(f.runtime().dispatch(view(installation, instance), 'apps.describe', { installationId: installation.id }), { code: 'PERMISSION_DENIED' })
  await f.restart()
  assert.equal((await f.call<JsonObject[]>('apps.revocations')).length, 1)
  await assert.rejects(f.call('apps.enable', { installationId: installation.id }), { code: 'PERMISSION_DENIED' })
  await assert.rejects(f.call('apps.invoke', invocation(installation, instance, 'list', 'withdrawn')), { code: 'APP_DISABLED' })
  await f.call('apps.remove', { installationId: installation.id })
  // An empty current server response must not erase a durable withdrawal.
  f.revocations.length = 0
  await assert.rejects(f.call('apps.installFromCatalog', { digest: bundle.digest, grants: ['queueState'] }), { code: 'PERMISSION_DENIED' })
  assert.deepEqual(f.executions, [])
})

test('acceptance: real workers keep captured read/split targets after focus changes (native ports mocked)', acceptance, async t => {
  const f = await catalogFixture(t)
  const queue = await f.install('reading-queue', ['queueState', 'selectedPage'])
  const instance = await f.instance(queue.installation)
  const focus = await f.install('focus-layout', ['layout', 'draft'])
  const captured = await f.call('contexts.create', { tabId: 'tab_101', windowId: 'window_11' })
  f.mock().controls.focusedTabId = 'tab_102'
  const saved = await f.run({ ...invocation(queue.installation, instance, 'addSelectedPage', 'captured-read'), contextHandle: captured.contextHandle })
  assert.equal(saved.status, 'succeeded')
  const listed = await f.run(invocation(queue.installation, instance, 'list', 'captured-list'))
  assert.deepEqual(listed.result, { revision: 1, items: [{ title: f.mock().target.title, url: f.mock().target.url }] })
  const split = await f.run({ ...invocation(focus.installation, undefined, 'split', 'captured-split'), contextHandle: captured.contextHandle })
  assert.equal(split.status, 'succeeded')
  assert.deepEqual(split.result, { split: true })
  const effects = f.mock().commands.filter(({ command }) => command.verb === 'host.split')
  assert.deepEqual(effects, [{ windowId: 'window_11', focusedTabId: 'tab_102', command: {
    resource: 'apps', verb: 'host.split', options: { tabId: 'tab_101', documentId: 'mock-renderer:tab_101', direction: 'right' },
  } }])
  // Missing native draft support is preflighted before either worker or split.
  const count = f.executions.length
  await assert.rejects(f.call('apps.invoke', { ...invocation(focus.installation, undefined, 'splitAndDraft', 'draft-unavailable', { text: 'Unsent draft' }), contextHandle: captured.contextHandle }), { code: 'CAPABILITY_UNAVAILABLE' })
  assert.equal(f.executions.length, count)
  assert.equal(f.mock().commands.filter(({ command }) => command.verb === 'host.split').length, 1)
})

test('acceptance: capture ownership, navigation and final native validation deny stale effects (ports mocked)', acceptance, async t => {
  const f = await catalogFixture(t)
  const { installation } = await f.install('focus-layout', ['layout'])
  await assert.rejects(f.call('contexts.create', { tabId: 'active' }), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(f.call('contexts.create', { tabId: 'tab_201' }), { code: 'PERMISSION_DENIED' })
  const captured = await f.call('contexts.create', { tabId: 'tab_101' })
  const request = { ...invocation(installation, undefined, 'split', 'stale-target'), contextHandle: captured.contextHandle }
  await assert.rejects(f.runtime().dispatch(user, 'apps.invoke', request), { code: 'TARGET_EXPIRED' }, 'another user principal cannot reuse the CLI capture')
  assert.deepEqual(f.executions, [])
  f.mock().target.navigate() // Same-URL navigation invalidates the document, too.
  const navigated = await f.run(request)
  assert.equal(navigated.status, 'failed')
  assert.equal(navigated.error?.code, 'TARGET_EXPIRED')
  assert.deepEqual(navigated.effects, [])
  const fresh = await f.call('contexts.create', { tabId: 'tab_101' })
  const controls = f.mock().controls
  controls.validations = 0
  controls.onValidate = () => { if (controls.validations === 2) controls.nativeValid = false }
  const racedRequest = { ...request, contextHandle: fresh.contextHandle, idempotencyKey: 'lost-membership-at-effect' }
  const raced = await f.run(racedRequest)
  // The runtime claims the effect before entering the adapter. Its conservative
  // receipt is unknown/interrupted even when our mock proves no split dispatch.
  assert.equal(raced.status, 'interrupted')
  assert.equal(raced.error?.code, 'EFFECT_UNKNOWN')
  assert.equal(controls.validations, 2, 'runtime validation passes; the real adapter rechecks at the effect boundary')
  assert.equal(f.mock().commands.some(({ command }) => command.verb === 'host.split'), false)
  assert.deepEqual(raced.effects.map(({ method, status }) => ({ method, status })), [{ method: 'tabs.split', status: 'unknown' }])
  const count = f.executions.length
  assert.equal((await f.run(racedRequest)).id, raced.id)
  assert.equal(f.executions.length, count, 'a matching retry cannot replay an uncertain effect')
})

test('acceptance: grants and profile-owned views cannot cross instances, profiles or a revoked epoch', acceptance, async t => {
  const f = await catalogFixture(t)
  const a = await f.install()
  const ia = await f.instance(a.installation)
  const sibling = await f.instance(a.installation)
  const b = await f.install('reading-queue', ['queueState'], 'profile-b')
  const ib = await f.instance(b.installation, 'profile-b')
  const page = { title: 'Profile A only', url: 'https://example.test/profile-a' }
  const saved = await f.run(invocation(a.installation, ia, 'add', 'same-key', page))
  assert.equal(saved.status, 'succeeded')
  const other = await f.run(invocation(b.installation, ib, 'list', 'same-key'), 'profile-b')
  assert.deepEqual(other.result, { revision: 0, items: [] })
  await assert.rejects(f.call('apps.describe', { installationId: a.installation.id }, 'profile-b'), { code: 'NOT_FOUND' })
  await assert.rejects(f.call('runs.get', { runId: saved.id }, 'profile-b'), { code: 'NOT_FOUND' })
  await assert.rejects(f.call('apps.list', {}, 'unknown-profile'), { code: 'PERMISSION_DENIED' })
  const principal = view(a.installation, ia)
  await assert.rejects(f.runtime().dispatch(principal, 'apps.invoke', invocation(a.installation, sibling, 'list', 'foreign-instance')), { code: 'PERMISSION_DENIED' })
  await assert.rejects(f.call('apps.invoke', invocation(a.installation, ia, 'list', 'agent-denied'), 'profile-a', 'agent'), { code: 'PERMISSION_DENIED' })
  const changed = await f.call<AppInstallation>('apps.grants', { installationId: a.installation.id, grants: [] })
  const count = f.executions.length
  await assert.rejects(f.runtime().dispatch(principal, 'runs.get', { runId: saved.id }), { code: 'PERMISSION_DENIED' })
  await assert.rejects(f.runtime().dispatch(view(changed, ia), 'apps.invoke', invocation(changed, ia, 'list', 'new-view-no-grant')), { code: 'PERMISSION_DENIED' })
  assert.equal(f.executions.length, count)
  const stillAuthorized = await f.run(invocation(b.installation, ib, 'list', 'b-still-authorized'), 'profile-b')
  assert.equal(stillAuthorized.status, 'succeeded')
  assert.deepEqual(stillAuthorized.result, { revision: 0, items: [] })
})

test('acceptance: real scheduled QuickJS publication survives restart and delivers once (display mocked)', acceptance, async t => {
  const root = await mkdtemp(join(tmpdir(), 'radius-acceptance-schedule-'))
  const bundle = await publicBundle('scheduled-report-lab')
  const keys = signer()
  let now = Date.parse('2026-11-16T08:29:00.000Z')
  let executions = 0
  let ready = false
  const deliveries: AppArtifact[] = []
  let runtime: RadiusAppRuntime
  // The logical clock is fixed, but QuickJS's wall/CPU watchdogs remain real.
  // Translate only the absolute deadline at this trusted TEST adapter. Worker
  // source, metadata, host calls, WASM execution and all durable effects are real.
  const worker: AppWorkerExecutor = { execute(input, call, signal) {
    executions++
    const remaining = input.deadlineMs - now
    assert.ok(remaining > 0)
    return quickjs.execute({ ...input, deadlineMs: Date.now() + remaining }, call, signal)
  } }
  const options = {
    root: join(root, 'profile'), worker, trustKeys: keys.trustKeys, clock: () => now,
    host: {
      artifactDeliveryReady: async () => ready, // MOCK profile renderer readiness.
      openArtifact: async (artifact: AppArtifact) => {
        const receipt = await runtime.dispatch(user, 'runs.get', { runId: artifact.runId }) as unknown as AppRun
        assert.equal(receipt.effects.find(effect => effect.method === 'artifacts.deliver')?.status, 'unknown', 'delivery claim is durable before the mock display effect')
        deliveries.push(structuredClone(artifact))
        return { viewId: 'mock-delivery-view' } // No native window/tab is opened.
      },
    },
  }
  t.after(async () => {
    try { await runtime?.close() }
    finally { await rm(root, { recursive: true, force: true }) }
  })
  runtime = await RadiusAppRuntime.create(options)
  const call = async <T = JsonObject>(operation: string, input: JsonObject = {}): Promise<T> =>
    await runtime.dispatch(user, operation, input) as unknown as T
  const installation = await call<AppInstallation>('apps.install', { release: json(keys.release(bundle.files)), grants: ['reports'] })
  const instance = await call<AppInstance>('instances.create', { installationId: installation.id, configuration: { title: 'Acceptance & synthetic', timeZone: 'UTC' } })
  const trigger = {
    installationId: installation.id, instanceId: instance.id, trigger: 'daily',
    timeZone: 'UTC', localTime: '08:30', input: { note: '<script>not executable</script>', items: [{ label: 'Synthetic & escaped', value: 7 }] },
  }
  await runtime.tick()
  assert.deepEqual(await call('runs.list', { installationId: installation.id }), [])
  assert.deepEqual(await call('triggers.list', { installationId: installation.id }), [])
  assert.equal(executions, 0, 'installation and instance creation never invoke the worker')
  await assert.rejects(call('triggers.configure', { ...trigger, enabled: true, delivery: 'background-tab' }), { code: 'PERMISSION_DENIED' }, 'publication does not authorize display')
  await call('triggers.configure', { ...trigger, enabled: false, delivery: 'none' })
  now = Date.parse('2026-11-16T09:00:00.000Z')
  await runtime.tick()
  assert.equal(executions, 0, 'disabled binding remains inert even after its due instant')
  await call('apps.grants', { installationId: installation.id, grants: ['reports', 'openReports'] })
  await call('triggers.configure', { ...trigger, enabled: true, delivery: 'background-tab' })
  await Promise.all([runtime.tick(), runtime.tick()])
  await runtime.idle()
  await runtime.tick()
  const runs = await call<AppRun[]>('runs.list', { installationId: installation.id })
  assert.equal(runs.length, 1)
  const receipt = await call<AppRun>('runs.get', { runId: runs[0].id })
  assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt.error))
  assert.equal(receipt.logicalTime, '2026-11-16T08:30:00.000Z', 'worker sees scheduled time, not the later processing time')
  assert.equal(receipt.trigger?.occurrence, '2026-11-16')
  assert.deepEqual(receipt.effects.map(({ method, status }) => ({ method, status })), [{ method: 'artifacts.publish', status: 'committed' }])
  const artifacts = await call<JsonObject[]>('artifacts.list', { installationId: installation.id })
  assert.equal(artifacts.length, 1)
  assert.deepEqual(receipt.result, { artifactId: artifacts[0].id })
  assert.equal(executions, 1)
  assert.equal(deliveries.length, 0, 'headless publication is not display')

  await runtime.close()
  runtime = await RadiusAppRuntime.create(options)
  await runtime.tick()
  await runtime.idle()
  assert.equal(executions, 1)
  assert.equal(deliveries.length, 0)
  assert.deepEqual(await call('artifacts.list', { installationId: installation.id }), artifacts)
  ready = true
  await Promise.all([runtime.tick(), runtime.tick()])
  await runtime.tick()
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].id, artifacts[0].id)
  assert.equal(deliveries[0].releaseDigest, bundle.digest)
  assert.match(deliveries[0].html, /<time datetime="2026-11-16T08:30:00\.000Z">/)
  assert.match(deliveries[0].html, /Acceptance &amp; synthetic/)
  assert.match(deliveries[0].html, /&lt;script&gt;not executable&lt;\/script&gt;/)
  assert.doesNotMatch(deliveries[0].html, /<script\b/i)
  const delivered = await call<AppRun>('runs.get', { runId: receipt.id })
  assert.deepEqual(delivered.effects.map(({ method, status }) => ({ method, status })), [
    { method: 'artifacts.publish', status: 'committed' }, { method: 'artifacts.deliver', status: 'committed' },
  ])

  await runtime.close()
  runtime = await RadiusAppRuntime.create(options)
  await runtime.tick()
  await runtime.idle()
  assert.equal(executions, 1, 'restart never replays the already claimed occurrence')
  assert.equal(deliveries.length, 1, 'restart never redelivers the committed artifact')
  assert.equal((await call<AppRun[]>('runs.list', { installationId: installation.id })).length, 1)
  assert.deepEqual(await call('runs.get', { runId: receipt.id }), delivered)
  assert.deepEqual(await call('artifacts.list', { installationId: installation.id }), artifacts)
})
