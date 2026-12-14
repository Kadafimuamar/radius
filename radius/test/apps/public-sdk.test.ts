import assert from 'node:assert/strict'
import { test, before, after } from 'node:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseAppManifest, parseAppJson, canonicalAppJson, validateAppValue } from '../../src/shared/apps/manifest'
import { validateAppBundleFiles, verifyAppCatalogRelease } from '../../src/main/features/apps/release-verification'
import { APP_GENERATION_LIMITS } from '../../src/shared/apps/contract'

const run = promisify(execFile)
const root = fileURLToPath(new URL('../../..', import.meta.url))
let temp: string
let sdk: typeof import('../../../packages/radius-app-sdk/src/index')
let releases: typeof import('../../src/main/features/apps/release-verification')
before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'radius-public-sdk-'))
  await run(process.execPath, [join(root, 'packages/radius-app-sdk/scripts/export.mjs'), '--out', join(temp, 'sdk')], { cwd: temp, timeout: 30_000 })
  sdk = await import(pathToFileURL(join(temp, 'sdk/index.js')).href)
  releases = await import(pathToFileURL(join(temp, 'sdk/release.js')).href)
})
after(async () => { await rm(temp, { recursive: true, force: true }) })

test('public package accepts the exact host manifest corpus and rejects invalid capabilities', async () => {
  for (const slug of ['reading-queue', 'focus-layout', 'morning-brief']) {
    const source = await readFile(join(root, 'examples/radius-apps-v2', slug, 'radius-app.json'), 'utf8')
    assert.deepEqual(sdk.parseAppManifest(sdk.parseAppJson(source)), parseAppManifest(parseAppJson(source)))
    const bad = JSON.parse(source)
    bad.requires = { escape: { capability: 'filesystem.all', scope: {} } }
    assert.throws(() => sdk.parseAppManifest(bad))
    assert.throws(() => parseAppManifest(bad))
  }
})

test('canonical JSON, strict parsing and value checks are shared with Radius', () => {
  for (const value of [null, { z: [1, false, '\u{1f600}'], a: { b: -0 } }, { 'é': 3, e: 2 }]) assert.equal(sdk.canonicalAppJson(value), canonicalAppJson(value))
  for (const text of ['{"x":1,"x":2}', '{"__proto__":{}}', '[1,]', '{"n":1e999}', '"\\ud800"']) {
    assert.throws(() => sdk.parseAppJson(text)); assert.throws(() => parseAppJson(text))
  }
  const schema = { type: 'object', properties: { count: { type: 'integer', minimum: 0 } }, required: ['count'], additionalProperties: false }
  sdk.validateAppValue(schema, { count: 1 }); validateAppValue(schema, { count: 1 })
  for (const value of [{ count: -1 }, { count: 1, extra: true }, { count: '1' }]) {
    assert.throws(() => sdk.validateAppValue(schema, value)); assert.throws(() => validateAppValue(schema, value))
  }
})

test('public signed release bytes are accepted by the production host verifier', async () => {
  const manifest = await readFile(join(root, 'examples/radius-apps-v2/focus-layout/radius-app.json'))
  const worker = await readFile(join(root, 'examples/radius-apps-v2/focus-layout/worker.js'))
  const files = { 'radius-app.json': manifest.toString('base64'), 'worker.js': worker.toString('base64') }
  const snapshot = releases.validateAppBundleFiles(files)
  assert.deepEqual(snapshot, validateAppBundleFiles(files))
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const payload = { appId: snapshot.manifest.id, version: snapshot.manifest.version, apiVersion: snapshot.manifest.apiVersion, publisherId: 'test.public', digest: snapshot.digest, files }
  const envelope = { schemaVersion: 1, keyId: 'test', payload, signature: sign(null, Buffer.from(sdk.canonicalAppJson(payload)), privateKey).toString('base64') }
  const keys = { test: { publisherId: 'test.public', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() } }
  assert.deepEqual(releases.verifyAppCatalogRelease(envelope, keys), verifyAppCatalogRelease(envelope, keys))
  envelope.payload.files['worker.js'] = Buffer.from('changed').toString('base64')
  assert.throws(() => releases.verifyAppCatalogRelease(envelope, keys)); assert.throws(() => verifyAppCatalogRelease(envelope, keys))
})

