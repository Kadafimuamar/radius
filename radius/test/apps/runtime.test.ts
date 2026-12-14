import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RadiusAppRuntime, type AppHostPorts } from '../../src/main/features/apps/runtime'
import { DurableAppState } from '../../src/main/features/apps/durable-state'
import { appDailyInstant, appPreviousDay, dueAppTrigger } from '../../src/main/features/apps/schedule'
import { type AppInstallation, type AppInstance, type AppManifest, type AppPrincipal, type AppRun, type AppWorkerExecutor, type JsonObject } from '../../src/shared/apps/contract'

const user: AppPrincipal = { kind: 'user', id: 'test-user' }
const agent: AppPrincipal = { kind: 'agent', id: 'test-agent' }
const empty = { type: 'object', properties: {}, additionalProperties: false }
const revisionSchema = { type: 'object', properties: { revision: { type: 'integer' } }, required: ['revision'], additionalProperties: false }
function manifest(): AppManifest {
  return {
    schemaVersion: 2, apiVersion: 'radius.apps/1', id: 'dev.test.queue', name: 'Queue', version: '1.0.0',
    worker: { entry: 'worker.js' }, instances: { mode: 'multiple', stateSchemaVersion: 1 }, configurationSchema: empty,
    requires: { state: { capability: 'storage.instance', scope: { instance: 'self' } } },
    provides: { actions: { add: { title: 'Add', contexts: ['app'], inputSchema: empty, outputSchema: revisionSchema, requires: ['state'], implementation: { kind: 'handler', export: 'add' } } }, views: { main: { title: 'Queue', entry: 'index.html', placement: 'tab' } }, events: { changed: { payloadSchema: revisionSchema } }, triggers: {} },
  }
}
const worker: AppWorkerExecutor = {
  async execute(_input, call) {
    const current = await call('storage.read', {}) as { revision: number; value: number | null }
    const result = await call('storage.compareAndSet', { expectedRevision: current.revision, value: (current.value ?? 0) + 1 })
    await call('events.emit', { name: 'changed', payload: result })
    return result
  },
}
async function fixture(t: TestContext, options: { manifest?: AppManifest; worker?: AppWorkerExecutor; host?: AppHostPorts; clock?: () => number; deadlineMs?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'radius-app-runtime-'))
  const source = join(root, 'source')
  await mkdir(source)
  const m = options.manifest ?? manifest()
  await writeFile(join(source, 'radius-app.json'), JSON.stringify(m))
  await writeFile(join(source, 'worker.js'), 'export async function add() { return {revision:1} }')
  await writeFile(join(source, 'index.html'), '<!doctype html><title>Queue</title>')
  if (Object.values(m.provides.actions).some(a => a.implementation.kind === 'agent')) await writeFile(join(source, 'prompt.md'), 'Make a brief from explicitly supplied context only.')
  const runtimeRoot = join(root, 'runtime')
  const runtime = await RadiusAppRuntime.create({ root: runtimeRoot, worker: options.worker ?? worker, host: options.host, clock: options.clock, deadlineMs: options.deadlineMs })
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }) })
  const installation = await runtime.dispatch(user, 'apps.install', { path: source, grants: Object.keys(m.requires) }) as unknown as AppInstallation
  const instance = m.instances.mode === 'none' ? undefined : await runtime.dispatch(user, 'instances.create', { installationId: installation.id, configuration: {} }) as unknown as AppInstance
  const invoke = (idempotencyKey: string, principal = user, extra: JsonObject = {}) => runtime.dispatch(principal, 'apps.invoke', { installationId: installation.id, ...(instance ? { instanceId: instance.id } : {}), action: 'add', input: {}, idempotencyKey, ...extra }) as unknown as Promise<AppRun>
  return { root, source, runtimeRoot, runtime, installation, instance, invoke, m }
}
const code = (expected: string) => (error: unknown): boolean => !!error && typeof error === 'object' && (error as { code?: string }).code === expected

