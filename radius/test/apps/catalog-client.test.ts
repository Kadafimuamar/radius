import assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import { generateKeyPairSync, sign } from 'node:crypto'
import { test } from 'node:test'
import { fetchAppCatalog, fetchAppCatalogRelease, fetchAppCatalogRevocations, APP_CATALOG_LIMITS } from '../../src/main/features/apps/catalog-client'
import { appRevocationSigningMessage, verifyAppRevocation } from '../../src/main/features/apps/revocation'
import { appBundleDigest, verifyAppCatalogRelease } from '../../src/main/features/apps/release-verification'
import { canonicalAppJson, parseAppManifest } from '../../src/shared/apps/manifest'

const manifest = parseAppManifest({ schemaVersion: 2, apiVersion: 'radius.apps/1', id: 'dev.radius.catalog-test', name: 'Catalog test', version: '1.0.0', instances: { mode: 'none', stateSchemaVersion: 1 }, provides: { views: { main: { title: 'Main', entry: 'index.html', placement: 'tab' } } } })
const files = { 'radius-app.json': Buffer.from(JSON.stringify(manifest)).toString('base64'), 'index.html': Buffer.from('<!doctype html><p>Test</p>').toString('base64') }
const digest = appBundleDigest(files)
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const payload = { appId: manifest.id, version: manifest.version, apiVersion: manifest.apiVersion, publisherId: 'radius-test', digest, files }
const envelope = { schemaVersion: 1, keyId: 'test-key', payload, signature: sign(null, Buffer.from(canonicalAppJson(payload)), privateKey).toString('base64') }
const summary = { appId: manifest.id, version: manifest.version, apiVersion: manifest.apiVersion, publisherId: 'radius-test', digest, manifest, releaseUrl: `/api/radius-apps/releases/${digest}` }
const catalog = { schemaVersion: 1, releases: [summary] }

