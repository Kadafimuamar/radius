import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test, type TestContext } from 'node:test'
import { APP_BUNDLE_STORE_LIMITS, AppBundleStore, type AppBundleStoreLimits } from '../../src/main/features/apps/bundle-store'
import { appBundleDigest } from '../../src/main/features/apps/release-verification'
import { RadiusAppRuntime } from '../../src/main/features/apps/runtime'
import { RadiusAppsService } from '../../src/main/features/apps/service'
import { APP_LIMITS, type AppInstallation, type AppRun, type AppWorkerExecutor, type JsonObject } from '../../src/shared/apps/contract'
import { canonicalAppJson } from '../../src/shared/apps/manifest'

const user = { kind: 'user' as const, id: 'quota-user' }
const manifest = {
  schemaVersion: 2, apiVersion: 'radius.apps/1', id: 'dev.quota', name: 'Quota', version: '1.0.0',
  worker: { entry: 'worker.js' }, instances: { mode: 'none', stateSchemaVersion: 1 },
  provides: { actions: { run: { title: 'Run', contexts: ['app'], requires: [], inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, version: { type: 'integer' } }, additionalProperties: false }, implementation: { kind: 'handler', export: 'run' } } } },
}
const worker: AppWorkerExecutor = { execute: async () => ({ ok: true }) }
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r }); return { promise, resolve } }
async function fixture(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'radius-bundle-quota-')))
  t.after(() => fs.rm(root, { force: true, recursive: true }))
  const source = async (version: number) => {
    const path = join(root, `source-${version}`); await fs.mkdir(path)
    await fs.writeFile(join(path, 'radius-app.json'), JSON.stringify({ ...manifest, version: `1.0.${version}` }))
    await fs.writeFile(join(path, 'worker.js'), `export function run() { return { version: ${version} } }`)
    return path
  }
  const storeRoot = join(root, 'store')
  const store = (limits: Partial<AppBundleStoreLimits> = {}) => new AppBundleStore(storeRoot, { limits })
  return { root, source, storeRoot, store }
}
async function usage(root: string) {
  const names = (await fs.readdir(root)).sort()
  const bytes = (await Promise.all(names.map(async name => Number((await fs.lstat(join(root, name))).size)))).reduce((a, b) => a + b, 0)
  return { names, bytes }
}
async function contents(root: string) {
  return Object.fromEntries(await Promise.all((await fs.readdir(root)).sort().map(async name => [name, (await fs.readFile(join(root, name))).toString('base64')])))
}
async function signed(path: string) {
  const files = await contents(path)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const payload = { appId: manifest.id, version: JSON.parse(Buffer.from(files['radius-app.json'], 'base64').toString()).version, apiVersion: manifest.apiVersion, publisherId: 'test', digest: appBundleDigest(files), files }
  const envelope = () => ({ schemaVersion: 1, keyId: 'test', payload, signature: sign(null, Buffer.from(canonicalAppJson(payload)), privateKey).toString('base64') })
  return { payload, envelope, keys: { test: { publisherId: 'test', publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString() } } }
}

test('host defaults are conservative, immutable and injectable only downwards', async t => {
  const f = await fixture(t)
  assert.deepEqual(APP_BUNDLE_STORE_LIMITS, { bytes: APP_LIMITS.storeBytes, entries: 512 })
  assert.equal(Object.isFrozen(APP_BUNDLE_STORE_LIMITS), true)
  for (const limits of [{ bytes: 0 }, { entries: -1 }, { bytes: NaN }, { entries: 1.5 }, { bytes: Infinity }, { bytes: APP_BUNDLE_STORE_LIMITS.bytes + 1 }, { entries: 513 }]) {
    assert.throws(() => f.store(limits), { code: 'INVALID_ARGUMENT' })
  }
  await assert.rejects(f.store({ bytes: 31 }).stageLocal(await f.source(0)), { code: 'LIMIT_EXCEEDED' })
  assert.deepEqual((await usage(f.storeRoot)).names, [], 'even the seal key must fit before publication')
  const root = join(f.root, 'invalid-runtime-options')
  await assert.rejects(RadiusAppRuntime.create({ root, worker, bundleStoreLimits: { entries: 0 } }), { code: 'INVALID_ARGUMENT' })
  const runtime = await RadiusAppRuntime.create({ root, worker })
  await runtime.close() // A rejected host quota must not leak the ledger owner.
})

