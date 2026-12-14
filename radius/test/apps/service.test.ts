import assert from 'node:assert/strict'
import { after, before, test, type TestContext } from 'node:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { RadiusAutomationCommand } from '@sandbox-technologies/radius-cli/protocol'
import { RadiusAppsService, readAppTrustKeys } from '../../src/main/features/apps/service'
import { QuickJsAppWorkerExecutor } from '../../src/main/features/apps/worker-executor'
import type { RadiusAppRuntime } from '../../src/main/features/apps/runtime'
import type { JsonObject } from '../../src/shared/apps/contract'

let workerDirectory: string
let worker: QuickJsAppWorkerExecutor
before(async () => {
  workerDirectory = await mkdtemp(join(tmpdir(), 'radius-apps-service-worker-'))
  const { buildAppWorker } = await import(new URL('../../scripts/build-app-worker.mjs', import.meta.url).href) as { buildAppWorker(options: { rootDir: string; outDir: string }): Promise<{ outfile: string }> }
  const result = await buildAppWorker({ rootDir: fileURLToPath(new URL('../..', import.meta.url)), outDir: workerDirectory })
  worker = new QuickJsAppWorkerExecutor({ workerUrl: pathToFileURL(result.outfile) })
})
after(async () => { await rm(workerDirectory, { recursive: true, force: true }) })

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'radius-apps-service-'))
  const source = join(root, 'source')
  await mkdir(source)
  await writeFile(join(source, 'radius-app.json'), JSON.stringify({
    schemaVersion: 2, apiVersion: 'radius.apps/1', id: 'dev.service-test', name: 'Counter', version: '1.0.0',
    instances: { mode: 'multiple', stateSchemaVersion: 1 }, worker: { entry: 'worker.js' },
    requires: { state: { capability: 'storage.instance', scope: { instance: 'self' } } },
    provides: { actions: { count: { title: 'Count', contexts: ['app'], requires: ['state'],
      inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: { type: 'object', properties: { revision: { type: 'integer' } }, required: ['revision'], additionalProperties: false },
      implementation: { kind: 'handler', export: 'count' } } } },
  }))
  await writeFile(join(source, 'worker.js'), `export async function count(input,context){ const state=await context.host.call('storage.read',{}); return context.host.call('storage.compareAndSet',{expectedRevision:state.revision,value:(state.value||0)+1}); }`)
  const runtimes = new Map<string, () => RadiusAppRuntime | undefined>()
  const admins = new Map<string, (operation: string, input: unknown) => Promise<unknown>>()
  const opened: string[] = []
  let profiles = ['profile-a', 'profile-b']
  const service = new RadiusAppsService({ root: join(root, 'runtime'), profiles: () => profiles, defaultProfileId: 'profile-a', worker,
    createHost(profile, runtime, admin) { runtimes.set(profile, runtime); admins.set(profile, admin); return { openManagement: async () => { opened.push(profile); return { viewId: 'management' } }, dispose: async () => {} } },
  })
  await service.start()
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }) })
  const call = (operation: string, input: JsonObject = {}, profileId?: string, access: 'agent' | 'user' = 'user') => service.command(access, { resource: 'apps', verb: 'call', options: { operation, input, ...(profileId ? { profileId } : {}) } })
  return { root, source, service, runtimes, admins, opened, call, removeProfile: () => { profiles = ['profile-b'] } }
}

