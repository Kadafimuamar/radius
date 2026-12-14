import assert from 'node:assert/strict'
import { createHmac, generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mock, test, type TestContext } from 'node:test'
import { AppBundleStore } from '../../src/main/features/apps/bundle-store'
import { appBundleDigest } from '../../src/main/features/apps/release-verification'
import { canonicalAppJson } from '../../src/shared/apps/manifest'
import { APP_LIMITS } from '../../src/shared/apps/contract'

async function fixture(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'radius-bundle-test-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const source = join(root, 'source'); await fs.mkdir(source)
  const storeRoot = join(root, 'store'); const store = new AppBundleStore(storeRoot)
  const m = { schemaVersion: 2, apiVersion: 'radius.apps/1', id: 'dev.radius.test', name: 'Test', version: '1.0.0', worker: { entry: 'worker.js' }, instances: { mode: 'single', stateSchemaVersion: 1 }, provides: { views: { main: { title: 'Test', entry: 'index.html', placement: 'tab' } } } }
  await fs.writeFile(join(source, 'radius-app.json'), JSON.stringify(m))
  await fs.writeFile(join(source, 'index.html'), '<h1>old</h1>')
  await fs.writeFile(join(source, 'worker.js'), 'throw new Error("STAGING MUST NOT EXECUTE");')
  return { root, source, storeRoot, store, manifest: m }
}
async function resignStoreRecord(storeRoot: string, digest: string, mutate: (p: { files: Record<string, string> }) => void) {
  const path = join(storeRoot, `${digest}.json`)
  const record = JSON.parse(await fs.readFile(path, 'utf8')); mutate(record.payload)
  const key = await fs.readFile(join(storeRoot, '.seal-key'))
  record.mac = createHmac('sha256', key).update(canonicalAppJson(record.payload)).digest('hex')
  await fs.chmod(path, 0o600); await fs.writeFile(path, canonicalAppJson(record))
}

test('local staging never executes; snapshots survive source edits/deletion and reload immutably', async t => {
  const f = await fixture(t); const original = await f.store.stageLocal(f.source)
  assert.match(original.digest, /^[a-f0-9]{64}$/); assert.deepEqual(original.source, { kind: 'local' })
  assert.equal(original.digest, appBundleDigest(original.files))
  assert.equal(Buffer.from(original.files['worker.js'], 'base64').toString(), 'throw new Error("STAGING MUST NOT EXECUTE");')
  assert.throws(() => { original.manifest.name = 'modified' }, TypeError)
  assert.throws(() => { original.files['index.html'] = '' }, TypeError)
  await fs.writeFile(join(f.source, 'index.html'), '<h1>new</h1>')
  const updated = await f.store.stageLocal(f.source)
  assert.notEqual(updated.digest, original.digest)
  await fs.rm(f.source, { recursive: true })
  assert.deepEqual(await new AppBundleStore(f.storeRoot).get(original.digest), original)
  assert.deepEqual(await f.store.get(updated.digest), updated)
  const stat = await fs.stat(join(f.storeRoot, `${original.digest}.json`))
  assert.equal(stat.nlink, 1); assert.equal(stat.mode & 0o777, 0o400)
  await assert.rejects(f.store.get('../outside'))
  await assert.rejects(f.store.get('0'.repeat(64)), { code: 'NOT_FOUND' })
})

test('bundle digest binds every file, including unused assets and exact manifest bytes', async t => {
  const f = await fixture(t); const one = await f.store.stageLocal(f.source)
  await fs.writeFile(join(f.source, 'unused.bin'), Buffer.from([0, 1, 2, 3])); const two = await f.store.stageLocal(f.source)
  assert.notEqual(one.digest, two.digest)
  await fs.writeFile(join(f.source, 'radius-app.json'), JSON.stringify(f.manifest, null, 2)); const three = await f.store.stageLocal(f.source)
  assert.notEqual(two.digest, three.digest)
  assert.equal((await f.store.stageLocal(f.source)).digest, three.digest)
})

for (const kind of ['symlink', 'directory-symlink', 'hardlink', 'root-symlink', 'fifo'] as const) test(`local staging rejects ${kind}`, async t => {
  const f = await fixture(t)
  if (kind === 'symlink') await fs.symlink(join(f.source, 'index.html'), join(f.source, 'alias.html'))
  if (kind === 'directory-symlink') await fs.symlink(f.root, join(f.source, 'outside'))
  if (kind === 'hardlink') await fs.link(join(f.source, 'index.html'), join(f.source, 'alias.html'))
  if (kind === 'fifo') execFileSync('/usr/bin/mkfifo', [join(f.source, 'pipe')])
  if (kind === 'root-symlink') { const alias = join(f.root, 'alias'); await fs.symlink(f.source, alias); await assert.rejects(f.store.stageLocal(alias)); return }
  await assert.rejects(f.store.stageLocal(f.source))
})

