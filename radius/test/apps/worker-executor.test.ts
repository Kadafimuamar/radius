import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { AppContractError, type AppWorkerInput, type JsonValue } from '../../src/shared/apps/contract.ts'
import { QuickJsAppWorkerExecutor, type AppWorkerLimits } from '../../src/main/features/apps/worker-executor.ts'

// tsx is a declared Radius dev dependency and owns its esbuild dependency.
const { build } = createRequire(createRequire(import.meta.url).resolve('tsx'))('esbuild') as {
  build(options: Record<string, unknown>): Promise<{ metafile: { outputs: Record<string, { imports: { path: string }[] }> } }>
}

let directory: string
let workerUrl: URL
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'radius-quickjs-worker-'))
  workerUrl = pathToFileURL(join(directory, 'app-worker.cjs'))
  // Exercise the actual, bundled production worker from a directory with no
  // node_modules or WASM assets, not an in-process mock or a tsx worker loader.
  const { buildAppWorker } = await import(new URL('../../scripts/build-app-worker.mjs', import.meta.url).href) as {
    buildAppWorker(options: { rootDir: string; outDir: string }): Promise<{ outfile: string }>
  }
  const result = await buildAppWorker({ rootDir: fileURLToPath(new URL('../..', import.meta.url)), outDir: directory })
  assert.equal(result.outfile, fileURLToPath(workerUrl))
  assert.deepEqual(await readdir(directory), ['app-worker.cjs'])
})
after(async () => { if (directory) await rm(directory, { recursive: true, force: true }) })

function input(source: string, overrides: Partial<AppWorkerInput> = {}): AppWorkerInput {
  return {
    modules: { 'worker.js': source }, entry: 'worker.js', exportName: 'run', input: {},
    metadata: {
      runId: 'run-1', installationId: 'installation-1', instanceId: 'instance-1',
      configuration: { nested: { label: 'inbox' } }, logicalTime: '2026-11-16T00:00:00.000Z',
    },
    deadlineMs: Date.now() + 10_000,
    ...overrides,
  }
}
function executor(limits: Partial<AppWorkerLimits> = {}) { return new QuickJsAppWorkerExecutor({ workerUrl, limits }) }
const noHost = async (): Promise<JsonValue> => { throw new Error('Unexpected host operation') }
const signal = () => new AbortController().signal
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
async function rejectsGuest(source: string, code: string, limits: Partial<AppWorkerLimits> = {}, overrides: Partial<AppWorkerInput> = {}) {
  const worker = executor(limits)
  await assert.rejects(worker.execute(input(source, overrides), noHost, signal()), { code })
  assert.equal(worker.activeWorkerCount, 0, 'a terminal rejection must observe worker termination')
}

test('composes async host operations with local modules and readonly metadata', async () => {
  const worker = executor()
  const calls: [string, unknown][] = []
  const request = input('', {
    input: { value: 7 },
    modules: {
      'worker.js': `import { increment } from './lib/math.js';
        export async function run(input, context) {
          const before = await context.host.call('storage.get', {});
          const value = increment(before.value + input.value);
          const after = await context.host.call('storage.put', { value, revision: before.revision });
          return { ...after, runId: context.metadata.runId, label: context.configuration.nested.label,
            immutable: Object.isFrozen(context) && Object.isFrozen(context.metadata) && Object.isFrozen(context.configuration.nested),
            aborted: context.signal.aborted };
        }`,
      'lib/math.js': 'export const increment = value => value + 1;',
    },
  })
  assert.deepEqual(await worker.execute(request, async (method, args): Promise<JsonValue> => {
    calls.push([method, args])
    return method === 'storage.get' ? { value: 3, revision: 1 } : { revision: 2 }
  }, signal()), { revision: 2, runId: 'run-1', label: 'inbox', immutable: true, aborted: false })
  assert.deepEqual(calls, [['storage.get', {}], ['storage.put', { value: 11, revision: 1 }]])
  assert.equal(worker.activeWorkerCount, 0)
})