test('real bundled worker shares profile state through CLI and trusted management callers', async t => {
  const f = await fixture(t)
  const reviewed = await f.call('apps.review', { path: f.source }) as JsonObject
  const installation = await f.call('apps.install', { path: f.source, expectedDigest: reviewed.digest, grants: ['state'] }) as JsonObject
  const instance = await f.call('instances.create', { installationId: installation.id, configuration: {} }) as JsonObject
  const first = await f.call('apps.invoke', { installationId: installation.id, instanceId: instance.id, action: 'count', input: {}, idempotencyKey: 'cli' }) as JsonObject
  await f.runtimes.get('profile-a')!()!.idle()
  assert.deepEqual((await f.call('runs.get', { runId: first.id }) as JsonObject).result, { revision: 1 })
  const second = await f.admins.get('profile-a')!('apps.invoke', { installationId: installation.id, instanceId: instance.id, action: 'count', input: {}, idempotencyKey: 'ui' }) as JsonObject
  await f.runtimes.get('profile-a')!()!.idle()
  assert.deepEqual((await f.call('runs.get', { runId: second.id }) as JsonObject).result, { revision: 2 })
  assert.equal(worker.activeWorkerCount, 0)
})

test('explicit profiles never share installations or fall back to a focused profile', async t => {
  const f = await fixture(t)
  const installed = await f.call('apps.install', { path: f.source, grants: ['state'] }) as JsonObject
  assert.deepEqual(await f.call('apps.list', {}, 'profile-b'), [])
  await assert.rejects(f.call('apps.describe', { installationId: installed.id }, 'profile-b'), { code: 'NOT_FOUND' })
  await assert.rejects(f.call('apps.list', {}, 'private-or-unknown'), { code: 'PERMISSION_DENIED' })
  await f.call('apps.manage', {}, 'profile-b'); await f.call('apps.manage')
  assert.deepEqual(f.opened, ['profile-b', 'profile-a'])
  f.removeProfile()
  await assert.rejects(f.call('apps.list'), { code: 'PERMISSION_DENIED' })
  await assert.rejects(f.runtimes.get('profile-a')!()!.dispatch({ kind: 'user', id: 'old' }, 'apps.list'), { code: 'APP_DISABLED' })
})

test('transport rejects forged roles, private native verbs, unknown options and agent management', async t => {
  const f = await fixture(t)
  for (const command of [
    { resource: 'apps', verb: 'host.openView', options: { url: 'file:///tmp/unsafe' } },
    { resource: 'apps', verb: 'call', options: { operation: 'apps.list', input: {}, role: 'user' } },
    { resource: 'apps', verb: 'call', subject: 'user', options: { operation: 'apps.list' } },
  ]) await assert.rejects(f.service.command('agent', command as RadiusAutomationCommand))
  for (const operation of ['apps.manage', 'apps.review', 'apps.installFromCatalog', 'apps.updateFromCatalog']) await assert.rejects(f.call(operation, {}, undefined, 'agent'), { code: 'PERMISSION_DENIED' })
  await assert.rejects(f.call('apps.install', { path: f.source, grants: ['state'] }, undefined, 'agent'), { code: 'PERMISSION_DENIED' })
  assert.deepEqual(f.opened, [])
})

test('catalog is unavailable without host configuration and cannot be redirected by request data', async t => {
  const f = await fixture(t)
  await assert.rejects(f.call('apps.catalog'), { code: 'CAPABILITY_UNAVAILABLE' })
  await assert.rejects(f.call('apps.catalog', { endpoint: 'https://attacker.invalid' }), { code: 'INVALID_ARGUMENT' })
})

test('trust roots are publisher-bound public keys only and never silently loaded from catalog data', async t => {
  const f = await fixture(t)
  assert.deepEqual(await readAppTrustKeys(), {})
  const path = join(f.root, 'trust.json')
  await writeFile(path, JSON.stringify({ key: { publisherId: 'publisher', publicKeyPem: '-----BEGIN PRIVATE KEY-----\nno' } }))
  await assert.rejects(readAppTrustKeys(path), { code: 'INVALID_ARGUMENT' })
  await writeFile(path, JSON.stringify({ key: { publisherId: 'publisher', publicKeyPem: '-----BEGIN PUBLIC KEY-----\nfixture', extra: true } }))
  await assert.rejects(readAppTrustKeys(path), { code: 'INVALID_ARGUMENT' })
})
