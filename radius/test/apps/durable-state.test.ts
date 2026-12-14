import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test, type TestContext } from 'node:test'
import { APP_LEDGER_LIMITS, DurableAppState, type AppState } from '../../src/main/features/apps/durable-state'
import { APP_GENERATION_LIMITS, APP_LIMITS } from '../../src/shared/apps/contract'

const at = '2026-11-16T12:00:00.000Z'
const digest = 'a'.repeat(64)
function seed(): AppState {
  return {
    schemaVersion: 1, sequence: 1,
    installations: [1, 2].map(n => ({ id: `install_${n}`, appId: `local:test${n}`, releaseDigest: digest, enabled: true, grants: ['read'], epoch: 1, allowAgentInvocation: false, createdAt: at })),
    instances: [1, 2].map(n => ({ id: `instance_${n}`, installationId: `install_${n}`, configuration: {}, configurationRevision: 1, stateSchemaVersion: 1, state: { revision: 0 }, revision: 0, createdAt: at })),
    runs: [{ id: 'run_1', installationId: 'install_1', instanceId: 'instance_1', action: 'run', input: {}, callerId: 'human', callerKind: 'user', idempotencyKey: 'one', fingerprint: digest, releaseDigest: digest, epoch: 1, configuration: {}, configurationRevision: 1, status: 'succeeded', createdAt: at, deadline: '2026-11-16T12:01:00.000Z', logicalTime: at, finishedAt: at, result: {}, effects: [{ method: 'artifacts.publish', status: 'committed', at }] }],
    triggers: [{ id: 'trigger_1', installationId: 'install_1', instanceId: 'instance_1', trigger: 'daily', enabled: true, revision: 1, input: {}, timeZone: 'UTC', localTime: '08:00', effectiveDate: '2026-11-16', delivery: 'none', occurrences: ['2026-11-15'], eventAfter: 1 }],
    artifacts: [{ id: 'artifact_1', installationId: 'install_1', instanceId: 'instance_1', runId: 'run_1', releaseDigest: digest, title: 'Report', createdAt: at, digest: 'b'.repeat(64), bytes: 10 }],
    events: [{ id: 'event_1', sequence: 1, installationId: 'install_1', epoch: 1, instanceId: 'instance_1', runId: 'run_1', rootRunId: 'run_1', depth: 0, name: 'artifact.created', payload: { artifactId: 'artifact_1' }, at }],
  }
}
async function fixture(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'radius-ledger-test-')))
  const f = { root, store: await DurableAppState.create(root) }
  t.after(async () => { await f.store.close(); await fs.rm(root, { recursive: true, force: true }) })
  await f.store.mutate(state => Object.assign(state, seed()))
  return f
}
const ioError = () => Object.assign(new Error('injected I/O failure'), { code: 'EIO' })

test('generation budget snapshots persist without changing legacy receipts and reject corrupt ceilings', async t => {
  const f = await fixture(t)
  assert.equal(f.store.read().runs[0].usageBudget, undefined)
  await f.store.mutate(s => { s.runs[0].usageBudget = { ...APP_GENERATION_LIMITS } })
  await f.store.close(); f.store = await DurableAppState.create(f.root)
  assert.deepEqual(f.store.read().runs[0].usageBudget, APP_GENERATION_LIMITS)
  for (const budget of [{ maxTotalTokens: 0, maxCostUsd: 1 }, { maxTotalTokens: 8193, maxCostUsd: 1 },
    { maxTotalTokens: 8192, maxCostUsd: 0 }, { maxTotalTokens: 8192, maxCostUsd: 2 },
    { maxTotalTokens: 8192 }, { maxTotalTokens: 8192, maxCostUsd: 1, override: true }]) {
    await assert.rejects(f.store.mutate(s => { s.runs[0].usageBudget = budget as typeof APP_GENERATION_LIMITS }), { code: 'CORRUPT_STATE' })
    assert.deepEqual(f.store.read().runs[0].usageBudget, APP_GENERATION_LIMITS)
  }
})

