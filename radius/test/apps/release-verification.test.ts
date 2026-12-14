import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { test } from 'node:test'
import { canonicalAppJson } from '../../src/shared/apps/manifest'
import { APP_LIMITS } from '../../src/shared/apps/contract'
import { appBundleDigest, decodeAppBase64, validateAppBundleFiles, verifyAppCatalogRelease } from '../../src/main/features/apps/release-verification'

function files(): Record<string, string> {
  const m = { schemaVersion: 2, apiVersion: 'radius.apps/1', id: 'dev.radius.catalog', name: 'Catalog', version: '1.0.0', instances: { mode: 'none', stateSchemaVersion: 1 }, provides: { views: { main: { title: 'Catalog', entry: 'index.html', placement: 'tab' } } } }
  return { 'radius-app.json': Buffer.from(JSON.stringify(m)).toString('base64'), 'index.html': Buffer.from('<h1>Catalog</h1>').toString('base64') }
}
function fixture() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const keys = { key1: { publisherId: 'publisher', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() } }
  const payload = { appId: 'dev.radius.catalog', version: '1.0.0', apiVersion: 'radius.apps/1', publisherId: 'publisher', files: files(), digest: '' }
  payload.digest = appBundleDigest(payload.files)
  const envelope = { schemaVersion: 1, keyId: 'key1', payload, signature: sign(null, Buffer.from(canonicalAppJson(payload)), privateKey).toString('base64') }
  const resign = () => { envelope.signature = sign(null, Buffer.from(canonicalAppJson(envelope.payload)), privateKey).toString('base64') }
  return { keys, envelope, resign }
}

test('real Ed25519 signature authenticates full snapshot and publisher-bound host key', () => {
  const f = fixture(); const bundle = verifyAppCatalogRelease(f.envelope, f.keys)
  assert.equal(bundle.digest, f.envelope.payload.digest)
  assert.deepEqual(bundle.source, { kind: 'catalog', publisherId: 'publisher', keyId: 'key1' })
  assert.equal(appBundleDigest(f.envelope.payload.files), createHash('sha256').update(canonicalAppJson(f.envelope.payload.files)).digest('hex'))
  assert(Object.isFrozen(bundle.files)); assert(Object.isFrozen(bundle.manifest.provides.views))
  assert.throws(() => { bundle.files['index.html'] = '' }, TypeError)
  const reordered = { ...f.envelope, payload: Object.fromEntries(Object.entries(f.envelope.payload).reverse()) }
  assert.equal(verifyAppCatalogRelease(reordered, f.keys).digest, bundle.digest)
})

for (const field of ['appId', 'version', 'apiVersion', 'publisherId', 'digest', 'files'] as const) test(`signature binds ${field}`, () => {
  const f = fixture()
  if (field === 'files') f.envelope.payload.files['extra.txt'] = Buffer.from('new').toString('base64')
  else f.envelope.payload[field] = field === 'digest' ? '0'.repeat(64) : 'changed'
  assert.throws(() => verifyAppCatalogRelease(f.envelope, f.keys))
})

test('signature cannot substitute an embedded/untrusted key or another publisher', () => {
  const f = fixture(); const other = fixture()
  assert.throws(() => verifyAppCatalogRelease(f.envelope, {}), /Untrusted/)
  assert.throws(() => verifyAppCatalogRelease({ ...f.envelope, publicKey: f.keys.key1.publicKeyPem }, {}))
  assert.throws(() => verifyAppCatalogRelease(f.envelope, other.keys), /signature/)
  assert.throws(() => verifyAppCatalogRelease(f.envelope, { key1: { ...f.keys.key1, publisherId: 'other' } }), /publisher/)
  assert.throws(() => verifyAppCatalogRelease({ ...f.envelope, keyId: 'constructor' }, {}))
  assert.throws(() => verifyAppCatalogRelease({ ...f.envelope, signature: '' }, f.keys))
  assert.throws(() => verifyAppCatalogRelease({ ...f.envelope, signature: f.envelope.signature.slice(0, -2) }, f.keys))
  assert.throws(() => verifyAppCatalogRelease({ ...f.envelope, url: 'https://evil/package' }, f.keys))
})