test('local staging rejects missing entries, nonportable paths and excessive source bounds', async t => {
  const f = await fixture(t)
  await fs.unlink(join(f.source, 'worker.js')); await assert.rejects(f.store.stageLocal(f.source), /Missing bundle entry/)
  await fs.writeFile(join(f.source, 'worker.js'), 'export {}')
  await fs.writeFile(join(f.source, 'bad%2fname'), 'x'); await assert.rejects(f.store.stageLocal(f.source), /path/)
  await fs.unlink(join(f.source, 'bad%2fname'))
  const large = join(f.source, 'large.bin'); await fs.writeFile(large, ''); await fs.truncate(large, APP_LIMITS.bundleFileBytes + 1)
  await assert.rejects(f.store.stageLocal(f.source), /byte limit/)
  await fs.unlink(large)
  await Promise.all(Array.from({ length: 256 }, (_, i) => fs.writeFile(join(f.source, `extra${i}`), '')))
  await assert.rejects(f.store.stageLocal(f.source), /Too many bundle files/)
})

test('store path inside authoring directory is rejected', async t => {
  const f = await fixture(t)
  await assert.rejects(new AppBundleStore(join(f.source, 'store')).stageLocal(f.source), /inside/)
})

test('a file changed during descriptor read is rejected, including same-size restored contents', async t => {
  const f = await fixture(t)
  const target = join(f.source, 'index.html')
  const originalOpen = fs.open.bind(fs)
  let injected = false
  const patched = mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await originalOpen(...args)
    if (String(args[0]) === target && !injected) {
      const originalRead = handle.read.bind(handle)
      mock.method(handle, 'read', async (...readArgs: Parameters<typeof handle.read>) => {
        const result = await originalRead(...readArgs)
        if (!injected) {
          injected = true
          await fs.writeFile(target, '<h1>bad</h1>')
          await fs.writeFile(target, '<h1>old</h1>')
        }
        return result
      })
    }
    return handle
  })
  try { await assert.rejects(f.store.stageLocal(f.source), /changed/); assert(injected) } finally { patched.mock.restore() }
})

test('directory replacement/membership races are rejected before publication', async t => {
  const f = await fixture(t)
  const opendir = fs.opendir.bind(fs)
  let injected = false
  const patched = mock.method(fs, 'opendir', async (...args: Parameters<typeof fs.opendir>) => {
    const result = await opendir(...args)
    if (String(args[0]) === f.source && !injected) { injected = true; await fs.writeFile(join(f.source, 'injected.txt'), 'new') }
    return result
  })
  try { await assert.rejects(f.store.stageLocal(f.source), /Directory changed/); assert(injected) } finally { patched.mock.restore() }
})

test('a regular source entry replaced by a symlink before open is not followed', async t => {
  const f = await fixture(t)
  const target = join(f.source, 'index.html')
  const outside = join(f.root, 'outside.html'); await fs.writeFile(outside, '<h1>outside</h1>')
  const open = fs.open.bind(fs)
  let injected = false
  const patched = mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    if (String(args[0]) === target && !injected) { injected = true; await fs.unlink(target); await fs.symlink(outside, target) }
    return open(...args)
  })
  try { await assert.rejects(f.store.stageLocal(f.source)); assert(injected) } finally { patched.mock.restore() }
})

test('mutating an already-read file between complete scans rejects mixed snapshots', async t => {
  const f = await fixture(t)
  const opendir = fs.opendir.bind(fs)
  let scans = 0
  const patched = mock.method(fs, 'opendir', async (...args: Parameters<typeof fs.opendir>) => {
    if (String(args[0]) === f.source && ++scans === 2) await fs.writeFile(join(f.source, 'index.html'), '<h1>new</h1>')
    return opendir(...args)
  })
  try { await assert.rejects(f.store.stageLocal(f.source), /Mutable bundle changed/); assert.equal(scans, 2) } finally { patched.mock.restore() }
})

test('store symlinks, nonprivate roots and replaced integrity keys are rejected', async t => {
  const f = await fixture(t); const bundle = await f.store.stageLocal(f.source)
  const alias = join(f.root, 'store-alias'); await fs.symlink(f.storeRoot, alias)
  await assert.rejects(new AppBundleStore(alias).get(bundle.digest), /symlink/)
  await fs.chmod(f.storeRoot, 0o755); await assert.rejects(f.store.get(bundle.digest), /private/)
  await fs.chmod(f.storeRoot, 0o700)
  const keyPath = join(f.storeRoot, '.seal-key'); await fs.unlink(keyPath)
  await assert.rejects(f.store.get(bundle.digest), /key is missing/)
  await fs.symlink(join(f.source, 'index.html'), keyPath)
  await assert.rejects(f.store.get(bundle.digest), /regular file/)
})