test('post-rename directory fsync failure poisons reads and queued/future writes; reopen recovers disk', async t => {
  const f = await fixture(t)
  const open = fs.open.bind(fs)
  const patched = mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args)
    if (String(args[0]) === f.root) mock.method(handle, 'sync', async () => { throw ioError() })
    return handle
  })
  let queuedCalled = false
  const first = f.store.mutate(s => { s.installations[0].epoch++ })
  const queued = f.store.mutate(() => { queuedCalled = true })
  const results = await Promise.allSettled([first, queued])
  patched.mock.restore()
  for (const result of results) { assert.equal(result.status, 'rejected'); if (result.status === 'rejected') assert.equal(result.reason.code, 'EFFECT_UNKNOWN') }
  assert.equal(queuedCalled, false)
  assert.equal(f.store.health().status, 'poisoned')
  assert.throws(() => f.store.read(), { code: 'EFFECT_UNKNOWN' })
  assert.throws(() => f.store.assertHealthy(), { code: 'EFFECT_UNKNOWN' })
  await assert.rejects(f.store.mutate(() => { throw new Error('must not run') }), { code: 'EFFECT_UNKNOWN' })
  assert.equal(JSON.parse(await fs.readFile(join(f.root, 'state.json'), 'utf8')).installations[0].epoch, 2)
  await f.store.close(); f.store = await DurableAppState.create(f.root)
  assert.equal(f.store.read().installations[0].epoch, 2)
  assert.deepEqual(f.store.health(), { status: 'healthy' })
})

for (const committed of [false, true]) test(`rename rejection poisons conservatively (disk changed: ${committed})`, async t => {
  const f = await fixture(t); const rename = fs.rename.bind(fs)
  const patched = mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => { if (committed) await rename(...args); throw ioError() })
  try { await assert.rejects(f.store.mutate(s => { s.installations[0].epoch++ }), { code: 'EFFECT_UNKNOWN' }) } finally { patched.mock.restore() }
  assert.equal(f.store.health().status, 'poisoned')
  await f.store.close(); f.store = await DurableAppState.create(f.root)
  assert.equal(f.store.read().installations[0].epoch, committed ? 2 : 1)
})

for (const phase of ['writeFile', 'sync', 'close'] as const) test(`pre-rename ${phase} failure preserves old ledger and permits safe retry`, async t => {
  const f = await fixture(t); const before = await fs.readFile(join(f.root, 'state.json'), 'utf8')
  const open = fs.open.bind(fs)
  const patched = mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args)
    if (String(args[0]).endsWith('.tmp')) {
      const close = handle.close.bind(handle)
      mock.method(handle, phase, async () => { if (phase === 'close') await close(); throw ioError() })
    }
    return handle
  })
  try { await assert.rejects(f.store.mutate(s => { s.installations[0].epoch++ }), { code: 'EIO' }) } finally { patched.mock.restore() }
  assert.equal(await fs.readFile(join(f.root, 'state.json'), 'utf8'), before)
  assert.equal(f.store.read().installations[0].epoch, 1)
  assert.deepEqual(f.store.health(), { status: 'healthy' })
  await f.store.mutate(s => { s.installations[0].epoch++ })
  assert.equal(f.store.read().installations[0].epoch, 2)
  assert.equal((await fs.readdir(f.root)).filter(n => n.endsWith('.tmp')).length, 0)
})

test('noncloneable results and asynchronous callbacks fail before any commit', async t => {
  const f = await fixture(t)
  await assert.rejects(f.store.mutate(s => { s.installations[0].epoch++; return () => 1 }), { name: 'DataCloneError' })
  await assert.rejects(f.store.mutate(async s => { await Promise.resolve(); s.installations[0].epoch++; throw new Error('late callback failure') }), { code: 'INVALID_ARGUMENT' })
  assert.equal(f.store.read().installations[0].epoch, 1)
  assert.deepEqual(f.store.health(), { status: 'healthy' })
})

test('callback aliases, mutation results and read snapshots cannot mutate committed memory', async t => {
  const f = await fixture(t)
  let alias: AppState | undefined
  const result = await f.store.mutate(s => { alias = s; s.installations[0].epoch++; return s.installations[0] })
  assert(alias); alias.installations[0].epoch = 99; result.epoch = 98
  const read = f.store.read(); read.installations[0].epoch = 97
  assert.equal(f.store.read().installations[0].epoch, 2)
  assert.equal(JSON.parse(await fs.readFile(join(f.root, 'state.json'), 'utf8')).installations[0].epoch, 2)
})