test('SDK has no administrative bridge, fallback host, dependencies or package hooks', async () => {
  const pkg = JSON.parse(await readFile(join(temp, 'sdk/package.json'), 'utf8'))
  assert.equal(pkg.name, '@radius/apps-sdk')
  assert.equal(pkg.license, 'MIT')
  assert.equal(await readFile(join(temp, 'sdk/LICENSE'), 'utf8'), await readFile(join(root, 'packages/radius-app-sdk/LICENSE'), 'utf8'))
  assert.equal(pkg.scripts, undefined); assert.equal(pkg.dependencies, undefined)
  assert.equal('RadiusAppRuntime' in sdk, false); assert.equal('AppBundleStore' in sdk, false)
  assert.throws(() => sdk.getRadiusApp(), { code: 'CAPABILITY_UNAVAILABLE' })
  const marker = Object.freeze({ describe() {}, invoke() {}, getRun() {}, events() {} })
  Object.assign(globalThis, { radiusApp: marker })
  try { assert.equal(sdk.getRadiusApp(), marker) } finally { delete (globalThis as { radiusApp?: unknown }).radiusApp }
  await assert.rejects(run(process.execPath, [join(root, 'packages/radius-app-sdk/scripts/export.mjs'), '--out', join(temp, 'sdk')]), /output already exists/)
})

test('SDK provenance records source hashes and verifies every generated output', async () => {
  const provenance = JSON.parse(await readFile(join(temp, 'sdk/SOURCE.json'), 'utf8'))
  assert.equal(provenance.apiVersion, 'radius.apps/1')
  const sourcePackage = JSON.parse(await readFile(join(root, 'packages/radius-app-sdk/package.json'), 'utf8'))
  const generatedPackage = JSON.parse(await readFile(join(temp, 'sdk/package.json'), 'utf8'))
  assert.equal(sourcePackage.version, '0.1.0-experimental.5')
  assert.equal(generatedPackage.version, sourcePackage.version)
  assert.equal(provenance.version, sourcePackage.version)
  assert.match(provenance.commit, /^[a-f0-9]{40}$/)
  for (const [name, hash] of Object.entries(provenance.outputs)) assert.equal(createHash('sha256').update(await readFile(join(temp, 'sdk', name))).digest('hex'), hash)
  for (const [name, hash] of Object.entries(provenance.sources)) assert.equal(createHash('sha256').update(await readFile(join(root, name))).digest('hex'), hash)
})

test('SDK lifecycle extension is optional, preserves bridge identity, and never invokes methods on access', () => {
  for (const extended of [false, true]) {
    let calls = 0
    const method = () => { calls++; return Promise.resolve(null) }
    const bridge = Object.freeze({ describe: method, invoke: method, getRun: method, events: method,
      ...(extended ? { getInstance: method, listRuns: method, cancelRun: method, listArtifacts: method,
        openArtifact: method, listTriggers: method } : {}) })
    Object.assign(globalThis, { radiusApp: bridge })
    try {
      assert.equal(sdk.getRadiusApp(), bridge)
      assert.equal(typeof sdk.getRadiusApp().getInstance, extended ? 'function' : 'undefined')
      assert.equal(calls, 0)
      assert.equal('call' in sdk.getRadiusApp(), false)
    } finally { delete (globalThis as { radiusApp?: unknown }).radiusApp }
  }
  for (const missing of ['describe', 'invoke', 'getRun', 'events']) {
    const bridge = Object.fromEntries(['describe', 'invoke', 'getRun', 'events'].map(key => [key, key === missing ? null : () => {}]))
    Object.assign(globalThis, { radiusApp: bridge })
    try { assert.throws(() => sdk.getRadiusApp(), { code: 'CAPABILITY_UNAVAILABLE' }) }
    finally { delete (globalThis as { radiusApp?: unknown }).radiusApp }
  }
})

test('SDK exports the exact frozen host generation ceiling without execution authority', () => {
  assert.deepEqual(sdk.APP_GENERATION_LIMITS, APP_GENERATION_LIMITS)
  assert.deepEqual(sdk.APP_GENERATION_LIMITS, { maxTotalTokens: 8192, maxCostUsd: 1 })
  assert.equal(Object.isFrozen(sdk.APP_GENERATION_LIMITS), true)
  for (const name of ['dispatch', 'call', 'generate', 'install', 'grant', 'schedule', 'AppPrincipal']) assert.equal(name in sdk, false)
})