test('stored data/provenance tampering and hard links fail reload', async t => {
  const f = await fixture(t); const bundle = await f.store.stageLocal(f.source)
  const path = join(f.storeRoot, `${bundle.digest}.json`)
  const original = await fs.readFile(path, 'utf8')
  const record = JSON.parse(original); record.payload.source = { kind: 'catalog', keyId: 'fake', publisherId: 'fake' }
  await fs.chmod(path, 0o600); await fs.writeFile(path, JSON.stringify(record))
  await assert.rejects(new AppBundleStore(f.storeRoot).get(bundle.digest), /integrity\/provenance/)
  await fs.writeFile(path, original); await fs.link(path, join(f.root, 'linked-snapshot'))
  await assert.rejects(f.store.get(bundle.digest), /hard links/)
})

test('reload recomputes digest and reparses manifest even with a valid host record seal', async t => {
  const f = await fixture(t); const bundle = await f.store.stageLocal(f.source)
  await resignStoreRecord(f.storeRoot, bundle.digest, p => { p.files['index.html'] = Buffer.from('<h1>changed</h1>').toString('base64') })
  await assert.rejects(f.store.get(bundle.digest), /digest mismatch/)
  await resignStoreRecord(f.storeRoot, bundle.digest, p => { p.files['radius-app.json'] = Buffer.from('{"schemaVersion":2,"schemaVersion":2}').toString('base64') })
  await assert.rejects(f.store.get(bundle.digest), /Duplicate/)
})

test('catalog snapshots retain verified provenance on reload and pin publisher/app/version', async t => {
  const f = await fixture(t)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const keys = { trusted: { publisherId: 'radius', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() } }
  const files = Object.fromEntries(await Promise.all((await fs.readdir(f.source)).map(async name => [name, (await fs.readFile(join(f.source, name))).toString('base64')])))
  const payload = { appId: f.manifest.id, version: f.manifest.version, apiVersion: f.manifest.apiVersion, publisherId: 'radius', digest: appBundleDigest(files), files }
  const envelope = () => ({ schemaVersion: 1, keyId: 'trusted', payload, signature: sign(null, Buffer.from(canonicalAppJson(payload)), privateKey).toString('base64') })
  const bundle = await f.store.stageCatalog(envelope(), keys)
  assert.deepEqual(bundle.source, { kind: 'catalog', publisherId: 'radius', keyId: 'trusted' })
  assert.deepEqual(await new AppBundleStore(f.storeRoot).get(bundle.digest), bundle)
  assert.equal((await f.store.stageCatalog(envelope(), keys)).digest, bundle.digest)
  payload.files['index.html'] = Buffer.from('changed').toString('base64'); payload.digest = appBundleDigest(payload.files)
  await assert.rejects(f.store.stageCatalog(envelope(), keys), { code: 'STALE_RELEASE' })
  await assert.rejects(f.store.get(payload.digest), { code: 'NOT_FOUND' })
})

test('same-digest local/catalog provenance cannot silently change', async t => {
  const f = await fixture(t); const local = await f.store.stageLocal(f.source)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const payload = { appId: local.manifest.id, version: local.manifest.version, apiVersion: local.manifest.apiVersion, publisherId: 'publisher', digest: local.digest, files: local.files }
  const envelope = { schemaVersion: 1, keyId: 'key', payload, signature: sign(null, Buffer.from(canonicalAppJson(payload)), privateKey).toString('base64') }
  await assert.rejects(f.store.stageCatalog(envelope, { key: { publisherId: 'publisher', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() } }), /different immutable provenance/)
  assert.deepEqual((await f.store.get(local.digest)).source, { kind: 'local' })
})

test('the Reading Queue, Focus Layout and Morning Brief examples stage without execution', async t => {
  const f = await fixture(t)
  for (const app of ['reading-queue', 'focus-layout', 'morning-brief']) {
    const path = fileURLToPath(new URL(`../../../examples/radius-apps-v2/${app}/`, import.meta.url))
    const bundle = await f.store.stageLocal(path)
    assert.equal(bundle.manifest.schemaVersion, 2)
    assert.deepEqual(await f.store.get(bundle.digest), bundle)
  }
})

test('concurrent stage attempts never replace an existing snapshot', async t => {
  const f = await fixture(t)
  const attempts = await Promise.all(Array.from({ length: 4 }, () => new AppBundleStore(f.storeRoot).stageLocal(f.source)))
  assert.equal(new Set(attempts.map(b => b.digest)).size, 1)
  assert.deepEqual(await f.store.get(attempts[0].digest), attempts[0])
})
