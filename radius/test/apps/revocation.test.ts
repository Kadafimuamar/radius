import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { appRevocationSigningMessage, parseAppRevocation, verifyAppRevocation, type AppReleaseRevocation } from '../../src/main/features/apps/revocation'
import { appBundleDigest } from '../../src/main/features/apps/release-verification'
import { RadiusAppRuntime } from '../../src/main/features/apps/runtime'
import { canonicalAppJson } from '../../src/shared/apps/manifest'
import type { AppWorkerExecutor, JsonObject } from '../../src/shared/apps/contract'

const user = { kind: 'user' as const, id: 'human' }
const empty = { type: 'object', additionalProperties: false }
function release(publisherId = 'publisher') {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const keys = { key1: { publisherId, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() } }
  const manifest = { schemaVersion: 2, apiVersion: 'radius.apps/1', id: 'dev.revocation', name: 'Revocable', version: '1.0.0', instances: { mode: 'none', stateSchemaVersion: 1 }, worker: { entry: 'worker.js' }, provides: { actions: { run: { title: 'Run', contexts: ['app'], inputSchema: empty, outputSchema: empty, requires: [], implementation: { kind: 'handler', export: 'run' } } }, triggers: { daily: { kind: 'schedule', action: 'run', input: {}, suggested: { localTime: '08:00' } } } } }
  const files = { 'radius-app.json': Buffer.from(JSON.stringify(manifest)).toString('base64'), 'worker.js': Buffer.from('export function run(){return{}}').toString('base64') }
  const payload = { appId: manifest.id, version: manifest.version, apiVersion: 'radius.apps/1', publisherId, files, digest: appBundleDigest(files) }
  const signed = { schemaVersion: 1, keyId: 'key1', payload, signature: sign(null, Buffer.from(canonicalAppJson(payload)), privateKey).toString('base64') }
  const revoked: AppReleaseRevocation = { publisherId, appId: manifest.id, digest: payload.digest, revokedAt: '2026-11-16T12:00:00.000Z', reason: 'Security withdrawal' }
  const revocation = { schemaVersion: 1, keyId: 'key1', payload: revoked, signature: sign(null, appRevocationSigningMessage(revoked), privateKey).toString('base64') }
  return { keys, signed, revocation, manifest, files, privateKey }
}
async function fixture(t: TestContext, worker: AppWorkerExecutor = { execute: async () => ({}) }, publisher?: string) {
  const root = await mkdtemp(join(tmpdir(), 'radius-app-revocation-')); const f = release(publisher)
  const revokedViews: string[] = []
  const runtime = await RadiusAppRuntime.create({ root, worker, trustKeys: f.keys, host: { revokeViews: id => { revokedViews.push(id) } } })
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }) })
  return { ...f, root, runtime, revokedViews }
}

test('revocation signatures bind publisher/app/digest/reason/time and are domain separated from releases', () => {
  const f = release()
  assert.deepEqual(verifyAppRevocation(f.revocation, f.keys), f.revocation.payload)
  for (const field of ['publisherId', 'appId', 'digest', 'revokedAt', 'reason']) {
    const payload = { ...f.revocation.payload, [field]: field === 'digest' ? 'f'.repeat(64) : field === 'revokedAt' ? '2026-11-16T13:00:00.000Z' : 'other' }
    assert.throws(() => verifyAppRevocation({ ...f.revocation, payload }, f.keys))
  }
  assert.throws(() => verifyAppRevocation({ ...f.revocation, signature: sign(null, Buffer.from(canonicalAppJson(f.revocation.payload)), f.privateKey).toString('base64') }, f.keys), { code: 'PERMISSION_DENIED' })
  assert.throws(() => verifyAppRevocation(f.revocation, {}), { code: 'PERMISSION_DENIED' })
  assert.throws(() => verifyAppRevocation(f.revocation, { key1: { ...f.keys.key1, publisherId: 'someone-else' } }), { code: 'PERMISSION_DENIED' })
  assert.throws(() => parseAppRevocation({ ...f.revocation, publicKey: f.keys.key1.publicKeyPem }))
})