test('count capacity includes seal key; dedup is read-only at the exact cap across objects/restart', async t => {
  const f = await fixture(t), a = await f.source(0), b = await f.source(1)
  const bundle = await f.store({ entries: 2 }).stageLocal(a)
  const before = await contents(f.storeRoot)
  const info = await fs.lstat(join(f.storeRoot, `${bundle.digest}.json`), { bigint: true })
  const open = fs.open.bind(fs)
  const patched = mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    assert.equal(String(args[0]).includes('.pending-'), false, 'dedup must not allocate another payload temporary')
    return open(...args)
  })
  try { assert.equal((await f.store({ entries: 2 }).stageLocal(a)).digest, bundle.digest) } finally { patched.mock.restore() }
  const after = await fs.lstat(join(f.storeRoot, `${bundle.digest}.json`), { bigint: true })
  for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const) assert.equal(after[key], info[key])
  for (let i = 0; i < 3; i++) await assert.rejects(f.store({ entries: 2 }).stageLocal(b), { code: 'LIMIT_EXCEEDED' })
  assert.deepEqual(await contents(f.storeRoot), before)
  assert.equal((await f.store().get(bundle.digest)).digest, bundle.digest)
  assert.equal((await contents(a))['radius-app.json'], Buffer.from(JSON.stringify({ ...manifest, version: '1.0.0' })).toString('base64'))
})

test('encoded bytes are charged exactly, including metadata; failed admission writes no payload bytes', async t => {
  const f = await fixture(t), a = await f.source(0), b = await f.source(1)
  const bundle = await f.store().stageLocal(a), before = await usage(f.storeRoot)
  const exact = f.store({ bytes: before.bytes })
  await exact.checkQuota(); await exact.stageLocal(a)
  assert.ok(before.bytes > Object.values(bundle.files).reduce((sum, bytes) => sum + Buffer.from(bytes, 'base64').length, 0))
  await assert.rejects(exact.stageLocal(b), { code: 'LIMIT_EXCEEDED' })
  assert.deepEqual(await usage(f.storeRoot), before)
  const lower = f.store({ bytes: before.bytes - 1 })
  await assert.rejects(lower.checkQuota(), { code: 'LIMIT_EXCEEDED' })
  await assert.rejects(lower.stageLocal(a), { code: 'LIMIT_EXCEEDED' })
  assert.equal((await lower.get(bundle.digest)).digest, bundle.digest, 'bounded diagnostic reads never evict an over-quota working set')
})

test('catalog pin and snapshot are reserved atomically, pins survive exhaustion and cannot be republished', async t => {
  const f = await fixture(t), release = await signed(await f.source(0))
  await assert.rejects(f.store({ entries: 2 }).stageCatalog(release.envelope(), release.keys), { code: 'LIMIT_EXCEEDED' })
  assert.deepEqual((await usage(f.storeRoot)).names, ['.seal-key'], 'no catalog pin may leak out before snapshot capacity is reserved')
  const bundle = await f.store({ entries: 3 }).stageCatalog(release.envelope(), release.keys)
  const valid = structuredClone(release.envelope())
  const before = await contents(f.storeRoot)
  const exact = f.store({ bytes: (await usage(f.storeRoot)).bytes, entries: 3 })
  await exact.stageCatalog(release.envelope(), release.keys)
  release.payload.files['worker.js'] = Buffer.from('changed').toString('base64'); release.payload.digest = appBundleDigest(release.payload.files)
  await assert.rejects(exact.stageCatalog(release.envelope(), release.keys), { code: 'STALE_RELEASE' })
  assert.deepEqual(await contents(f.storeRoot), before)
  assert.equal((await exact.get(bundle.digest)).digest, bundle.digest)
  const emptyRoot = join(f.root, 'too-small')
  await assert.rejects(new AppBundleStore(emptyRoot, { limits: { bytes: (await usage(f.storeRoot)).bytes - 1 } }).stageCatalog(valid, release.keys), { code: 'LIMIT_EXCEEDED' })
  assert.deepEqual((await usage(emptyRoot)).names, ['.seal-key'])
})