test('generated types compile for a standalone NodeNext consumer without Radius or Node type packages', async () => {
  await writeFile(join(temp, 'package.json'), '{"type":"module"}')
  await writeFile(join(temp, 'consumer.ts'), `import { getRadiusApp, type AppManifest, type AppHandler, parseAppManifest,
  APP_GENERATION_LIMITS, type AppGenerationBudget, type AppGenerationDescription, type AppDescription,
  type RadiusAppView, type RadiusAppViewLifecycle, type AppInstanceMetadata, type AppRunMetadata,
  type AppArtifactMetadata, type AppTriggerBindingMetadata } from './sdk/index.js';
import { verifyAppCatalogRelease } from './sdk/release.js';
const manifest: AppManifest = parseAppManifest({});
const handler: AppHandler = async (_input, context) => context.host.call('storage.read', {});
void handler; void manifest; void verifyAppCatalogRelease;
async function view() { const api=getRadiusApp(); const page=await api.events(); const sequence:number=page.sequence; const description=await api.describe(); const unavailable:string|null=description.actions.test.unavailable; return [sequence,unavailable]; }
void view;
const missing = async (): Promise<never> => { throw new Error('type-only fixture') };
const oldBridge: RadiusAppView = { describe: missing, invoke: missing, getRun: missing, events: missing };
const oldDescription: AppDescription = { apiVersion: 'radius.apps/1', installation: { id: 'install', appId: 'app',
  releaseDigest: 'digest', enabled: true, grants: [], epoch: 1, allowAgentInvocation: false, createdAt: '' },
  manifest, limits: {}, executionProfiles: [], actions: {} };
void oldBridge; void oldDescription;
const budget: AppGenerationBudget = APP_GENERATION_LIMITS;
async function lifecycle() {
  const api = getRadiusApp();
  // @ts-expect-error lifecycle extension must be feature-checked on older hosts
  await api.listRuns();
  if (typeof api.getInstance === 'function') {
    const instance: AppInstanceMetadata | null = await api.getInstance();
    if (instance) {
      const title = instance.configuration.title; void title;
      // @ts-expect-error instance state is never public metadata
      void instance.state;
    }
    // @ts-expect-error owners are host-bound, never an accessor argument
    await api.getInstance('other-instance');
  }
  if (typeof api.listRuns === 'function') {
    const runs: AppRunMetadata[] = await api.listRuns();
    const ceiling: number | undefined = runs[0]?.usageBudget?.maxTotalTokens; void ceiling;
    // @ts-expect-error listRuns returns metadata, not a run result
    void runs[0].result;
    // @ts-expect-error caller cannot pick list owner
    await api.listRuns({ installationId: 'other' });
  }
  if (typeof api.cancelRun === 'function') { const run: AppRunMetadata = await api.cancelRun('run'); void run; }
  if (typeof api.listArtifacts === 'function') {
    const artifacts: AppArtifactMetadata[] = await api.listArtifacts();
    // @ts-expect-error metadata never includes HTML
    void artifacts[0].html;
  }
  if (typeof api.openArtifact === 'function') await api.openArtifact('artifact');
  if (typeof api.listTriggers === 'function') {
    const triggers: AppTriggerBindingMetadata[] = await api.listTriggers();
    // @ts-expect-error binding snapshots are read-only, not configuration handles
    triggers[0].enabled = true;
  }
  const generation: AppGenerationDescription | undefined = (await api.describe()).generation;
  const cost: number | undefined = generation?.usageBudget?.maxCostUsd;
  const auth: 'subscription' | undefined = generation?.authentication; void auth;
  const timeout: number | undefined = generation?.executionLimits?.timeoutMs; void timeout;
  // @ts-expect-error view API exposes no general transport
  api.call('apps.install', {});
  return [generation?.unavailable, cost];
}
const preview: RadiusAppViewLifecycle = { getInstance: missing, listRuns: missing, cancelRun: missing,
  listArtifacts: missing, openArtifact: missing, listTriggers: missing };
void budget; void lifecycle; void preview;
`)
  await writeFile(join(temp, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noEmit: true, strict: true, module: 'NodeNext', moduleResolution: 'NodeNext', target: 'ES2022', types: [] }, files: ['consumer.ts'] }))
  await run(process.execPath, [resolve(root, 'radius/node_modules/typescript/bin/tsc'), '--project', 'tsconfig.json'], { cwd: temp, timeout: 30_000 })
})