test('installation is inert; user/CLI/view actions share durable revisioned instance state', async t => {
  let calls = 0
  const f = await fixture(t, { worker: { execute: async (...args) => { calls++; return worker.execute(...args) } } })
  assert.equal(calls, 0)
  const first = await f.invoke('one')
  await f.runtime.idle()
  const view: AppPrincipal = { kind: 'view', id: 'view-one', installationId: f.installation.id, instanceId: f.instance!.id, epoch: 1, releaseDigest: f.installation.releaseDigest }
  const second = await f.invoke('two', view)
  await f.runtime.idle()
  assert.deepEqual((await f.runtime.dispatch(user, 'runs.get', { runId: first.id }) as JsonObject).result, { revision: 1 })
  assert.deepEqual((await f.runtime.dispatch(view, 'runs.get', { runId: second.id }) as JsonObject).result, { revision: 2 })
  assert.equal(calls, 2)
  const receipt = await f.runtime.dispatch(view, 'runs.get', { runId: second.id }) as JsonObject
  assert.equal(Object.hasOwn(receipt, 'configuration'), false)
  assert.equal(Object.hasOwn(receipt, 'context'), false)
})

test('matching retries return one run; changed input under key conflicts', async t => {
  const f = await fixture(t)
  const [a, b] = await Promise.all([f.invoke('same'), f.invoke('same')])
  assert.equal(a.id, b.id)
  await f.runtime.idle()
  assert.equal((await f.runtime.dispatch(user, 'runs.list', { installationId: f.installation.id }) as unknown[]).length, 1)
  await assert.rejects(f.invoke('same', user, { input: { changed: true } }), code('IDEMPOTENCY_CONFLICT'))
})

test('input schema rejects before dispatch and forged identity is not an argument', async t => {
  let calls = 0
  const f = await fixture(t, { worker: { execute: async () => { calls++; return { revision: 1 } } } })
  await assert.rejects(f.invoke('bad', user, { input: { bogus: true } }), code('INVALID_ARGUMENT'))
  await assert.rejects(f.invoke('bad2', user, { role: 'user' }), code('INVALID_ARGUMENT'))
  assert.equal(calls, 0)
})

test('agent cannot administer apps or invoke without explicit user delegation', async t => {
  const f = await fixture(t)
  for (const operation of ['apps.install', 'apps.enable', 'apps.disable', 'apps.remove', 'apps.grants', 'apps.update', 'instances.create', 'instances.destroy', 'triggers.configure']) {
    await assert.rejects(f.runtime.dispatch(agent, operation, { installationId: f.installation.id }), code('PERMISSION_DENIED'))
  }
  await assert.rejects(f.invoke('agent', agent), code('PERMISSION_DENIED'))
  await f.runtime.dispatch(user, 'apps.grants', { installationId: f.installation.id, grants: ['state'], allowAgentInvocation: true })
  const run = await f.invoke('allowed', agent)
  await f.runtime.idle()
  assert.equal((await f.runtime.dispatch(agent, 'runs.get', { runId: run.id }) as JsonObject).status, 'succeeded')
  await assert.rejects(f.runtime.dispatch({ ...agent, id: 'another-agent' }, 'runs.get', { runId: run.id }), code('PERMISSION_DENIED'))
})

test('view principals cannot switch installation/instance or use administrative operations', async t => {
  const f = await fixture(t)
  const other = await f.runtime.dispatch(user, 'instances.create', { installationId: f.installation.id, configuration: {} }) as unknown as AppInstance
  const view: AppPrincipal = { kind: 'view', id: 'view', installationId: f.installation.id, instanceId: f.instance!.id, epoch: 1 }
  await assert.rejects(f.invoke('foreign-instance', view, { instanceId: other.id }), code('PERMISSION_DENIED'))
  await assert.rejects(f.runtime.dispatch(view, 'apps.disable', { installationId: f.installation.id }), code('PERMISSION_DENIED'))
  await assert.rejects(f.runtime.dispatch(view, 'contexts.create', { tabId: 'tab_9' }), code('PERMISSION_DENIED'))
})

