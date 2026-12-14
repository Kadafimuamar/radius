import assert from 'node:assert/strict'
import { generateKeyPairSync, sign, verify } from 'node:crypto'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { mock, test, type TestContext } from 'node:test'
import { packAppRelease, type PackAppReleaseOptions } from '../../scripts/pack-app-release.ts'
import { AppBundleStore } from '../../src/main/features/apps/bundle-store.ts'
import { verifyAppCatalogRelease } from '../../src/main/features/apps/release-verification.ts'
import { canonicalAppJson, parseAppJson } from '../../src/shared/apps/manifest.ts'

const run = promisify(execFile)
const radiusRoot = fileURLToPath(new URL('../..', import.meta.url))
const script = join(radiusRoot, 'scripts/pack-app-release.ts')
const tsx = join(radiusRoot, 'node_modules/tsx/dist/cli.mjs')
const runner = [tsx, '--tsconfig', join(radiusRoot, 'tsconfig.test.json')]

async function fixture(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'radius-release-pack-test-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const bundleDir = join(root, 'source'); await fs.mkdir(bundleDir)
  const manifest = {
    schemaVersion: 2, apiVersion: 'radius.apps/1', id: 'dev.radius.signed-test', name: 'Signed Test', version: '1.0.0',
    worker: { entry: 'worker.js' }, instances: { mode: 'none', stateSchemaVersion: 1 },
    provides: { views: { main: { title: 'Test', entry: 'index.html', placement: 'tab' } } },
  }
  await fs.writeFile(join(bundleDir, 'radius-app.json'), JSON.stringify(manifest))
  await fs.writeFile(join(bundleDir, 'index.html'), '<h1>Offline signed release</h1>')
  await fs.writeFile(join(bundleDir, 'worker.js'), 'throw new Error("MUST NEVER EXECUTE WHILE PACKING");')
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const privateKeyFile = join(root, 'private.pem'); await fs.writeFile(privateKeyFile, pem, { mode: 0o600 })
  const options: PackAppReleaseOptions = { bundleDir, publisherId: 'publisher.test', keyId: 'key-1', privateKeyFile, outFile: join(root, 'release.json') }
  const keys = { 'key-1': { publisherId: options.publisherId, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() } }
  const args = ['--bundle', bundleDir, '--publisher', options.publisherId, '--key-id', options.keyId, '--private-key', privateKeyFile, '--out', options.outFile]
  return { root, options, manifest, keys, pem, privateKey, publicKey, args }
}

test('packs exactly the verifier envelope, signs canonical payload bytes, and never executes app code', async (t) => {
  const f = await fixture(t)
  const result = await packAppRelease(f.options)
  const text = await fs.readFile(result.outFile, 'utf8')
  const envelope = JSON.parse(text)
  assert.deepEqual(Object.keys(envelope).sort(), ['keyId', 'payload', 'schemaVersion', 'signature'])
  assert.deepEqual(Object.keys(envelope.payload).sort(), ['apiVersion', 'appId', 'digest', 'files', 'publisherId', 'version'])
  assert.equal(envelope.schemaVersion, 1)
  assert.equal(text, canonicalAppJson(parseAppJson(text)) + '\n')
  assert.equal(Buffer.from(envelope.signature, 'base64').length, 64)
  assert(verify(null, Buffer.from(canonicalAppJson(envelope.payload)), f.publicKey, Buffer.from(envelope.signature, 'base64')))
  const verified = verifyAppCatalogRelease(envelope, f.keys)
  assert.equal(verified.digest, result.digest)
  assert.equal(verified.manifest.id, f.manifest.id)
  assert.deepEqual(verified.source, { kind: 'catalog', publisherId: f.options.publisherId, keyId: f.options.keyId })
  assert.deepEqual(Object.keys(verified.files).sort(), ['index.html', 'radius-app.json', 'worker.js'])
  assert.equal(Buffer.from(verified.files['worker.js'], 'base64').toString(), 'throw new Error("MUST NEVER EXECUTE WHILE PACKING");')
  assert(!text.includes(f.pem)); assert(!text.includes(Buffer.from(f.pem).toString('base64')))
  assert.equal(await fs.readFile(f.options.privateKeyFile, 'utf8'), f.pem)
  assert.equal((await fs.stat(result.outFile)).nlink, 1)
  assert.equal((await fs.stat(result.outFile)).mode & 0o777, 0o600)
  assert.deepEqual((await fs.readdir(f.root)).sort(), ['private.pem', 'release.json', 'source'])
})