test('top-level await and dynamic local imports resume on the bounded job pump', async () => {
  const result = await executor().execute(input('', { modules: {
    'worker.js': `import { value } from './lib/value.mjs';
      const initial = await Promise.resolve(value);
      export async function run() { const other = await import('./lib/other.js'); return initial + other.value; }`,
    'lib/value.mjs': 'export const value = await Promise.resolve(4);',
    'lib/other.js': `import { number } from './nested.js'; export const value = number;`,
    'lib/nested.js': 'export const number = 5;',
  } }), noHost, signal())
  assert.equal(result, 9)
})

test('a cjs package filename still uses guest ESM, never the Node module loader', async () => {
  assert.equal(await executor().execute(input('', { modules: {
    'worker.js': `import { value } from './value.cjs'; export function run() { return value; }`,
    'value.cjs': 'export const value = 42;',
  } }), noHost, signal()), 42)
  await rejectsGuest('', 'INVALID_ARGUMENT', {}, {
    entry: 'worker.cjs', modules: { 'worker.cjs': 'module.exports.run = () => require("node:fs");' },
  })
})

test('guest constructors and bridge prototypes provide no ambient Node or web authority', async () => {
  const result = await executor().execute(input(`export async function run(input, context) {
    const names = ['process', 'require', 'Buffer', 'module', 'fetch', 'WebSocket', 'XMLHttpRequest',
      'window', 'document', 'Deno', 'Bun', 'std', 'os', 'loadScript', 'setTimeout', 'setInterval'];
    const authority = names.map(name => typeof globalThis[name]);
    const fromConstructor = context.host.call.constructor('return typeof process')();
    const fromFunction = ({}).constructor.constructor('return typeof require')();
    return { authority, fromConstructor: await fromConstructor, fromFunction,
      nullHostPrototype: Object.getPrototypeOf(context.host) === null,
      nativeBridgeGlobal: typeof globalThis.bridge, wasm: typeof WebAssembly };
  }`), noHost, signal())
  assert.deepEqual(result, {
    authority: Array(16).fill('undefined'), fromConstructor: 'undefined', fromFunction: 'undefined',
    nullHostPrototype: true, nativeBridgeGlobal: 'undefined', wasm: 'undefined',
  })
})

test('metadata is a deep immutable JSON copy and guest intrinsics cannot replace serialization', async () => {
  const request = input(`export async function run(input, context) {
    let protectedValue = false;
    try { context.metadata.configuration.nested.label = 'changed'; } catch { protectedValue = true; }
    JSON.stringify = () => '"forged"'; JSON.parse = () => ({ forged: true });
    Object.keys = () => []; Array.prototype.join = () => 'forged';
    input.original = 'changed';
    return { protectedValue, label: context.configuration.nested.label, value: await context.host.call('read', {}) };
  }`, { input: { original: 'original' } })
  assert.deepEqual(await executor().execute(request, async () => ({ answer: 42 }), signal()), {
    protectedValue: true, label: 'inbox', value: { answer: 42 },
  })
  assert.deepEqual(request.input, { original: 'original' })
})

for (const specifier of ['https://example.invalid/evil.js', 'node:fs', 'fs', 'other.js', '/tmp/evil.js', '../evil.js', './dir/../evil.js', './%2e%2e/evil.js', './dir//evil.js', './evil.js?x=1']) {
  test(`rejects static and dynamic import ${JSON.stringify(specifier)}`, async () => {
    await rejectsGuest(`import value from ${JSON.stringify(specifier)}; export function run() { return value; }`, 'INVALID_ARGUMENT')
    await rejectsGuest(`export async function run() { return await import(${JSON.stringify(specifier)}); }`, 'INVALID_ARGUMENT')
  })
}

test('missing modules, invalid entry paths, and missing exports fail closed', async () => {
  await rejectsGuest(`import './missing.js'; export function run() { return true; }`, 'INVALID_ARGUMENT')
  await rejectsGuest('export const other = 1;', 'INVALID_ARGUMENT')
  await rejectsGuest('export function run() { return true; }', 'INVALID_ARGUMENT', {}, { entry: '../worker.js' })
  await rejectsGuest('', 'INVALID_ARGUMENT', {}, { modules: { '../worker.js': 'export const run = () => true;' } })
})