test('revocation stops future worker effects and invalidates old views and subscriptions', async t => {
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  const f = await fixture(t, { worker: { async execute(_input, _call, signal) { started(); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) } } })
  const view: AppPrincipal = { kind: 'view', id: 'view', installationId: f.installation.id, instanceId: f.instance!.id, epoch: 1 }
  const sub = await f.runtime.dispatch(view, 'events.subscribe', { installationId: f.installation.id, instanceId: f.instance!.id }) as JsonObject
  const run = await f.invoke('wait')
  await ready
  await f.runtime.dispatch(user, 'apps.grants', { installationId: f.installation.id, grants: [] })
  assert.equal((await f.runtime.dispatch(user, 'runs.get', { runId: run.id }) as JsonObject).status, 'cancelled')
  await assert.rejects(f.invoke('no-grant'), code('PERMISSION_DENIED'))
  await assert.rejects(f.runtime.dispatch(view, 'events.poll', { subscriptionId: sub.subscriptionId }), code('PERMISSION_DENIED'))
})

test('a newly loaded view cannot read revoked old run payloads or queued events', async t => {
  const f = await fixture(t)
  const run = await f.invoke('before')
  await f.runtime.idle()
  const changed = await f.runtime.dispatch(user, 'apps.grants', { installationId: f.installation.id, grants: [] }) as unknown as AppInstallation
  const view: AppPrincipal = { kind: 'view', id: 'new-view', installationId: changed.id, instanceId: f.instance!.id, epoch: changed.epoch }
  await assert.rejects(f.runtime.dispatch(view, 'runs.get', { runId: run.id }), code('PERMISSION_DENIED'))
  const events = await f.runtime.dispatch(view, 'events.list', { installationId: changed.id, instanceId: f.instance!.id }) as JsonObject
  assert.deepEqual(events.events, [])
})

test('same instance writes are serialized; separate instances remain isolated', async t => {
  const f = await fixture(t)
  const second = await f.runtime.dispatch(user, 'instances.create', { installationId: f.installation.id, configuration: {} }) as unknown as AppInstance
  const runs = await Promise.all([f.invoke('a'), f.invoke('b'), f.invoke('c', user, { instanceId: second.id })])
  await f.runtime.idle()
  const results = await Promise.all(runs.map(r => f.runtime.dispatch(user, 'runs.get', { runId: r.id }))) as JsonObject[]
  // Concurrent admission may finish in either order; serialization guarantees
  // consecutive revisions, not Promise.all argument order.
  assert.deepEqual(results.slice(0, 2).map(r => (r.result as JsonObject).revision).sort(), [1, 2])
  assert.deepEqual(results[2].result, { revision: 1 })
})

test('compare-and-set rejects stale writes and records committed earlier effects', async t => {
  const f = await fixture(t, { worker: { async execute(_input, call) { await call('storage.compareAndSet', { expectedRevision: 0, value: 1 }); await call('storage.compareAndSet', { expectedRevision: 0, value: 2 }); return { revision: 2 } } } })
  const run = await f.invoke('cas')
  await f.runtime.idle()
  const receipt = await f.runtime.dispatch(user, 'runs.get', { runId: run.id }) as unknown as AppRun
  assert.equal(receipt.error?.code, 'REVISION_CONFLICT')
  assert.equal(receipt.effects[0].status, 'committed')
})

test('state, configuration, receipts and dedup survive restart', async t => {
  const f = await fixture(t)
  const run = await f.invoke('before-restart')
  await f.runtime.idle(); await f.runtime.close()
  const runtime = await RadiusAppRuntime.create({ root: f.runtimeRoot, worker })
  t.after(() => runtime.close())
  const retry = await runtime.dispatch(user, 'apps.invoke', { installationId: f.installation.id, instanceId: f.instance!.id, action: 'add', input: {}, idempotencyKey: 'before-restart' }) as JsonObject
  assert.equal(retry.id, run.id)
  const next = await runtime.dispatch(user, 'apps.invoke', { installationId: f.installation.id, instanceId: f.instance!.id, action: 'add', input: {}, idempotencyKey: 'after-restart' }) as JsonObject
  await runtime.idle()
  assert.deepEqual((await runtime.dispatch(user, 'runs.get', { runId: next.id }) as JsonObject).result, { revision: 2 })
})