test('authenticated revocation disables a running installation and jobs, revokes views, and survives restart', async t => {
  let entered!: () => void
  const ready = new Promise<void>(resolve => { entered = resolve })
  const worker: AppWorkerExecutor = { execute: async (_input, _call, signal) => { entered(); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) } }
  const f = await fixture(t, worker)
  const installation = await f.runtime.dispatch(user, 'apps.install', { release: f.signed, grants: [] }) as JsonObject
  await f.runtime.dispatch(user, 'triggers.configure', { installationId: installation.id, trigger: 'daily', enabled: true, timeZone: 'UTC' })
  const run = await f.runtime.dispatch(user, 'apps.invoke', { installationId: installation.id, action: 'run', input: {}, idempotencyKey: 'running' }) as JsonObject
  await ready
  const result = await f.runtime.dispatch(user, 'apps.applyRevocation', { revocation: f.revocation }) as JsonObject
  assert.deepEqual(result.affected, [installation.id]); assert.deepEqual(f.revokedViews, [installation.id])
  const description = await f.runtime.dispatch(user, 'apps.describe', { installationId: installation.id }) as JsonObject
  assert.equal((description.installation as JsonObject).enabled, false)
  assert.equal((description.installation as JsonObject).epoch, 2)
  assert.equal((await f.runtime.dispatch(user, 'runs.get', { runId: run.id }) as JsonObject).status, 'cancelled')
  assert.equal((await f.runtime.dispatch(user, 'triggers.list', { installationId: installation.id }) as JsonObject[])[0].enabled, false)
  await assert.rejects(f.runtime.dispatch(user, 'apps.enable', { installationId: installation.id }), { code: 'PERMISSION_DENIED' })
  await f.runtime.close()
  const reopened = await RadiusAppRuntime.create({ root: f.root, worker, trustKeys: f.keys }); t.after(() => reopened.close())
  await reopened.dispatch(user, 'apps.remove', { installationId: installation.id })
  await assert.rejects(reopened.dispatch(user, 'apps.install', { release: f.signed, grants: [] }), { code: 'PERMISSION_DENIED' })
})

test('revocations received before installation block the withdrawn release', async t => {
  const f = await fixture(t)
  await f.runtime.dispatch(user, 'apps.applyRevocation', { revocation: f.revocation })
  await assert.rejects(f.runtime.dispatch(user, 'apps.install', { release: f.signed }), { code: 'PERMISSION_DENIED' })
  assert.deepEqual(await f.runtime.dispatch(user, 'apps.list'), [])
  await assert.rejects(f.runtime.dispatch({ kind: 'agent', id: 'agent' }, 'apps.applyRevocation', { revocation: f.revocation }), { code: 'PERMISSION_DENIED' })
})

test('a catalog publisher named local cannot collide with or revoke personal app identity', async t => {
  const f = await fixture(t, undefined, 'local')
  const source = join(f.root, 'source'); await mkdir(source)
  for (const [path, bytes] of Object.entries(f.files)) await writeFile(join(source, path), Buffer.from(bytes, 'base64'))
  // Local and catalog packages claim the same app name but are distinct releases.
  // The snapshot store separately rejects reclassifying identical bytes' provenance.
  await writeFile(join(source, 'worker.js'), 'export function run(){return{}} // personal variant')
  const local = await f.runtime.dispatch(user, 'apps.install', { path: source }) as JsonObject
  const catalog = await f.runtime.dispatch(user, 'apps.install', { release: f.signed }) as JsonObject
  assert.equal(local.appId, 'local:dev.revocation'); assert.equal(catalog.appId, 'catalog:local:dev.revocation')
  await f.runtime.dispatch(user, 'apps.applyRevocation', { revocation: f.revocation })
  const own = await f.runtime.dispatch(user, 'apps.describe', { installationId: local.id }) as JsonObject
  assert.equal((own.installation as JsonObject).enabled, true)
})