async function host(handler: (path: string, response: ServerResponse) => void, run: (endpoint: string, paths: string[]) => Promise<void>) {
  const paths: string[] = []
  const server = createServer((request, response) => { paths.push(request.url!); handler(request.url!, response) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  try { await run(`http://127.0.0.1:${address.port}/api/radius-apps`, paths) }
  finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
}
const json = (response: ServerResponse, value: unknown) => { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(value)) }

test('catalog client requires host-configured HTTPS or explicit loopback development opt-in', async () => {
  await assert.rejects(fetchAppCatalog({}), { code: 'CAPABILITY_UNAVAILABLE' })
  for (const endpoint of ['http://example.com/api/radius-apps', 'file:///tmp/catalog', 'https://user:password@example.com/api', 'https://example.com/api?q=path', 'https://example.com/api#fragment']) {
    await assert.rejects(fetchAppCatalog({ endpoint, allowLoopbackHttp: true }), { code: 'INVALID_ARGUMENT' })
  }
  await host((_path, response) => json(response, catalog), async (endpoint, paths) => {
    await assert.rejects(fetchAppCatalog({ endpoint }), { code: 'INVALID_ARGUMENT' })
    assert.equal(paths.length, 0)
    const result = await fetchAppCatalog({ endpoint, allowLoopbackHttp: true })
    assert.equal(result.releases[0].releaseUrl, `${endpoint}/releases/${digest}`)
  })
})

test('release download is digest-bound and does not establish signing-key trust', async () => {
  await host((_path, response) => json(response, envelope), async (endpoint, paths) => {
    const result = await fetchAppCatalogRelease({ endpoint, allowLoopbackHttp: true }, digest)
    assert.deepEqual(result, envelope)
    assert.deepEqual(paths, [`/api/radius-apps/releases/${digest}`])
    assert.throws(() => verifyAppCatalogRelease(result, {}), { code: 'PERMISSION_DENIED' })
    assert.equal(verifyAppCatalogRelease(result, { 'test-key': { publisherId: 'radius-test', publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString() } }).digest, digest)
    await assert.rejects(fetchAppCatalogRelease({ endpoint, allowLoopbackHttp: true }, '../secret'), { code: 'INVALID_ARGUMENT' })
    assert.equal(paths.length, 1)
  })
})

test('no redirect is followed, even to the configured origin', async () => {
  await host((_path, response) => { response.writeHead(302, { Location: '/destination' }); response.end() }, async (endpoint, paths) => {
    await assert.rejects(fetchAppCatalog({ endpoint, allowLoopbackHttp: true }), { code: 'CAPABILITY_UNAVAILABLE' })
    assert.deepEqual(paths, ['/api/radius-apps'])
  })
})

test('summary URLs, schema extensions, IDs and duplicate digests are rejected', async () => {
  for (const value of [
    { ...catalog, keys: { malicious: 'public key' } },
    { schemaVersion: 1, releases: [summary, summary] },
    ...['https://other.example/release', '/other/path', `/api/radius-apps/releases/${digest}?token=secret`, `//elsewhere.invalid/${digest}`].map(releaseUrl => ({ schemaVersion: 1, releases: [{ ...summary, releaseUrl }] })),
    { schemaVersion: 1, releases: [{ ...summary, publisherId: '../publisher' }] },
    { schemaVersion: 1, releases: [{ ...summary, appId: 'different.app' }] },
  ]) await host((_path, response) => json(response, value), async endpoint => {
    await assert.rejects(fetchAppCatalog({ endpoint, allowLoopbackHttp: true }), { code: 'INVALID_ARGUMENT' })
  })
})

test('downloads enforce declared and streamed byte limits, MIME and UTF-8', async () => {
  for (const responseKind of ['declared', 'streamed', 'mime', 'utf8']) {
    await host((_path, response) => {
      response.setHeader('Content-Type', responseKind === 'mime' ? 'text/html' : 'application/json')
      if (responseKind === 'declared') { response.setHeader('Content-Length', String(APP_CATALOG_LIMITS.summariesBytes + 1)); response.end('{}') }
      else if (responseKind === 'streamed') { response.write(' '.repeat(APP_CATALOG_LIMITS.summariesBytes)); response.end('{}') }
      else if (responseKind === 'utf8') response.end(Buffer.from([0xff, 0xfe]))
      else response.end('{}')
    }, async endpoint => {
      await assert.rejects(fetchAppCatalog({ endpoint, allowLoopbackHttp: true }), { code: responseKind === 'mime' ? 'INVALID_ARGUMENT' : responseKind === 'utf8' ? 'CAPABILITY_UNAVAILABLE' : 'LIMIT_EXCEEDED' })
    })
  }
  await host((_path, response) => { response.setHeader('Content-Type', 'application/json'); response.setHeader('Content-Length', String(APP_CATALOG_LIMITS.releaseBytes + 1)); response.end('{}') }, async endpoint => {
    await assert.rejects(fetchAppCatalogRelease({ endpoint, allowLoopbackHttp: true }, digest), { code: 'LIMIT_EXCEEDED' })
  })
})

test('invalid envelopes cannot inject trust roots or substitute requested bytes', async () => {
  for (const value of [
    { ...envelope, publicKey: publicKey.export({ format: 'pem', type: 'spki' }) },
    { ...envelope, payload: { ...payload, digest: 'a'.repeat(64) } },
    { ...envelope, payload: { ...payload, files: { ...files, 'index.html': Buffer.from('Changed').toString('base64') } } },
    { ...envelope, signature: Buffer.alloc(65).toString('base64') },
  ]) await host((_path, response) => json(response, value), async endpoint => {
    await assert.rejects(fetchAppCatalogRelease({ endpoint, allowLoopbackHttp: true }, digest))
  })
})

test('caller cancellation aborts an incomplete streamed response', async () => {
  const controller = new AbortController()
  await host((_path, response) => { response.setHeader('Content-Type', 'application/json'); response.write('{'); setTimeout(() => controller.abort(), 20) }, async endpoint => {
    await assert.rejects(fetchAppCatalog({ endpoint, allowLoopbackHttp: true, signal: controller.signal }), { code: 'CANCELLED' })
  })
})

test('revocation fetch is separate, bounded and never establishes signer authority', async () => {
  const payload = { publisherId: 'radius-test', appId: manifest.id, digest, revokedAt: '2026-11-16T12:00:00.000Z', reason: 'Security issue' }
  const revocation = { schemaVersion: 1, keyId: 'test-key', payload, signature: sign(null, appRevocationSigningMessage(payload), privateKey).toString('base64') }
  await host((_path, response) => json(response, { schemaVersion: 1, revocations: [revocation] }), async (endpoint, paths) => {
    const result = await fetchAppCatalogRevocations({ endpoint, allowLoopbackHttp: true })
    assert.deepEqual(result, { schemaVersion: 1, revocations: [revocation] })
    assert.deepEqual(paths, ['/api/radius-apps/revocations'])
    assert.throws(() => verifyAppRevocation(result.revocations[0], {}), { code: 'PERMISSION_DENIED' })
    assert.deepEqual(verifyAppRevocation(result.revocations[0], { 'test-key': { publisherId: 'radius-test', publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString() } }), payload)
  })
  for (const value of [{ schemaVersion: 2, revocations: [] }, { schemaVersion: 1, revocations: Array(257).fill(revocation) }, { schemaVersion: 1, revocations: [], keys: {} }, { schemaVersion: 1, revocations: [{ ...revocation, payload: { ...payload, digest: '../bad' } }] }]) {
    await host((_path, response) => json(response, value), async endpoint => {
      await assert.rejects(fetchAppCatalogRevocations({ endpoint, allowLoopbackHttp: true }), { code: 'INVALID_ARGUMENT' })
    })
  }
  await host((_path, response) => { response.setHeader('Content-Type', 'application/json'); response.write(' '.repeat(APP_CATALOG_LIMITS.revocationsBytes)); response.end('{}') }, async endpoint => {
    await assert.rejects(fetchAppCatalogRevocations({ endpoint, allowLoopbackHttp: true }), { code: 'LIMIT_EXCEEDED' })
  })
})