test('updates are quiescent and cannot silently reinterpret incompatible state', async t => {
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  const f = await fixture(t, { worker: { async execute(_input, _call, signal) { started(); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) } } })
  const run = await f.invoke('active'); await ready
  const changed = { ...f.m, version: '1.1.0' }
  await writeFile(join(f.source, 'radius-app.json'), JSON.stringify(changed))
  await assert.rejects(f.runtime.dispatch(user, 'apps.update', { installationId: f.installation.id, path: f.source }), code('RUN_CONFLICT'))
  await f.runtime.dispatch(user, 'runs.cancel', { runId: run.id })
  const updated = await f.runtime.dispatch(user, 'apps.update', { installationId: f.installation.id, path: f.source }) as unknown as AppInstallation
  assert.equal(updated.epoch, 2)
  assert.notEqual(updated.releaseDigest, f.installation.releaseDigest)
  changed.instances.stateSchemaVersion = 2
  changed.version = '2.0.0'
  await writeFile(join(f.source, 'radius-app.json'), JSON.stringify(changed))
  await assert.rejects(f.runtime.dispatch(user, 'apps.update', { installationId: f.installation.id, path: f.source }), code('INCOMPATIBLE_STATE'))
})

test('invalid action output fails without hiding an already committed state mutation', async t => {
  const f = await fixture(t, { worker: { async execute(_input, call) { await call('storage.compareAndSet', { expectedRevision: 0, value: 1 }); return { bogus: true } } } })
  const run = await f.invoke('invalid-output'); await f.runtime.idle()
  const receipt = await f.runtime.dispatch(user, 'runs.get', { runId: run.id }) as unknown as AppRun
  assert.equal(receipt.status, 'failed'); assert.equal(receipt.effects[0].status, 'committed')
})

test('workers cannot use undeclared host APIs even when other actions have the grant', async t => {
  const f = await fixture(t, { worker: { execute: async (_input, call) => call('shell.exec', { command: 'echo nope' }) } })
  const run = await f.invoke('forbidden'); await f.runtime.idle()
  assert.equal((await f.runtime.dispatch(user, 'runs.get', { runId: run.id }) as unknown as AppRun).error?.code, 'PERMISSION_DENIED')
})

test('captured targets are caller-bound and do not follow browser focus/navigation', async t => {
  const m = manifest()
  m.requires.page = { capability: 'tabs.read', scope: { target: 'invocation', fields: ['title'] } }
  m.provides.actions.add.requires = ['page']; m.provides.actions.add.contexts = ['tab']
  m.provides.actions.add.outputSchema = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false }
  let valid = true
  const f = await fixture(t, { manifest: m, host: { captureContext: async () => ({ tabId: 'tab_1', windowId: 'window_1', documentId: 'doc-1', title: 'Approved title', url: 'https://private.test/path' }), validateContext: async () => valid }, worker: { execute: async (_input, call) => call('tabs.read', {}) } })
  const context = await f.runtime.dispatch(user, 'contexts.create', { tabId: 'tab_1' }) as JsonObject
  const run = await f.invoke('captured', user, { contextHandle: context.contextHandle }); await f.runtime.idle()
  assert.deepEqual((await f.runtime.dispatch(user, 'runs.get', { runId: run.id }) as JsonObject).result, { title: 'Approved title' })
  valid = false
  const stale = await f.invoke('navigated', user, { contextHandle: context.contextHandle }); await f.runtime.idle()
  assert.equal((await f.runtime.dispatch(user, 'runs.get', { runId: stale.id }) as unknown as AppRun).error?.code, 'TARGET_EXPIRED')
  await assert.rejects(f.invoke('other-caller', { ...user, id: 'other' }, { contextHandle: context.contextHandle }), code('TARGET_EXPIRED'))
})

test('deadline stops a waiting worker and leaves an explicit failed receipt', async t => {
  const f = await fixture(t, { deadlineMs: 30, worker: { async execute(_input, _call, signal) { return new Promise((_resolve, reject) => { if (signal.aborted) reject(signal.reason); else signal.addEventListener('abort', () => reject(signal.reason), { once: true }) }) } } })
  const run = await f.invoke('deadline'); await f.runtime.idle()
  const result = await f.runtime.dispatch(user, 'runs.get', { runId: run.id }) as unknown as AppRun
  assert.equal(result.status, 'failed'); assert.equal(result.error?.code, 'DEADLINE_EXCEEDED')
})