test('even a valid signature cannot lie about manifest identity, compatibility or digest', () => {
  for (const changes of [{ appId: 'dev.radius.other' }, { version: '2.0.0' }, { apiVersion: 'radius.apps/2' }, { digest: '0'.repeat(64) }]) {
    const f = fixture(); Object.assign(f.envelope.payload, changes); f.resign()
    assert.throws(() => verifyAppCatalogRelease(f.envelope, f.keys))
  }
  const f = fixture(); const m = JSON.parse(Buffer.from(f.envelope.payload.files['radius-app.json'], 'base64').toString())
  m.requires = { bad: { capability: 'tabs.read', scope: { target: '*', fields: ['content'] } } }
  f.envelope.payload.files['radius-app.json'] = Buffer.from(JSON.stringify(m)).toString('base64')
  f.envelope.payload.digest = appBundleDigest(f.envelope.payload.files); f.resign()
  assert.throws(() => verifyAppCatalogRelease(f.envelope, f.keys), /target/)
})

test('non-Ed25519 key is rejected rather than negotiated by attacker', () => {
  const f = fixture(); const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  f.keys.key1.publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  assert.throws(() => verifyAppCatalogRelease(f.envelope, f.keys), /signing key/)
})

test('file map validation rejects traversal, prefix/case collisions, encodings and missing entries', () => {
  for (const extra of [{ '../evil': '' }, { 'Index.html': '' }, { ui: '', 'ui/page': '' }, { 'UI/a': '', 'ui/b': '' }, { 'a\\b': '' }, { 'núl': '' }]) assert.throws(() => validateAppBundleFiles({ ...files(), ...extra }))
  for (const encoded of ['a', 'AA', 'AA===', 'AB==', 'YQ==\n', '-_==', 'é===']) assert.throws(() => decodeAppBase64(encoded, 128))
  assert.equal(decodeAppBase64('', 10).length, 0)
  const absent = files(); delete absent['index.html']; assert.throws(() => validateAppBundleFiles(absent), /Missing bundle entry/)
  const utf8 = files(); utf8['index.html'] = Buffer.from([0xff, 0xfe]).toString('base64'); assert.throws(() => validateAppBundleFiles(utf8), /UTF-8/)
  const dup = files(); dup['radius-app.json'] = Buffer.from('{"schemaVersion":2,"schemaVersion":2}').toString('base64'); assert.throws(() => validateAppBundleFiles(dup), /Duplicate/)
  const entries = files(); for (let i = 0; i < 256; i++) entries[`file${i}`] = ''; assert.throws(() => validateAppBundleFiles(entries), /file count/)
})

test('base64 size bounds apply to expanded bytes, including a boundary-sized binary asset', () => {
  const bytes = Buffer.alloc(APP_LIMITS.bundleFileBytes, 0xa5)
  const encoded = bytes.toString('base64')
  assert.equal(decodeAppBase64(encoded, APP_LIMITS.bundleFileBytes).length, APP_LIMITS.bundleFileBytes)
  const boundary = { ...files(), 'asset.bin': encoded }
  assert.equal(validateAppBundleFiles(boundary).files['asset.bin'], encoded)
  assert.throws(() => decodeAppBase64(Buffer.alloc(APP_LIMITS.bundleFileBytes + 1).toString('base64'), APP_LIMITS.bundleFileBytes), /limit/)
  // Each asset is individually legal; together with the manifest/HTML these
  // exceed the total expanded limit. Encoded size must not obscure that fact.
  assert.throws(() => validateAppBundleFiles({ ...boundary, 'second.bin': encoded }), /Expanded bundle/)
})