for (const expression of ['undefined', 'NaN', 'Infinity', '1n', '() => 1', 'new Date()', '({ get value() { while (true) {} } })', '(()=>{ const a={}; a.self=a; return a; })()']) {
  test(`rejects non-JSON result: ${expression.slice(0, 40)}`, async () => {
    await rejectsGuest(`export function run() { return ${expression}; }`, 'INVALID_ARGUMENT')
  })
}

test('input, module and output byte limits are enforced', async () => {
  await rejectsGuest('export function run() { return 1; }', 'LIMIT_EXCEEDED', { inputBytes: 16 }, { input: { value: 'x'.repeat(20) } })
  await rejectsGuest('export function run() { return 1; }', 'LIMIT_EXCEEDED', { moduleBytes: 16 })
  await rejectsGuest('export function run() { return "x".repeat(100); }', 'LIMIT_EXCEEDED', { outputBytes: 32 })
  await rejectsGuest('export function run() { return "界".repeat(20); }', 'LIMIT_EXCEEDED', { outputBytes: 32 })
  await rejectsGuest('export function run() { return Array(100).fill(1); }', 'LIMIT_EXCEEDED', { outputBytes: 32 })
})

test('accessors in input are rejected without invocation', async () => {
  let invoked = false
  const value = Object.defineProperty({}, 'secret', { enumerable: true, get() { invoked = true; return 'secret' } })
  await rejectsGuest('export function run(input) { return input; }', 'INVALID_ARGUMENT', {}, { input: value })
  assert.equal(invoked, false)
})

test('infinite synchronous CPU is interrupted independently of wall time', async () => {
  const started = performance.now()
  await rejectsGuest('export function run() { while (true) {} }', 'LIMIT_EXCEEDED', { cpuMs: 50 })
  assert.ok(performance.now() - started < 5_000)
})

test('module initialization and hostile exception getters remain under the CPU budget', async () => {
  await rejectsGuest('while (true) {} export function run() { return null; }', 'LIMIT_EXCEEDED', { cpuMs: 50 })
  await rejectsGuest('export function run() { throw { get message() { while (true) {} } }; }', 'LIMIT_EXCEEDED', { cpuMs: 50 })
})

test('allocation exhaustion is bounded by the QuickJS heap', async () => {
  const worker = executor()
  await assert.rejects(worker.execute(input('export function run() { return new ArrayBuffer(8 * 1024 * 1024).byteLength; }', {
    memoryLimitBytes: 2 * 1024 * 1024,
  }), noHost, signal()), { code: 'LIMIT_EXCEEDED', message: /out of memory/ })
  assert.equal(worker.activeWorkerCount, 0)
})

test('WASM linear memory has its own hard ceiling outside the QuickJS heap', async () => {
  const worker = executor({ wasmMemoryBytes: 16 * 1024 * 1024 })
  // Below the default 32 MiB guest heap, above this isolate's entire 16 MiB
  // linear memory: this must fail even if QuickJS would permit the allocation.
  await assert.rejects(worker.execute(input('export function run() { return new ArrayBuffer(20 * 1024 * 1024).byteLength; }'), noHost, signal()), {
    code: 'LIMIT_EXCEEDED', message: /out of memory/,
  })
  assert.equal(worker.activeWorkerCount, 0)
})

test('recursive guest stack growth is bounded', async () => {
  await rejectsGuest('function recurse() { return 1 + recurse(); } export function run() { return recurse(); }', 'LIMIT_EXCEEDED', { stackBytes: 64 * 1024 })
})

test('infinite microtasks exhaust a finite pending-job budget', async () => {
  await rejectsGuest('export async function run() { while (true) await Promise.resolve(); }', 'LIMIT_EXCEEDED', { pendingJobs: 40 })
})

test('unsettled handler and module promises hit the parent wall deadline', async () => {
  await rejectsGuest('export async function run() { await new Promise(() => {}); }', 'DEADLINE_EXCEEDED', { wallTimeMs: 250 })
  await rejectsGuest('await new Promise(() => {}); export function run() { return true; }', 'DEADLINE_EXCEEDED', { wallTimeMs: 250 })
})