test('daily schedule is inert until enabled and repeated ticks claim one durable occurrence', async t => {
  const m = manifest(); m.provides.triggers.morning = { kind: 'schedule', action: 'add', input: {}, suggested: { localTime: '08:00' } }
  const now = Date.parse('2026-11-16T17:00:00Z')
  const f = await fixture(t, { manifest: m, clock: () => now })
  await f.runtime.tick(); await f.runtime.idle()
  assert.deepEqual(await f.runtime.dispatch(user, 'runs.list', { installationId: f.installation.id }), [])
  await f.runtime.dispatch(user, 'triggers.configure', { installationId: f.installation.id, instanceId: f.instance!.id, trigger: 'morning', enabled: true, timeZone: 'America/Los_Angeles', localTime: '08:00' })
  await Promise.all([f.runtime.tick(), f.runtime.tick()]); await f.runtime.idle(); await f.runtime.tick()
  assert.equal((await f.runtime.dispatch(user, 'runs.list', { installationId: f.installation.id }) as unknown[]).length, 1)
  await f.runtime.dispatch(user, 'triggers.configure', { installationId: f.installation.id, instanceId: f.instance!.id, trigger: 'morning', enabled: true, timeZone: 'America/Los_Angeles', localTime: '09:00' })
  await f.runtime.tick(); await f.runtime.idle()
  assert.equal((await f.runtime.dispatch(user, 'runs.list', { installationId: f.installation.id }) as unknown[]).length, 1)
})

test('disabled app cannot run and reenable does not reenable its schedules', async t => {
  const m = manifest(); m.provides.triggers.morning = { kind: 'schedule', action: 'add', input: {}, suggested: { localTime: '08:00' } }
  const f = await fixture(t, { manifest: m })
  await f.runtime.dispatch(user, 'triggers.configure', { installationId: f.installation.id, instanceId: f.instance!.id, trigger: 'morning', enabled: true, timeZone: 'UTC' })
  await f.runtime.dispatch(user, 'apps.disable', { installationId: f.installation.id })
  await assert.rejects(f.invoke('disabled'), code('APP_DISABLED'))
  await f.runtime.dispatch(user, 'apps.enable', { installationId: f.installation.id })
  const triggers = await f.runtime.dispatch(user, 'triggers.list', { installationId: f.installation.id }) as unknown as { enabled: boolean }[]
  assert.equal(triggers[0].enabled, false)
})

test('native generation advertises unavailable before accepting a paid run when hard caps are unsupported', async t => {
  const m = manifest()
  delete m.worker
  m.requires = { agent: { capability: 'agent.run', scope: { profile: 'restricted-generation' } }, output: { capability: 'artifacts.write', scope: { owner: 'self' } } }
  m.provides.actions.add.requires = ['agent', 'output']
  m.provides.actions.add.implementation = { kind: 'agent', prompt: 'prompt.md', profile: 'restricted-generation', context: [], result: 'html-artifact' }
  m.provides.actions.add.outputSchema = { type: 'object', properties: { artifactId: { type: 'string' } }, required: ['artifactId'], additionalProperties: false }
  let calls = 0
  const f = await fixture(t, { manifest: m, host: { agentAvailable: false, generate: async () => { calls++; return { html: '<h1>No</h1>' } } } })
  await assert.rejects(f.invoke('must-not-charge'), code('CAPABILITY_UNAVAILABLE'))
  assert.equal(calls, 0)
})

test('artifact publication is immutable, survives uninstall, and needs separate display authority', async t => {
  const m = manifest()
  m.requires.output = { capability: 'artifacts.write', scope: { owner: 'self' } }
  m.provides.actions.add.requires = ['output']
  m.provides.actions.add.outputSchema = { type: 'object', properties: { artifactId: { type: 'string' } }, required: ['artifactId'], additionalProperties: false }
  let opens = 0
  const f = await fixture(t, { manifest: m, worker: { execute: async (_input, call) => call('artifacts.publish', { title: 'Saved', html: '<h1>Report</h1>' }) }, host: { openArtifact: async artifact => { opens++; assert.equal(artifact.html, '<h1>Report</h1>'); return { tabId: 'tab_9' } } } })
  const run = await f.invoke('artifact'); await f.runtime.idle()
  const receipt = await f.runtime.dispatch(user, 'runs.get', { runId: run.id }) as unknown as AppRun
  const artifactId = (receipt.result as JsonObject).artifactId
  assert.equal(opens, 0)
  const view: AppPrincipal = { kind: 'view', id: 'view', installationId: f.installation.id, instanceId: f.instance!.id, epoch: 1 }
  await assert.rejects(f.runtime.dispatch(view, 'artifacts.open', { artifactId }), code('PERMISSION_DENIED'))
  await f.runtime.dispatch(user, 'apps.remove', { installationId: f.installation.id })
  await f.runtime.dispatch(user, 'artifacts.open', { artifactId })
  assert.equal(opens, 1)
})