test('concurrent admissions and duplicate callers share a single capacity check across canonical aliases', async t => {
  const f = await fixture(t), paths = await Promise.all(Array.from({ length: 8 }, (_, i) => f.source(i)))
  const alias = join(f.root, 'alias'); await fs.symlink(f.root, alias)
  const results = await Promise.allSettled(paths.map((path, i) => new AppBundleStore(i % 2 ? join(alias, 'store') : f.storeRoot, { limits: { entries: 3 } }).stageLocal(path)))
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 2)
  for (const result of results) if (result.status === 'rejected') assert.equal(result.reason.code, 'LIMIT_EXCEEDED')
  assert.equal((await usage(f.storeRoot)).names.length, 3)
  const winner = results.findIndex(r => r.status === 'fulfilled')
  const duplicates = await Promise.all(Array.from({ length: 8 }, () => f.store({ entries: 3 }).stageLocal(paths[winner])))
  assert.equal(new Set(duplicates.map(b => b.digest)).size, 1)
  assert.equal((await usage(f.storeRoot)).names.length, 3)
})

test('concurrent distinct snapshots cannot oversubscribe the remaining byte budget', async t => {
  const f = await fixture(t), paths = await Promise.all(Array.from({ length: 4 }, (_, i) => f.source(i)))
  const calibration = join(f.root, 'calibration')
  await new AppBundleStore(calibration).stageLocal(paths[0])
  const bytes = (await usage(calibration)).bytes
  const results = await Promise.allSettled(paths.map(path => f.store({ bytes }).stageLocal(path)))
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  for (const result of results) if (result.status === 'rejected') assert.equal(result.reason.code, 'LIMIT_EXCEEDED')
  assert.equal((await usage(f.storeRoot)).bytes, bytes)
})

test('another process cannot admit bytes while a publisher owns the root', async t => {
  const f = await fixture(t), a = await f.source(0), b = await f.source(1)
  await f.store({ entries: 2 }).checkQuota()
  const entered = deferred(), release = deferred(), link = fs.link.bind(fs)
  const patched = mock.method(fs, 'link', async (...args: Parameters<typeof fs.link>) => { entered.resolve(); await release.promise; return link(...args) })
  const first = f.store({ entries: 2 }).stageLocal(a)
  try {
    await entered.promise
    const moduleUrl = new URL('../../src/main/features/apps/bundle-store.ts', import.meta.url).href
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `import { AppBundleStore } from ${JSON.stringify(moduleUrl)}; try { await new AppBundleStore(${JSON.stringify(f.storeRoot)}, { limits: { entries: 2 } }).stageLocal(${JSON.stringify(b)}); process.exitCode=2 } catch(e) { console.log(e.code) }`], { stdio: ['ignore', 'pipe', 'pipe'] })
    t.after(() => { child.kill() })
    let output = ''; child.stdout.on('data', data => { output += data }); child.stderr.on('data', data => { output += data })
    assert.equal((await once(child, 'exit'))[0], 0, output)
    assert.match(output, /RUNTIME_IN_USE/)
  } finally { release.resolve(); patched.mock.restore(); await first }
  await assert.rejects(f.store({ entries: 2 }).stageLocal(b), { code: 'LIMIT_EXCEEDED' })
  assert.equal((await usage(f.storeRoot)).names.length, 2)
})

test('orphan temporary bytes/count survive restart and are never silently reclaimed', async t => {
  const f = await fixture(t), a = await f.source(0)
  await f.store().checkQuota()
  const orphan = join(f.storeRoot, `.pending-${randomUUID()}`)
  await fs.writeFile(orphan, 'partial-snapshot', { mode: 0o600 })
  const before = await contents(f.storeRoot)
  await assert.rejects(f.store({ entries: 2 }).stageLocal(a), { code: 'LIMIT_EXCEEDED' })
  await assert.rejects(f.store({ bytes: (await usage(f.storeRoot)).bytes }).stageLocal(a), { code: 'LIMIT_EXCEEDED' })
  assert.deepEqual(await contents(f.storeRoot), before)
})