test('close drains admitted mutations but rejects new work immediately', async t => {
  const f = await fixture(t); const open = fs.open.bind(fs)
  let entered!: () => void; const started = new Promise<void>(r => { entered = r })
  let release!: () => void; const barrier = new Promise<void>(r => { release = r })
  const patched = mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args)
    if (String(args[0]).endsWith('.tmp')) { const sync = handle.sync.bind(handle); mock.method(handle, 'sync', async () => { entered(); await barrier; await sync() }) }
    return handle
  })
  const mutation = f.store.mutate(s => { s.installations[0].epoch++ })
  await started
  const close = f.store.close()
  await assert.rejects(f.store.mutate(() => undefined), { code: 'APP_DISABLED' })
  release(); await mutation; await close; patched.mock.restore()
  assert.deepEqual(f.store.health(), { status: 'closed' })
  assert.throws(() => f.store.read(), { code: 'APP_DISABLED' })
  f.store = await DurableAppState.create(f.root)
  assert.equal(f.store.read().installations[0].epoch, 2)
})

test('complete ledger shapes, bounds, ownership and JSON data are validated before writing', async t => {
  const f = await fixture(t); const before = f.store.read()
  // Deliberately violate nested ledger types to exercise validation before persistence.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const attacks: Array<(s: any) => void> = [
    s => { s.unrecognized = true }, s => { delete s.runs[0].callerId }, s => { s.installations[0].grants = ['read', 'read'] },
    s => { s.installations[0].allowAgentInvocation = 'yes' }, s => { s.installations[0].epoch = 0 }, s => { s.installations[0].createdAt = 'yesterday' },
    s => { s.instances[0].configuration = [] }, s => { s.instances[0].state = { a: Infinity } }, s => { s.instances[0].stateSchemaVersion = -1 },
    s => { s.instances[0].state = JSON.parse('{"__proto__":{}}') }, s => { s.instances[0].configuration = { a: 'x'.repeat(APP_LIMITS.inputBytes) } },
    s => { s.runs[0].input = [] }, s => { s.runs[0].fingerprint = '../digest' }, s => { s.runs[0].epoch = 2 },
    s => { s.runs[0].instanceId = 'instance_2' }, s => { s.runs[0].deadline = '2026-11-16T13:00:00.000Z' },
    s => { s.runs[0].effects[0].status = 'maybe' }, s => { s.runs[0].effects[0].unexpected = true },
    s => { s.runs[0].context = { tabId: 'tab', windowId: 'window', documentId: 'document', title: 'Title', url: 'https://example.com', permission: 'all' } },
    s => { delete s.runs[0].result }, s => { s.runs[0].eventDepth = 5 }, s => { s.runs[0].configurationRevision = -1 },
    s => { s.triggers[0].occurrences = ['2026-02-30'] }, s => { s.triggers[0].occurrences.push('2026-11-15') },
    s => { s.triggers[0].occurrences = ['event:1'] }, s => { s.triggers[0].eventAfter = 2 }, s => { s.triggers[0].timeZone = 'Moon/Base' },
    s => { s.triggers[0].instanceId = 'instance_2' }, s => { s.triggers[0].revision = 0 },
    s => { s.artifacts[0].id = '../outside' }, s => { s.artifacts[0].path = '/tmp/outside' }, s => { s.artifacts[0].digest = 'wrong' },
    s => { s.artifacts[0].bytes = 0 }, s => { s.artifacts[0].bytes = APP_LIMITS.outputBytes + 1 }, s => { s.artifacts[0].installationId = 'install_2' },
    s => { s.events[0].epoch = 2 }, s => { s.events[0].sequence = 2 }, s => { s.events[0].instanceId = 'instance_2' },
    s => { s.events[0].payload = { nope: undefined } }, s => { s.events[0].depth = 5 },
    s => { s.events.push({ ...s.events[0], id: 'event_2' }) },
    s => { s.triggers[0].occurrences = Array.from({ length: APP_LEDGER_LIMITS.occurrences + 1 }, (_, n) => new Date(Date.UTC(2000, 0, n + 1)).toISOString().slice(0, 10)) },
    s => { s.artifacts = Array.from({ length: 33 }, (_, n) => ({ ...s.artifacts[0], id: `artifact_${n}`, bytes: APP_LIMITS.outputBytes })) },
  ]
  for (const attack of attacks) {
    await assert.rejects(f.store.mutate(s => { attack(s) }), { code: 'CORRUPT_STATE' })
    assert.deepEqual(f.store.read(), before)
    assert.deepEqual(f.store.health(), { status: 'healthy' })
  }
  let getterCalls = 0
  await assert.rejects(f.store.mutate(s => { s.instances[0].state = Object.defineProperty({}, 'x', { enumerable: true, get() { getterCalls++; return 1 } }) }), { code: 'CORRUPT_STATE' })
  assert.equal(getterCalls, 0)
})