test('CLI stdout contains only digest/output path; importing the module does not access a key', async (t) => {
  const f = await fixture(t)
  const packed = await run(process.execPath, [...runner, script, ...f.args], { cwd: f.root, timeout: 10_000 })
  assert.equal(packed.stderr, '')
  assert.deepEqual(Object.keys(JSON.parse(packed.stdout)).sort(), ['digest', 'outFile'])
  assert.equal(packed.stdout.trim().split('\n').length, 1)
  assert(!packed.stdout.includes(f.pem)); assert(!packed.stderr.includes(f.pem))
  const original = fs.open.bind(fs)
  let keyReads = 0
  const patch = mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    if (String(args[0]) === f.options.privateKeyFile) keyReads++
    return original(...args)
  })
  try { await import(new URL('../../scripts/pack-app-release.ts?import-only', import.meta.url).href) } finally { patch.mock.restore() }
  assert.equal(keyReads, 0)
})

test('unknown, duplicate, missing and identity-override flags fail before a key is read', async (t) => {
  const f = await fixture(t)
  await fs.unlink(f.options.privateKeyFile)
  for (const args of [[], f.args.slice(0, -2), [...f.args, '--force'], [...f.args, '--publisher', 'other'], [...f.args, '--app-id', 'other'], [...f.args, 'positional']]) {
    await assert.rejects(run(process.execPath, [...runner, script, ...args], { cwd: f.root, timeout: 10_000 }), (error: Error & { code?: number; stdout?: string; stderr?: string }) => {
      assert.equal(error.code, 1); assert.equal(error.stdout, '')
      assert.match(error.stderr ?? '', /exactly once/)
      return true
    })
  }
  await assert.rejects(packAppRelease({ ...f.options, publisherId: '../publisher' }), /publisherId/)
  await assert.rejects(packAppRelease({ ...f.options, keyId: 'bad key' }), /keyId/)
  await assert.rejects(packAppRelease({ ...f.options, appId: 'spoofed' } as PackAppReleaseOptions), /unknown/)
})

test('existing files, dangling symlinks, directories and source/output aliases are rejected', async (t) => {
  const f = await fixture(t)
  await fs.writeFile(f.options.outFile, 'keep me')
  await assert.rejects(packAppRelease(f.options), /already exists/)
  assert.equal(await fs.readFile(f.options.outFile, 'utf8'), 'keep me')
  await fs.unlink(f.options.outFile)
  const target = join(f.root, 'absent.json')
  await fs.symlink(target, f.options.outFile)
  await assert.rejects(packAppRelease(f.options), /already exists/)
  assert.equal(await fs.readlink(f.options.outFile), target)
  await fs.unlink(f.options.outFile); await fs.mkdir(f.options.outFile)
  await assert.rejects(packAppRelease(f.options), /already exists/)
  await assert.rejects(packAppRelease({ ...f.options, outFile: join(f.options.bundleDir, 'release.json') }), /overlap/)
  const alias = join(f.root, 'source-alias'); await fs.symlink(f.options.bundleDir, alias)
  await assert.rejects(packAppRelease({ ...f.options, outFile: join(alias, 'release.json') }), /overlap/)
})

test('exclusive publication never overwrites an output raced in after preflight', async (t) => {
  const f = await fixture(t)
  const original = fs.link.bind(fs)
  let raced = false
  const patch = mock.method(fs, 'link', async (...args: Parameters<typeof fs.link>) => {
    if (String(args[1]) === f.options.outFile) { raced = true; await fs.writeFile(f.options.outFile, 'racing owner') }
    return original(...args)
  })
  try { await assert.rejects(packAppRelease(f.options), /already exists/) } finally { patch.mock.restore() }
  assert(raced)
  assert.equal(await fs.readFile(f.options.outFile, 'utf8'), 'racing owner')
  assert(!(await fs.readdir(f.root)).some(name => name.startsWith('.pack-app-release-')))
})