test('I/O failure after catalog pin publication is recounted, preserves the pin, and permits an exact-cap retry', async t => {
  const f = await fixture(t), release = await signed(await f.source(0)), link = fs.link.bind(fs)
  const store = f.store({ entries: 3 })
  await store.checkQuota()
  const patched = mock.method(fs, 'link', async (...args: Parameters<typeof fs.link>) => {
    if (String(args[1]).endsWith(`${release.payload.digest}.json`)) throw Object.assign(new Error('injected publication failure'), { code: 'EIO' })
    return link(...args)
  })
  try { await assert.rejects(store.stageCatalog(release.envelope(), release.keys), { code: 'EIO' }) } finally { patched.mock.restore() }
  const after = await usage(f.storeRoot)
  assert.equal(after.names.length, 2); assert.ok(after.names.some(n => n.startsWith('release-')))
  assert.ok(!after.names.some(n => n.startsWith('.pending-')))
  await f.store({ entries: 3 }).stageCatalog(release.envelope(), release.keys)
  assert.equal((await usage(f.storeRoot)).names.length, 3)
})

test('post-publication fsync failure leaves charged bytes, not reusable capacity or an overwritten snapshot', async t => {
  const f = await fixture(t), a = await f.source(0), b = await f.source(1)
  const store = f.store({ entries: 2 }); await store.checkQuota()
  const link = fs.link.bind(fs), open = fs.open.bind(fs)
  let published = false
  const patchedLink = mock.method(fs, 'link', async (...args: Parameters<typeof fs.link>) => { await link(...args); published = true })
  const patchedOpen = mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args)
    if (String(args[0]) === f.storeRoot && published) {
      mock.method(handle, 'sync', async () => { throw Object.assign(new Error('injected fsync failure'), { code: 'EIO' }) })
    }
    return handle
  })
  try { await assert.rejects(store.stageLocal(a), { code: 'EIO' }) } finally { patchedLink.mock.restore(); patchedOpen.mock.restore() }
  const before = await contents(f.storeRoot)
  assert.equal(Object.keys(before).length, 2)
  await f.store({ entries: 2 }).stageLocal(a)
  await assert.rejects(f.store({ entries: 2 }).stageLocal(b), { code: 'LIMIT_EXCEEDED' })
  assert.deepEqual(await contents(f.storeRoot), before)
})

test('crashed two-link publication, missing key and malformed/stale standalone owners fail closed', async t => {
  const f = await fixture(t), a = await f.source(0), bundle = await f.store().stageLocal(a)
  const orphan = join(f.storeRoot, `.pending-${randomUUID()}`)
  await fs.link(join(f.storeRoot, `${bundle.digest}.json`), orphan)
  await assert.rejects(f.store().checkQuota(), /hard links/)
  assert.equal((await fs.lstat(orphan)).nlink, 2)
  await fs.unlink(orphan)
  const key = await fs.readFile(join(f.storeRoot, '.seal-key')); await fs.unlink(join(f.storeRoot, '.seal-key'))
  await assert.rejects(f.store().stageLocal(a), /integrity key is missing/)
  await assert.rejects(fs.lstat(join(f.storeRoot, '.seal-key')), { code: 'ENOENT' })
  await fs.writeFile(join(f.storeRoot, '.seal-key'), key, { mode: 0o400 })
  const owner = join(f.storeRoot, '.quota-owner')
  await fs.writeFile(owner, '', { mode: 0o600 })
  await assert.rejects(f.store().checkQuota()); assert.equal(await fs.readFile(owner, 'utf8'), '')
  await fs.writeFile(owner, canonicalAppJson({ pid: 2_147_483_647, id: randomUUID() }))
  await assert.rejects(f.store().checkQuota(), { code: 'RUNTIME_IN_USE' })
  assert.ok(await fs.lstat(owner))
})