test('already cancelled or expired work never creates a worker', async () => {
  const worker = executor()
  const controller = new AbortController(); controller.abort()
  await assert.rejects(worker.execute(input('export function run() {}'), noHost, controller.signal), { code: 'CANCELLED' })
  await assert.rejects(worker.execute(input('export function run() {}', { deadlineMs: Date.now() - 1 }), noHost, signal()), { code: 'DEADLINE_EXCEEDED' })
  const deadline = new AbortController(); deadline.abort(new AppContractError('DEADLINE_EXCEEDED', 'Deadline'))
  await assert.rejects(worker.execute(input('export function run() {}'), noHost, deadline.signal), { code: 'DEADLINE_EXCEEDED' })
  assert.equal(worker.activeWorkerCount, 0)
})

test('cancel one run while its sibling completes in an independent realm', async () => {
  const worker = executor()
  const started = deferred<void>()
  const response = deferred<JsonValue>()
  const controller = new AbortController()
  const cancelled = worker.execute(input(`export async function run(input, context) {
    globalThis.siblingState = 'polluted'; await context.host.call('wait', {}); return 1;
  }`), () => { started.resolve(); return response.promise }, controller.signal)
  const rejection = assert.rejects(cancelled, { code: 'CANCELLED' })
  await started.promise
  const sibling = worker.execute(input(`export async function run() { await Promise.resolve(); return typeof siblingState; }`), noHost, signal())
  controller.abort()
  await rejection
  assert.equal(await sibling, 'undefined')
  assert.equal(worker.activeWorkerCount, 0)
  response.resolve(null)
})

test('cancellation terminates a busy guest without waiting for its interrupt budget', async () => {
  const worker = executor()
  const started = deferred<void>()
  const controller = new AbortController()
  const running = worker.execute(input(`export async function run(input, context) {
    await context.host.call('started', {}); while (true) {}
  }`), async () => { started.resolve(); return null }, controller.signal)
  const rejection = assert.rejects(running, { code: 'CANCELLED' })
  await started.promise
  await new Promise((resolve) => setTimeout(resolve, 25))
  controller.abort()
  await rejection
  assert.equal(worker.activeWorkerCount, 0)
})

for (const rejectLate of [false, true]) {
  test(`late host ${rejectLate ? 'rejections' : 'responses'} cannot resume a cancelled guest or trigger follow-up effects`, async () => {
    const worker = executor()
    const started = deferred<void>(), response = deferred<JsonValue>()
    const controller = new AbortController()
    const calls: string[] = []
    const running = worker.execute(input(`export async function run(input, context) {
      try { await context.host.call('first', {}); } catch {}
      await context.host.call('forbidden.late', {}); return true;
    }`), (method) => { calls.push(method); started.resolve(); return response.promise }, controller.signal)
    const rejection = assert.rejects(running, { code: 'CANCELLED' })
    await started.promise
    controller.abort()
    await rejection
    let inspected = false
    if (rejectLate) response.reject(new Error('late native error'))
    else response.resolve(Object.defineProperty({}, 'value', { enumerable: true, get() { inspected = true; return 1 } }))
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(calls, ['first'])
    assert.equal(inspected, false)
    assert.equal(worker.activeWorkerCount, 0)
  })
}