test('private keys cannot enter a snapshot through the source path, symlink or hard link', async (t) => {
  const f = await fixture(t)
  const keyInBundle = join(f.options.bundleDir, 'secret.pem')
  await fs.rename(f.options.privateKeyFile, keyInBundle)
  await assert.rejects(packAppRelease({ ...f.options, privateKeyFile: keyInBundle }), /outside/)
  await fs.rename(keyInBundle, f.options.privateKeyFile)
  const keyAlias = join(f.root, 'key-alias'); await fs.symlink(f.options.privateKeyFile, keyAlias)
  await assert.rejects(packAppRelease({ ...f.options, privateKeyFile: keyAlias }), /regular file/)
  await fs.link(f.options.privateKeyFile, keyInBundle)
  await assert.rejects(packAppRelease(f.options), /hard links/)
  await assert.rejects(fs.lstat(f.options.outFile), { code: 'ENOENT' })
})

test('non-Ed25519, public, malformed, oversized and nonprivate key files fail without disclosure', async (t) => {
  const f = await fixture(t)
  const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  for (const key of [ec.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), f.keys['key-1'].publicKeyPem, 'NOT-A-KEY-SECRET', 'x'.repeat(8193)]) {
    await fs.writeFile(f.options.privateKeyFile, key)
    await assert.rejects(packAppRelease(f.options), (error: Error) => {
      assert(!error.message.includes(key)); assert.match(error.message, /Ed25519|size/)
      assert.equal(error.cause, undefined)
      return true
    })
  }
  await fs.writeFile(f.options.privateKeyFile, f.pem); await fs.chmod(f.options.privateKeyFile, 0o644)
  await assert.rejects(packAppRelease(f.options), /owner-private/)
  await assert.rejects(fs.lstat(f.options.outFile), { code: 'ENOENT' })
})

test('snapshot stores are removed after success and after key/validation failures', async (t) => {
  const f = await fixture(t)
  const original = fs.mkdtemp.bind(fs)
  const created: string[] = []
  const patch = mock.method(fs, 'mkdtemp', async (...args: Parameters<typeof fs.mkdtemp>) => {
    const path = await original(...args)
    created.push(String(path))
    return path
  })
  try {
    await packAppRelease(f.options)
    await fs.unlink(f.options.outFile)
    await fs.writeFile(f.options.privateKeyFile, 'invalid key')
    await assert.rejects(packAppRelease(f.options), /Ed25519/)
    await fs.writeFile(f.options.privateKeyFile, f.pem)
    await fs.writeFile(join(f.options.bundleDir, 'radius-app.json'), '{}')
    await assert.rejects(packAppRelease(f.options))
  } finally { patch.mock.restore() }
  assert.equal(created.length, 3)
  for (const path of created) await assert.rejects(fs.lstat(path), { code: 'ENOENT' })
})

test('self-verification rejects snapshot identity mismatches before publication', async (t) => {
  const f = await fixture(t)
  const original = AppBundleStore.prototype.stageLocal
  for (const field of ['id', 'version', 'apiVersion'] as const) {
    const patch = mock.method(AppBundleStore.prototype, 'stageLocal', async function (this: AppBundleStore, path: string) {
      const bundle = await original.call(this, path)
      return { ...bundle, manifest: { ...bundle.manifest, [field]: 'mismatched' } }
    })
    try { await assert.rejects(packAppRelease(f.options)) } finally { patch.mock.restore() }
    await assert.rejects(fs.lstat(f.options.outFile), { code: 'ENOENT' })
  }
})

test('consumer verification rejects publisher/key and signed manifest identity mismatches', async (t) => {
  const f = await fixture(t); await packAppRelease(f.options)
  const envelope = JSON.parse(await fs.readFile(f.options.outFile, 'utf8'))
  assert.throws(() => verifyAppCatalogRelease(envelope, { 'key-1': { ...f.keys['key-1'], publisherId: 'another-publisher' } }), /publisher/)
  assert.throws(() => verifyAppCatalogRelease({ ...envelope, keyId: 'untrusted' }, f.keys), /Untrusted/)
  for (const [field, value] of [['appId', 'dev.radius.wrong'], ['version', '2.0.0'], ['apiVersion', 'radius.apps/2'], ['digest', '0'.repeat(64)]]) {
    const payload = { ...envelope.payload, [field]: value }
    const signature = sign(null, Buffer.from(canonicalAppJson(payload)), f.privateKey).toString('base64')
    assert.throws(() => verifyAppCatalogRelease({ ...envelope, payload, signature }, f.keys))
  }
})