for (const kind of ['foreign-file', 'foreign-directory', 'snapshot-symlink', 'hard-link', 'owner-symlink', 'root-symlink'] as const) {
  test(`${kind} is not traversed, deleted or treated as free capacity`, async t => {
    const f = await fixture(t), a = await f.source(0), bundle = await f.store().stageLocal(a)
    const foreign = join(f.root, 'user-data'); await fs.writeFile(foreign, 'must survive')
    if (kind === 'foreign-file') await fs.writeFile(join(f.storeRoot, 'notes.txt'), 'not a cache', { mode: 0o600 })
    if (kind === 'foreign-directory') await fs.mkdir(join(f.storeRoot, `${'a'.repeat(64)}.json`))
    if (kind === 'snapshot-symlink') await fs.symlink(foreign, join(f.storeRoot, `${'a'.repeat(64)}.json`))
    if (kind === 'hard-link') await fs.link(foreign, join(f.storeRoot, `${'a'.repeat(64)}.json`))
    if (kind === 'owner-symlink') await fs.symlink(foreign, join(f.storeRoot, '.quota-owner'))
    let store = f.store()
    if (kind === 'root-symlink') { const alias = join(f.root, 'store-alias'); await fs.symlink(f.storeRoot, alias); store = new AppBundleStore(alias) }
    const before = (await fs.readdir(f.storeRoot)).sort()
    await assert.rejects(store.stageLocal(await f.source(1)))
    assert.equal(await fs.readFile(foreign, 'utf8'), 'must survive')
    assert.deepEqual((await fs.readdir(f.storeRoot)).sort(), before)
    assert.ok(await fs.lstat(join(f.storeRoot, `${bundle.digest}.json`)))
  })
}

test('real service reviews/updates retain every pending digest and approvals at exhaustion/restart', async t => {
  const f = await fixture(t), sources = await Promise.all(Array.from({ length: 5 }, (_, i) => f.source(i)))
  let executions = 0, opens = 0
  let getRuntime!: () => RadiusAppRuntime | undefined
  const create = () => new RadiusAppsService({ root: join(f.root, 'profiles'), profiles: () => ['profile'], defaultProfileId: 'profile', worker: { execute: async () => { executions++; return {} } }, bundleStoreLimits: { entries: 5 },
    createHost(_profile, current) { getRuntime = current; return { openManagement: async () => ({}), dispose: async () => {}, openView: async () => { opens++; return {} } } },
  })
  let service = create(); t.after(() => service.close())
  const call = (operation: string, input: JsonObject = {}) => service.command('user', { resource: 'apps', verb: 'call', options: { operation, input } })
  const first = await call('apps.review', { path: sources[0] }) as JsonObject
  let installed = await call('apps.install', { path: sources[0], expectedDigest: first.digest }) as unknown as AppInstallation
  const pending = await call('apps.review', { path: sources[1] }) as JsonObject
  const retained = [String(first.digest), String(pending.digest)]
  for (const path of sources.slice(2, 4)) {
    const reviewed = await call('apps.review', { path }) as JsonObject
    retained.push(String(reviewed.digest))
    installed = await call('apps.update', { installationId: installed.id, path, expectedDigest: reviewed.digest, expectedEpoch: installed.epoch, expectedReleaseDigest: installed.releaseDigest }) as unknown as AppInstallation
  }
  await assert.rejects(call('apps.review', { path: sources[4] }), { code: 'LIMIT_EXCEEDED' })
  await assert.rejects(call('apps.update', { installationId: installed.id, path: sources[4] }), { code: 'LIMIT_EXCEEDED' })
  assert.equal(((await call('apps.describe', { installationId: installed.id }) as JsonObject).installation as JsonObject).releaseDigest, installed.releaseDigest)
  for (const digest of retained) assert.equal((await getRuntime()!.bundles.get(digest)).digest, digest)
  await service.close(); service = create()
  const applied = await call('apps.update', { installationId: installed.id, path: sources[1], expectedDigest: pending.digest, expectedEpoch: installed.epoch, expectedReleaseDigest: installed.releaseDigest }) as JsonObject
  assert.equal(applied.releaseDigest, pending.digest, 'old pending approval still means precisely its original bytes')
  for (const digest of retained) assert.equal((await getRuntime()!.bundles.get(digest)).digest, digest)
  await fs.writeFile(join(sources[1], 'worker.js'), 'source edited after review')
  await assert.rejects(call('apps.update', { installationId: installed.id, path: sources[1], expectedDigest: pending.digest }), { code: 'LIMIT_EXCEEDED' })
  assert.equal(((await call('apps.describe', { installationId: installed.id }) as JsonObject).installation as JsonObject).releaseDigest, pending.digest)
  await assert.rejects(call('apps.review', { path: sources[4], bundleStoreLimits: { entries: 100 } }), { code: 'INVALID_ARGUMENT' })
  assert.equal(executions, 0); assert.equal(opens, 0, 'review/update do not open or execute an app')
})