test('event cursors/revisions/epochs and schedule claims cannot be rewound', async t => {
  const f = await fixture(t)
  await f.store.mutate(s => { s.sequence = 2; s.triggers[0].eventAfter = 2; s.triggers[0].revision++; s.installations[0].epoch++ })
  for (const change of [(s: AppState) => { s.sequence = 1; s.triggers[0].eventAfter = 1 }, (s: AppState) => { s.triggers[0].eventAfter = 1 }, (s: AppState) => { delete s.triggers[0].eventAfter }, (s: AppState) => { s.triggers[0].revision = 1 }, (s: AppState) => { s.triggers[0].occurrences = [] }, (s: AppState) => { s.installations[0].epoch = 1 }]) await assert.rejects(f.store.mutate(change), { code: 'CORRUPT_STATE' })
})

test('latest event-trigger receipt fields round-trip, while forged trigger ownership is rejected', async t => {
  const f = await fixture(t)
  await f.store.mutate(s => {
    s.runs[0].callerKind = 'trigger'; s.runs[0].callerId = 'trigger_1'
    s.runs[0].trigger = { bindingId: 'trigger_1', revision: 1, occurrence: 'event:1', delivery: 'none' }
    s.runs[0].eventRootRunId = 'run_1'; s.runs[0].eventDepth = 1
  })
  await assert.rejects(f.store.mutate(s => { if (s.runs[0].trigger) s.runs[0].trigger.bindingId = 'trigger_2' }), { code: 'CORRUPT_STATE' })
  await f.store.close(); f.store = await DurableAppState.create(f.root)
  assert.equal(f.store.read().runs[0].trigger?.occurrence, 'event:1')
  assert.deepEqual(f.store.read().triggers[0].occurrences, ['2026-11-15'])
})

test('restart interrupts unfinished runs without losing committed/unknown effects or replaying claims', async t => {
  const f = await fixture(t)
  await f.store.mutate(s => {
    s.runs[0].status = 'running'; delete s.runs[0].finishedAt; delete s.runs[0].result
    s.runs[0].effects.push({ method: 'tabs.split', status: 'unknown', at })
  })
  const effects = f.store.read().runs[0].effects
  await f.store.close(); f.store = await DurableAppState.create(f.root)
  assert.equal(f.store.read().runs[0].status, 'interrupted')
  assert.equal(f.store.read().runs[0].error?.code, 'EFFECT_UNKNOWN')
  assert.deepEqual(f.store.read().runs[0].effects, effects)
  assert.equal(f.store.read().triggers[0].eventAfter, 1)
  assert.deepEqual(f.store.read().triggers[0].occurrences, ['2026-11-15'])
})

test('historical artifacts and events survive run pruning and instance destruction', async t => {
  const f = await fixture(t)
  await f.store.mutate(s => { s.runs = []; s.instances = []; s.triggers = [] })
  await f.store.close(); f.store = await DurableAppState.create(f.root)
  assert.equal(f.store.read().artifacts.length, 1)
  assert.equal(f.store.read().events.length, 1)
})