test('bounds pending host calls, sequential host calls, request sizes and aggregate traffic', async () => {
  const pending = executor({ pendingHostCalls: 2 })
  await assert.rejects(pending.execute(input(`export async function run(input, context) {
    await Promise.all([1,2,3].map(i => context.host.call('wait', { i })));
  }`), () => new Promise(() => {}), signal()), { code: 'LIMIT_EXCEEDED' })
  const sequential = executor({ hostCalls: 2 })
  await assert.rejects(sequential.execute(input(`export async function run(input, context) {
    for (let i=0; i<3; i++) await context.host.call('read', {}); return true;
  }`), async () => null, signal()), { code: 'LIMIT_EXCEEDED' })
  const request = executor({ hostRequestBytes: 16 })
  let effects = 0
  await assert.rejects(request.execute(input(`export async function run(input, context) {
    return await context.host.call('write', { value: 'x'.repeat(30) });
  }`), async () => { effects++; return null }, signal()), { code: 'LIMIT_EXCEEDED' })
  assert.equal(effects, 0)
  const traffic = executor({ totalHostBytes: 120 })
  await assert.rejects(traffic.execute(input(`export async function run(input, context) {
    for (let i=0; i<4; i++) await context.host.call('read', {}); return true;
  }`), async () => 'x'.repeat(50), signal()), { code: 'LIMIT_EXCEEDED' })
  for (const worker of [pending, sequential, request, traffic]) assert.equal(worker.activeWorkerCount, 0)
})

test('oversized host responses fail closed and host errors are guest-only JSON', async () => {
  const worker = executor({ hostResponseBytes: 80 })
  await assert.rejects(worker.execute(input(`export async function run(input, context) { return await context.host.call('read', {}); }`), async () => 'x'.repeat(100), signal()), { code: 'LIMIT_EXCEEDED' })
  assert.deepEqual(await executor().execute(input(`export async function run(input, context) {
    try { await context.host.call('denied', {}); } catch (error) {
      return { code: error.code, message: error.message, native: error.constructor.constructor('return typeof process')() };
    }
  }`), async () => { throw new AppContractError('PERMISSION_DENIED', 'Grant revoked') }, signal()), { code: 'PERMISSION_DENIED', message: 'Grant revoked', native: 'undefined' })
  await assert.rejects(executor().execute(input(`export async function run(input, context) {
    return await context.host.call('denied', {});
  }`), async () => { throw new AppContractError('PERMISSION_DENIED', 'Grant revoked') }, signal()), { code: 'PERMISSION_DENIED' })
  await assert.rejects(executor().execute(input(`export async function run(input, context) {
    return await context.host.call('storage.compareAndSet', { expectedRevision: 0, value: null });
  }`), async () => { throw new AppContractError('REVISION_CONFLICT', 'State changed') }, signal()), { code: 'REVISION_CONFLICT' })
})

test('a handler cannot report success with detached host operations', async () => {
  const worker = executor()
  await assert.rejects(worker.execute(input(`export function run(input, context) {
    context.host.call('detached', {}); return true;
  }`), () => new Promise(() => {}), signal()), { code: 'INVALID_ARGUMENT' })
  assert.equal(worker.activeWorkerCount, 0)
})

test('host policy limits cannot be enlarged by executor options or worker input', async () => {
  assert.throws(() => executor({ cpuMs: Infinity }), { code: 'LIMIT_EXCEEDED' })
  assert.throws(() => executor({ memoryLimitBytes: 1024 * 1024 * 1024 }), { code: 'LIMIT_EXCEEDED' })
  await rejectsGuest('export function run() { return true; }', 'LIMIT_EXCEEDED', {}, { memoryLimitBytes: 1024 * 1024 * 1024 })
})

test('production URL resolution loads its sibling bundled worker and fails closed when absent', async () => {
  const output = join(directory, 'executor.mjs')
  await build({
    entryPoints: [fileURLToPath(new URL('../../src/main/features/apps/worker-executor.ts', import.meta.url))],
    outfile: output, bundle: true, platform: 'node', format: 'esm', target: 'node20',
  })
  const bundled = await import(pathToFileURL(output).href) as typeof import('../../src/main/features/apps/worker-executor.ts')
  const worker = new bundled.QuickJsAppWorkerExecutor()
  assert.equal(await worker.execute(input('export function run() { return 42; }'), noHost, signal()), 42)
  assert.equal(worker.activeWorkerCount, 0)
  const missing = new QuickJsAppWorkerExecutor({ workerUrl: pathToFileURL(join(directory, 'missing.cjs')) })
  await assert.rejects(missing.execute(input('globalThis.executed = true; export function run() { return 42; }'), noHost, signal()), { code: 'CAPABILITY_UNAVAILABLE' })
  assert.equal(missing.activeWorkerCount, 0)
})