test('queued, active and retained receipt digests survive exhaustion, uninstall and runtime restart', async t => {
  const f = await fixture(t), source = await f.source(0), blocked = await f.source(1)
  const entered = deferred(), release = deferred()
  const runtimeRoot = join(f.root, 'runtime')
  let calls = 0
  let runtime = await RadiusAppRuntime.create({ root: runtimeRoot, bundleStoreLimits: { entries: 2 }, worker: { execute: async () => { calls++; entered.resolve(); await release.promise; return { ok: true } } } })
  t.after(async () => { release.resolve(); await runtime.close() })
  const installed = await runtime.dispatch(user, 'apps.install', { path: source, allowAgentInvocation: true }) as unknown as AppInstallation
  const invoke = (key: string) => runtime.dispatch(user, 'apps.invoke', { installationId: installed.id, action: 'run', input: {}, idempotencyKey: key }) as unknown as Promise<AppRun>
  const first = await invoke('first'); await entered.promise
  const second = await invoke('second')
  assert.equal(second.status, 'queued'); assert.equal(calls, 1)
  await assert.rejects(runtime.bundles.stageLocal(blocked), { code: 'LIMIT_EXCEEDED' })
  assert.equal((await runtime.bundles.get(installed.releaseDigest)).digest, installed.releaseDigest)
  release.resolve(); await runtime.idle()
  for (const run of [first, second]) assert.equal((await runtime.dispatch(user, 'runs.get', { runId: run.id }) as JsonObject).status, 'succeeded')
  await runtime.close()
  runtime = await RadiusAppRuntime.create({ root: runtimeRoot, bundleStoreLimits: { entries: 2 }, worker })
  assert.equal((await invoke('first')).id, first.id, 'idempotent receipt still loads its historical digest')
  await runtime.dispatch(user, 'apps.remove', { installationId: installed.id })
  await assert.rejects(runtime.bundles.stageLocal(blocked), { code: 'LIMIT_EXCEEDED' })
  assert.equal((await runtime.bundles.get(installed.releaseDigest)).digest, installed.releaseDigest)
})

test('startup refuses an over-quota retained working set without deleting it; exclusive runtime recovers a dead admission owner', async t => {
  const f = await fixture(t), root = join(f.root, 'runtime'), source = await f.source(0)
  let runtime = await RadiusAppRuntime.create({ root, worker })
  t.after(() => runtime.close())
  const installed = await runtime.dispatch(user, 'apps.install', { path: source }) as JsonObject
  await runtime.close()
  const bundles = join(root, 'bundles'), before = await contents(bundles)
  await assert.rejects(RadiusAppRuntime.create({ root, worker, bundleStoreLimits: { entries: 1 } }), { code: 'LIMIT_EXCEEDED' })
  assert.deepEqual(await contents(bundles), before)
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' }); const dead = child.pid!
  await once(child, 'exit')
  await fs.writeFile(join(bundles, '.quota-owner'), canonicalAppJson({ pid: dead, id: randomUUID() }), { mode: 0o600 })
  runtime = await RadiusAppRuntime.create({ root, worker, bundleStoreLimits: { entries: 2 } })
  assert.equal(((await runtime.dispatch(user, 'apps.describe', { installationId: installed.id }) as JsonObject).installation as JsonObject).releaseDigest, installed.releaseDigest)
  assert.deepEqual(await contents(bundles), before)
})