test('ledger corruption fails closed and a live owner is never stolen', async t => {
  const f = await fixture(t)
  await assert.rejects(RadiusAppRuntime.create({ root: f.runtimeRoot, worker }), code('RUNTIME_IN_USE'))
  await f.runtime.close()
  await writeFile(join(f.runtimeRoot, 'ledger', 'state.json'), '{"schemaVersion":99}')
  await assert.rejects(RadiusAppRuntime.create({ root: f.runtimeRoot, worker }), code('CORRUPT_STATE'))
})

test('unfinished receipts become interrupted on startup without retrying', async t => {
  const root = await mkdtemp(join(tmpdir(), 'radius-app-ledger-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let store = await DurableAppState.create(root)
  await store.close()
  const state = JSON.parse(await readFile(join(root, 'state.json'), 'utf8'))
  state.installations.push({ id: 'install_test', appId: 'local:test', releaseDigest: 'a'.repeat(64), enabled: true, grants: [], epoch: 1, allowAgentInvocation: false, createdAt: new Date().toISOString() })
  const now = new Date().toISOString()
  state.runs.push({ id: 'run_test', installationId: 'install_test', action: 'run', input: {}, callerId: 'test-user', callerKind: 'user', idempotencyKey: 'interrupted-test', fingerprint: 'b'.repeat(64), releaseDigest: 'a'.repeat(64), epoch: 1, configuration: {}, configurationRevision: 0, logicalTime: now, status: 'running', effects: [], createdAt: now, deadline: new Date(Date.parse(now) + 1000).toISOString() })
  await writeFile(join(root, 'state.json'), JSON.stringify(state))
  store = await DurableAppState.create(root)
  t.after(() => store.close())
  assert.equal(store.read().runs[0].status, 'interrupted')
  assert.equal(store.read().runs[0].error?.code, 'EFFECT_UNKNOWN')
})

test('daily time resolves DST gap, fold, and previous-day boundaries', () => {
  assert.equal(new Date(appDailyInstant('2026-03-08', '02:30', 'America/Los_Angeles')).toISOString(), '2026-03-08T10:00:00.000Z')
  assert.equal(new Date(appDailyInstant('2026-11-01', '01:30', 'America/Los_Angeles')).toISOString(), '2026-11-01T08:30:00.000Z')
  assert.deepEqual(appPreviousDay(Date.parse('2026-03-09T15:00:00Z'), 'America/Los_Angeles'), { since: '2026-03-08T08:00:00.000Z', until: '2026-03-09T07:00:00.000Z' })
  const binding = { id: 'trigger_test', installationId: 'install_test', trigger: 'morning', enabled: true, revision: 1, input: {}, timeZone: 'America/Los_Angeles', localTime: '01:30', delivery: 'none' as const, occurrences: [] }
  assert.equal(dueAppTrigger(binding, Date.parse('2026-11-01T09:15:00Z'))?.instant, Date.parse('2026-11-01T08:30:00Z'))
})

test('event triggers are opt-in, instance-scoped, cursor-deduplicated and bounded against loops', async t => {
  const m = manifest()
  m.requires.watch = { capability: 'events.subscribe', scope: { target: 'self', events: ['instance.state.changed', 'run.completed'] } }
  m.provides.actions.add.requires.push('watch')
  m.provides.triggers.changed = { kind: 'event', action: 'add', input: {}, event: 'instance.state.changed', filter: {} }
  m.provides.triggers.completed = { kind: 'event', action: 'add', input: {}, event: 'run.completed', filter: {} }
  const f = await fixture(t, { manifest: m })
  await f.invoke('historical'); await f.runtime.idle()
  for (const trigger of ['changed', 'completed']) await f.runtime.dispatch(user, 'triggers.configure', { installationId: f.installation.id, instanceId: f.instance!.id, trigger, enabled: true })
  await f.runtime.tick(); await f.runtime.idle()
  assert.equal((await f.runtime.dispatch(user, 'runs.list', { installationId: f.installation.id }) as unknown[]).length, 1, 'enabling does not replay historical events')
  const other = await f.runtime.dispatch(user, 'instances.create', { installationId: f.installation.id, configuration: {} }) as unknown as AppInstance
  await f.invoke('other-instance', user, { instanceId: other.id }); await f.runtime.idle()
  await f.runtime.tick(); await f.runtime.idle()
  assert.equal((await f.runtime.dispatch(user, 'runs.list', { installationId: f.installation.id }) as unknown[]).length, 2, 'another instance does not trigger this binding')
  const seed = await f.invoke('new-event'); await f.runtime.idle()
  for (let i = 0; i < 8; i++) { await f.runtime.tick(); await f.runtime.idle() }
  const list = await f.runtime.dispatch(user, 'runs.list', { installationId: f.installation.id }) as JsonObject[]
  const receipts = await Promise.all(list.map(r => f.runtime.dispatch(user, 'runs.get', { runId: r.id }))) as unknown as AppRun[]
  const generated = receipts.filter(r => r.eventRootRunId === seed.id)
  assert.ok(generated.length > 0 && generated.length <= 16)
  assert.ok(generated.every(r => (r.eventDepth ?? 0) > 0 && r.eventDepth! <= 4 && r.instanceId === f.instance!.id))
  await f.runtime.tick(); await f.runtime.idle()
  assert.equal((await f.runtime.dispatch(user, 'runs.list', { installationId: f.installation.id }) as unknown[]).length, list.length)
})

test('host event payloads require the matching subscription scope', async t => {
  const f = await fixture(t)
  await f.invoke('events'); await f.runtime.idle()
  const view: AppPrincipal = { kind: 'view', id: 'view', installationId: f.installation.id, instanceId: f.instance!.id, epoch: 1 }
  const input = { installationId: f.installation.id, instanceId: f.instance!.id }
  const userEvents = (await f.runtime.dispatch(user, 'events.list', input) as JsonObject).events as JsonObject[]
  const viewEvents = (await f.runtime.dispatch(view, 'events.list', input) as JsonObject).events as JsonObject[]
  assert.ok(userEvents.some(e => e.name === 'instance.state.changed'))
  assert.ok(!viewEvents.some(e => e.name === 'instance.state.changed' || e.name === 'run.completed'))
  assert.ok(viewEvents.some(e => e.name === 'app.changed'))
})

test('agent context projects only approved fields and pins subscription authentication without a spending budget', async t => {
  const m = manifest()
  m.requires = {
    activity: { capability: 'activity.read', scope: { source: 'conversation-metadata', fields: ['title'], days: 1 } },
    generate: { capability: 'agent.run', scope: { profile: 'restricted-generation' } },
    publish: { capability: 'artifacts.write', scope: { owner: 'self' } },
  }
  m.provides.actions.add = { title: 'Brief', contexts: ['app'], requires: Object.keys(m.requires), inputSchema: empty,
    outputSchema: { type: 'object', properties: { artifactId: { type: 'string' } }, required: ['artifactId'], additionalProperties: false },
    implementation: { kind: 'agent', profile: 'restricted-generation', prompt: 'prompt.md', context: [{ requirement: 'activity', selector: 'previous-local-day' }], result: 'html-artifact' } }
  let captured: Parameters<NonNullable<AppHostPorts['generate']>>[0] | undefined
  const f = await fixture(t, { manifest: m, host: {
    agentAvailable: true, // Test port only. Production remains fail-closed.
    readActivity: async range => { assert.deepEqual(range.fields, ['title']); return [{ title: 'A conversation', secret: 'must not be supplied', createdAt: 'private timestamp' }] },
    generate: async input => { captured = input; return { html: '<h1>Brief</h1>' } },
  } })
  const run = await f.invoke('generate'); await f.runtime.idle()
  assert.equal((await f.runtime.dispatch(user, 'runs.get', { runId: run.id }) as JsonObject).status, 'succeeded')
  assert.deepEqual(JSON.parse(captured!.context), { schemaVersion: 1, logicalTime: run.logicalTime,
    configuration: {}, input: {}, activity: [{ requirement: 'activity', ...appPreviousDay(Date.parse(run.logicalTime), 'UTC'), fields: ['title'], records: [{ title: 'A conversation' }] }] })
  assert.equal(captured!.usageBudget, undefined)
  assert.equal(captured!.authentication, 'subscription')
})

test('local installation rejects bytes changed after permission review', async t => {
  const f = await fixture(t)
  await f.runtime.dispatch(user, 'apps.remove', { installationId: f.installation.id })
  await writeFile(join(f.source, 'worker.js'), 'export function add(){ return { revision: 999 }; }')
  await assert.rejects(f.runtime.dispatch(user, 'apps.install', { path: f.source, grants: ['state'], expectedDigest: f.installation.releaseDigest }), code('STALE_RELEASE'))
})

test('scheduled artifact delivery waits for its profile renderer without rerunning or double-opening', async t => {
  const m = manifest()
  m.requires = { publish: { capability: 'artifacts.write', scope: { owner: 'self' } }, open: { capability: 'artifacts.open', scope: { owner: 'self' } } }
  m.provides.actions.add.requires = ['publish']
  m.provides.actions.add.outputSchema = { type: 'object', properties: { artifactId: { type: 'string' } }, required: ['artifactId'], additionalProperties: false }
  m.provides.triggers.daily = { kind: 'schedule', action: 'add', input: {}, suggested: { localTime: '08:00' } }
  let ready = false; let opened = 0; let generated = 0
  const f = await fixture(t, { manifest: m, clock: () => Date.parse('2026-11-16T16:00:00.000Z'), worker: { execute: async (_input, call) => { generated++; return call('artifacts.publish', { title: 'Report', html: '<h1>Saved</h1>' }) } }, host: { artifactDeliveryReady: async () => ready, openArtifact: async () => { opened++; return { tabId: 'tab_test' } } } })
  await f.runtime.dispatch(user, 'triggers.configure', { installationId: f.installation.id, instanceId: f.instance!.id, trigger: 'daily', enabled: true, timeZone: 'UTC', delivery: 'background-tab' })
  await f.runtime.tick(); await f.runtime.idle()
  assert.equal(generated, 1); assert.equal(opened, 0)
  const runs = await f.runtime.dispatch(user, 'runs.list', { installationId: f.installation.id }) as JsonObject[]
  assert.equal(runs[0].status, 'succeeded')
  ready = true
  await Promise.all([f.runtime.tick(), f.runtime.tick()])
  await f.runtime.tick()
  assert.equal(generated, 1); assert.equal(opened, 1)
  const receipt = await f.runtime.dispatch(user, 'runs.get', { runId: runs[0].id }) as unknown as AppRun
  assert.equal(receipt.effects.filter(e => e.method === 'artifacts.deliver').length, 1)
  assert.equal(receipt.effects.find(e => e.method === 'artifacts.deliver')?.status, 'committed')
})

test('schedule preview respects next-day edits and already claimed occurrences', async t => {
  const m = manifest(); m.provides.triggers.daily = { kind: 'schedule', action: 'add', input: {}, suggested: { localTime: '08:00' } }
  const f = await fixture(t, { manifest: m, clock: () => Date.parse('2026-11-16T16:00:00.000Z') })
  const target = { installationId: f.installation.id, instanceId: f.instance!.id, trigger: 'daily' }
  await f.runtime.dispatch(user, 'triggers.configure', { ...target, enabled: true, timeZone: 'UTC' })
  assert.equal((await f.runtime.dispatch(user, 'triggers.preview', { ...target, timeZone: 'UTC', localTime: '09:00' }) as JsonObject).date, '2026-11-17')
  await f.runtime.tick(); await f.runtime.idle()
  assert.equal((await f.runtime.dispatch(user, 'triggers.preview', { ...target, timeZone: 'UTC', localTime: '08:00' }) as JsonObject).date, '2026-11-17')
})
