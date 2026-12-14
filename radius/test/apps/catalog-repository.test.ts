import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { RadiusAppRuntime } from '../../src/main/features/apps/runtime'
import { QuickJsAppWorkerExecutor } from '../../src/main/features/apps/worker-executor'
import { canonicalAppJson } from '../../src/shared/apps/manifest'
import { validateAppBundleFiles } from '../../src/main/features/apps/release-verification'
import { appRevocationSigningMessage } from '../../src/main/features/apps/revocation'
import type { AppPrincipal, JsonObject } from '../../src/shared/apps/contract'

const repository = process.env.RADIUS_APPS_REPOSITORY

// This is a host-owned integration lane, not a dependency of the public apps
// repository. It executes the actual QuickJS worker and durable ledger, while
// deliberately making no Electron, display, browser-profile or provider calls.
test('standalone Reading Queue bundle installs, runs, persists, updates and revokes in the real host', { skip: !repository }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'radius-apps-repository-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { snapshotBundle } = await import(pathToFileURL(join(resolve(repository!), 'tooling/bundle.mjs')).href) as { snapshotBundle(path: string): Promise<{ files: Record<string, string>; digest: string }> }
  const snapshot = await snapshotBundle(join(resolve(repository!), 'dist/apps/reading-queue'))
  const source = await snapshotBundle(join(resolve(repository!), 'apps/reading-queue/bundle'))
  assert.equal(snapshot.digest, source.digest, 'built bundle must match reviewed source bytes')
  const publicSdk = await import(pathToFileURL(join(resolve(repository!), 'vendor/apps-sdk/release.js')).href)
  assert.equal(publicSdk.validateAppBundleFiles(snapshot.files).digest, validateAppBundleFiles(snapshot.files).digest)
  const { buildAppWorker } = await import(new URL('../../scripts/build-app-worker.mjs', import.meta.url).href)
  const built = await buildAppWorker({ rootDir: fileURLToPath(new URL('../..', import.meta.url)), outDir: join(root, 'worker') })
  const worker = new QuickJsAppWorkerExecutor({ workerUrl: pathToFileURL(built.outfile) })
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const trustKeys = { test: { publisherId: 'test.catalog', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() } }
  const envelope = (files: Record<string, string>) => {
    const bundle = validateAppBundleFiles(files)
    const payload = { appId: bundle.manifest.id, version: bundle.manifest.version, apiVersion: bundle.manifest.apiVersion, publisherId: 'test.catalog', digest: bundle.digest, files }
    return { schemaVersion: 1, keyId: 'test', payload, signature: sign(null, Buffer.from(canonicalAppJson(payload)), privateKey).toString('base64') }
  }
  const user: AppPrincipal = { kind: 'user', id: 'isolated-test-user' }
  const options = { root: join(root, 'profile-a'), worker, trustKeys }
  let runtime = await RadiusAppRuntime.create(options)
  t.after(() => runtime.close())
  const call = async (operation: string, input: JsonObject = {}) => runtime.dispatch(user, operation, input) as Promise<JsonObject>
  const install = await call('apps.install', { release: envelope(snapshot.files), grants: ['queueState'] })
  const instance = await call('instances.create', { installationId: install.id, configuration: { title: 'Standalone integration' } })
  const view: AppPrincipal = { kind: 'view', id: 'test-document', installationId: String(install.id), instanceId: String(instance.id), epoch: Number(install.epoch), releaseDigest: String(install.releaseDigest) }
  const request = { installationId: install.id, instanceId: instance.id, action: 'add', input: { title: 'Saved from the standalone repo', url: 'https://example.test/article' }, idempotencyKey: 'add-once' }
  const admitted = await call('apps.invoke', request)
  await runtime.idle()
  const receipt = await call('runs.get', { runId: admitted.id })
  assert.equal(receipt.status, 'succeeded'); assert.deepEqual(receipt.result, { revision: 1 })
  const listed = await runtime.dispatch(view, 'apps.invoke', { installationId: install.id, instanceId: instance.id, action: 'list', input: {}, idempotencyKey: 'view-list' }) as JsonObject
  await runtime.idle()
  assert.deepEqual((await runtime.dispatch(view, 'runs.get', { runId: listed.id }) as JsonObject).result, { revision: 1, items: [request.input] })
  assert(!Object.hasOwn(await runtime.dispatch(view, 'runs.get', { runId: listed.id }) as JsonObject, 'configuration'))
  const other = await RadiusAppRuntime.create({ ...options, root: join(root, 'profile-b') })
  try {
    assert.deepEqual(await other.dispatch(user, 'apps.list'), [])
    await assert.rejects(other.dispatch(user, 'apps.describe', { installationId: install.id }), { code: 'NOT_FOUND' })
  } finally { await other.close() }

  await runtime.close()
  runtime = await RadiusAppRuntime.create(options)
  assert.equal((await call('apps.invoke', request)).id, admitted.id, 'restart preserves idempotency')
  const reread = await call('apps.invoke', { installationId: install.id, instanceId: instance.id, action: 'list', input: {}, idempotencyKey: 'after-restart' })
  await runtime.idle()
  assert.deepEqual((await call('runs.get', { runId: reread.id })).result, { revision: 1, items: [request.input] })

  const nextFiles = { ...snapshot.files }
  const nextManifest = JSON.parse(Buffer.from(nextFiles['radius-app.json'], 'base64').toString())
  const [major, minor, patch] = nextManifest.version.split('.').map(Number)
  nextManifest.version = `${major}.${minor}.${patch + 1}`
  nextFiles['radius-app.json'] = Buffer.from(JSON.stringify(nextManifest)).toString('base64')
  const nextRelease = envelope(nextFiles)
  const updated = await call('apps.update', { installationId: install.id, release: nextRelease, expectedEpoch: install.epoch, expectedReleaseDigest: install.releaseDigest, grants: ['queueState'] })
  await assert.rejects(runtime.dispatch(view, 'runs.get', { runId: listed.id }), { code: 'PERMISSION_DENIED' })
  const newView = { ...view, epoch: Number(updated.epoch), releaseDigest: String(updated.releaseDigest) }
  await call('apps.grants', { installationId: install.id, grants: [] })
  await assert.rejects(runtime.dispatch(newView, 'apps.describe', { installationId: install.id }), { code: 'PERMISSION_DENIED' })
  await assert.rejects(call('apps.invoke', { ...request, idempotencyKey: 'after-revocation' }), { code: 'PERMISSION_DENIED' })

  const withdrawal = { publisherId: 'test.catalog', appId: nextManifest.id, digest: nextRelease.payload.digest, revokedAt: '2026-11-16T00:00:00.000Z', reason: 'Ephemeral integration withdrawal' }
  await call('apps.applyRevocation', { revocation: { schemaVersion: 1, keyId: 'test', payload: withdrawal, signature: sign(null, appRevocationSigningMessage(withdrawal), privateKey).toString('base64') } })
  await assert.rejects(call('apps.enable', { installationId: install.id }))
  await call('apps.remove', { installationId: install.id })
  await assert.rejects(call('apps.install', { release: nextRelease, grants: ['queueState'] }))
  assert.equal(worker.activeWorkerCount, 0)
  const provenance = JSON.parse(await readFile(join(resolve(repository!), 'vendor/apps-sdk/SOURCE.json'), 'utf8'))
  assert.equal(provenance.apiVersion, 'radius.apps/1')
})