test('corrupt, duplicate-key, unsafe JSON and oversized persisted files fail closed without rewriting them', async t => {
  const f = await fixture(t); await f.store.close()
  const statePath = join(f.root, 'state.json')
  const missing = seed(); Reflect.deleteProperty(missing.runs[0], 'callerKind')
  for (const bytes of [JSON.stringify(missing), '{"schemaVersion":1,"schemaVersion":1}', '{"__proto__":{}}', '{"x":1e999}', '{']) {
    await fs.writeFile(statePath, bytes)
    await assert.rejects(DurableAppState.create(f.root), { code: 'CORRUPT_STATE' })
    assert.equal(await fs.readFile(statePath, 'utf8'), bytes)
  }
  await fs.truncate(statePath, APP_LEDGER_LIMITS.bytes + 1)
  await assert.rejects(DurableAppState.create(f.root), { code: 'CORRUPT_STATE' })
})

test('same-process owner aliases and existing live PIDs are never stolen', async t => {
  const f = await fixture(t); const path = join(f.root, 'owner.json')
  const owner = await fs.readFile(path, 'utf8')
  await assert.rejects(DurableAppState.create(join(f.root, '.')), { code: 'RUNTIME_IN_USE' })
  assert.equal(await fs.readFile(path, 'utf8'), owner)
  await f.store.close()
  const live = JSON.stringify({ pid: process.pid, id: randomUUID() }); await fs.writeFile(path, live, { mode: 0o600 })
  await assert.rejects(DurableAppState.create(f.root), { code: 'RUNTIME_IN_USE' })
  assert.equal(await fs.readFile(path, 'utf8'), live)
})

test('stale owner recovery checks its generation again and preserves a replacement live owner', async t => {
  const f = await fixture(t); await f.store.close()
  const path = join(f.root, 'owner.json'); const deadPid = 2_147_483_647
  const stale = JSON.stringify({ pid: deadPid, id: randomUUID() }); const live = JSON.stringify({ pid: process.pid, id: randomUUID() })
  await fs.writeFile(path, stale, { mode: 0o600 })
  const kill = process.kill.bind(process); let swapped = false
  const patched = mock.method(process, 'kill', (pid: number, signal?: string | number) => {
    if (pid === deadPid) {
      if (!swapped) { swapped = true; renameSync(path, join(f.root, 'stale-owner')); writeFileSync(path, live, { mode: 0o600 }) }
      throw Object.assign(new Error('dead'), { code: 'ESRCH' })
    }
    return kill(pid, signal)
  })
  try { await assert.rejects(DurableAppState.create(f.root), { code: 'RUNTIME_IN_USE' }) } finally { patched.mock.restore() }
  assert.equal(await fs.readFile(path, 'utf8'), live)
})

test('verified dead-owner recovery succeeds under the profile singleton', async t => {
  const f = await fixture(t); await f.store.close(); const deadPid = 2_147_483_647
  const path = join(f.root, 'owner.json'); await fs.writeFile(path, JSON.stringify({ pid: deadPid, id: randomUUID() }), { mode: 0o600 })
  const kill = process.kill.bind(process)
  const patched = mock.method(process, 'kill', (pid: number, signal?: string | number) => { if (pid === deadPid) throw Object.assign(new Error('dead'), { code: 'ESRCH' }); return kill(pid, signal) })
  try { f.store = await DurableAppState.create(f.root) } finally { patched.mock.restore() }
  assert.equal(JSON.parse(await fs.readFile(path, 'utf8')).pid, process.pid)
  assert.equal(f.store.read().artifacts.length, 1)
})

test('lost ownership poisons writes and close never deletes another generation', async t => {
  const f = await fixture(t); const path = join(f.root, 'owner.json')
  await fs.rename(path, join(f.root, 'old-owner'))
  const other = JSON.stringify({ pid: process.pid, id: randomUUID() }); await fs.writeFile(path, other, { mode: 0o600 })
  await assert.rejects(f.store.mutate(() => undefined), { code: 'EFFECT_UNKNOWN' })
  assert.throws(() => f.store.read(), { code: 'EFFECT_UNKNOWN' })
  await f.store.close()
  assert.equal(await fs.readFile(path, 'utf8'), other)
})
