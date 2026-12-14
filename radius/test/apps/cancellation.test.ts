import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'

import { RadiusAppRuntime } from '../../src/main/features/apps/runtime.ts'
import {
  AppContractError,
  type AppCapturedContext,
  type AppInstallation,
  type AppManifest,
  type AppPrincipal,
  type AppRun,
  type AppWorkerExecutor,
  type JsonObject,
  type JsonValue,
} from '../../src/shared/apps/contract.ts'

const user: AppPrincipal = { kind: 'user', id: 'cancellation-test-user' }
const target: AppCapturedContext = {
  tabId: 'fixture-tab', windowId: 'fixture-window', documentId: 'fixture-document',
  title: 'Captured test tab', url: 'https://fixture.invalid/',
}
const emptySchema = { type: 'object', properties: {}, additionalProperties: false }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}

async function bounded<T>(promise: Promise<T>, label: string, timeoutMs = 1500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${timeoutMs} ms`)), timeoutMs)
      }),
    ])
  } finally { if (timer) clearTimeout(timer) }
}

/** Real runtime, bundle admission, authorization, effect journal and durable
 * ledger. Only the worker and native UI port are fake: no QuickJS build, actual
 * tab manipulation, provider, or Electron/display access is needed here.
 */
async function fixture(t: TestContext, options: {
  hostDrainMs?: number
  unknownTermination?: boolean
  startHostCall?: boolean
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'radius-app-cancellation-'))
  const source = join(root, 'source')
  const releaseNative = deferred<void>()
  const nativeEntered = deferred<void>()
  const executorStarted = deferred<void>()
  const executorAborted = deferred<void>()
  const hostCalls: Promise<void>[] = []
  const order: string[] = []
  // Cleanup is registered before creation, so it must also handle create() failing.
  // eslint-disable-next-line prefer-const
  let runtime: RadiusAppRuntime | undefined
  let executorSignal: AbortSignal | undefined
  let completedSplits = 0
  let executorCalls = 0

  t.after(async () => {
    // Even a failing assertion must release the fake native operation before
    // closing its real ledger; otherwise a late journal write could outlive it.
    releaseNative.resolve()
    await Promise.allSettled(hostCalls)
    try { await runtime?.close() }
    finally { await rm(root, { recursive: true, force: true }) }
  })

  const worker: AppWorkerExecutor = {
    execute(_input, call, signal) {
      executorCalls++
      executorSignal = signal
      executorStarted.resolve()
      return new Promise<JsonValue>((resolve, reject) => {
        let stopped = false
        const abort = () => {
          stopped = true
          order.push('executor-aborted')
          // Use a foreign/native Error, not AppContractError, to exercise the
          // code-preservation boundary at the same time as signal cancellation.
          reject(options.unknownTermination
            ? Object.assign(new Error('Fixture could not confirm native termination'), { code: 'EFFECT_UNKNOWN' })
            : signal.reason ?? new AppContractError('CANCELLED', 'Fixture worker stopped'))
          executorAborted.resolve()
        }
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) { signal.removeEventListener('abort', abort); abort(); return }
        if (options.startHostCall === false) return

        // Deliberately do NOT await this callback before rejecting the worker
        // on abort. Real worker termination does not stop an in-flight host RPC.
        hostCalls.push(call('tabs.split', { direction: 'right' }).then(
          () => {
            order.push('host-call-settled')
            signal.removeEventListener('abort', abort)
            if (!stopped) resolve({})
          },
          error => {
            order.push('host-call-settled')
            signal.removeEventListener('abort', abort)
            if (!stopped) reject(error)
          },
        ))
      })
    },
  }

  await mkdir(source)
  const manifest: AppManifest = {
    schemaVersion: 2, apiVersion: 'radius.apps/1',
    id: 'dev.radius.cancellation-test', name: 'Cancellation fixture', version: '1.0.0',
    worker: { entry: 'worker.js' }, instances: { mode: 'none', stateSchemaVersion: 1 },
    configurationSchema: emptySchema,
    requires: { layout: { capability: 'tabs.layout', scope: { target: 'invocation' } } },
    provides: {
      actions: {
        split: { title: 'Split captured tab', contexts: ['tab'], inputSchema: emptySchema,
          outputSchema: emptySchema, requires: ['layout'], implementation: { kind: 'handler', export: 'split' } },
      },
      views: {}, events: {}, triggers: {},
    },
  }
  await writeFile(join(source, 'radius-app.json'), JSON.stringify(manifest))
  await writeFile(join(source, 'worker.js'), 'export async function split() { return {} }')
  runtime = await RadiusAppRuntime.create({
    root: join(root, 'runtime'), worker,
    ...(options.hostDrainMs === undefined ? {} : { hostDrainMs: options.hostDrainMs }),
    host: {
      captureContext: async () => ({ ...target }),
      validateContext: async context => {
        assert.deepEqual(context, target)
        return true
      },
      splitTab: async (context, direction, signal) => {
        assert.deepEqual(context, target)
        assert.equal(direction, 'right')
        assert.equal(signal, executorSignal)
        order.push('native-entered')
        nativeEntered.resolve()
        // Model an already-dispatched native operation that cannot be withdrawn.
        // It still finishes after cancellation, so the runtime must drain it.
        await releaseNative.promise
        completedSplits++
        order.push('native-completed')
        return { splitId: 'fixture-split' }
      },
    },
  })
  const app = runtime
  const installation = await app.dispatch(user, 'apps.install', { path: source, grants: ['layout'] }) as unknown as AppInstallation
  const context = await app.dispatch(user, 'contexts.create', { tabId: target.tabId, windowId: target.windowId }) as JsonObject
  const run = await app.dispatch(user, 'apps.invoke', {
    installationId: installation.id, action: 'split', input: {},
    contextHandle: context.contextHandle, idempotencyKey: 'one-admitted-split',
  }) as unknown as AppRun
  await bounded(executorStarted.promise, 'Worker start')
  if (options.startHostCall !== false) await bounded(nativeEntered.promise, 'Native split dispatch')

  const receipt = async () => await app.dispatch(user, 'runs.get', { runId: run.id }) as unknown as AppRun
  const cancel = () => {
    const promise = app.dispatch(user, 'runs.cancel', { runId: run.id }).then(result => {
      order.push('cancel-returned')
      return result as unknown as AppRun
    })
    void promise.catch(() => {}) // Awaited by the test; keep failed assertions leak-free.
    return promise
  }
  return { app, run, receipt, cancel, order, releaseNative, executorAborted,
    settleHostCalls: () => Promise.all(hostCalls),
    get completedSplits() { return completedSplits },
    get executorCalls() { return executorCalls },
  }
}

test('cancel waits for a delayed native split before publishing a cancelled receipt', { timeout: 5000 }, async t => {
  const f = await fixture(t) // Exercise the production default drain budget.
  const cancelled = f.cancel()
  await bounded(f.executorAborted.promise, 'Worker cancellation')
  await delay(50)

  assert.equal(f.order.includes('cancel-returned'), false, 'worker rejection alone must not acknowledge cancellation')
  const draining = await f.receipt()
  assert.equal(draining.status, 'cancelling')
  assert.equal(draining.finishedAt, undefined)
  assert.deepEqual(draining.effects.map(effect => [effect.method, effect.status]), [['tabs.split', 'unknown']])
  assert.equal(f.completedSplits, 0)

  f.releaseNative.resolve()
  const response = await bounded(cancelled, 'Drained cancellation')
  assert.equal(response.status, 'cancelled')
  const receipt = await f.receipt()
  assert.equal(receipt.status, 'cancelled')
  assert.equal(receipt.error?.code, 'CANCELLED')
  assert.ok(receipt.finishedAt)
  assert.equal(receipt.result, undefined)
  assert.deepEqual(receipt.effects.map(effect => [effect.method, effect.status]), [['tabs.split', 'committed']])
  assert.equal(f.completedSplits, 1)
  assert.equal(f.executorCalls, 1)
  assert.ok(f.order.indexOf('native-completed') < f.order.indexOf('cancel-returned'))
  assert.ok(f.order.indexOf('host-call-settled') < f.order.indexOf('cancel-returned'))
})

test('bounded host drain expiry records interrupted/EFFECT_UNKNOWN, never cancelled', { timeout: 5000 }, async t => {
  const hostDrainMs = 100
  const f = await fixture(t, { hostDrainMs })
  const started = performance.now()
  const cancelled = f.cancel()
  await bounded(f.executorAborted.promise, 'Worker cancellation')
  const response = await bounded(cancelled, 'Bounded host drain', 1500)
  assert.ok(performance.now() - started >= hostDrainMs / 2, 'must actually wait for the unresolved host operation')
  assert.equal(response.status, 'interrupted')
  assert.equal(response.error?.code, 'EFFECT_UNKNOWN')
  assert.equal(f.completedSplits, 0)
  const interrupted = await f.receipt()
  assert.equal(interrupted.status, 'interrupted')
  assert.equal(interrupted.error?.code, 'EFFECT_UNKNOWN')
  assert.ok(interrupted.finishedAt)
  assert.deepEqual(interrupted.effects.map(effect => [effect.method, effect.status]), [['tabs.split', 'unknown']])

  // Late reconciliation may mark the effect committed, but cannot rewrite the
  // already-reported uncertain run as successfully cancelled or run it again.
  f.releaseNative.resolve()
  await bounded(f.settleHostCalls(), 'Late host reconciliation')
  const reconciled = await f.receipt()
  assert.equal(reconciled.status, 'interrupted')
  assert.equal(reconciled.error?.code, 'EFFECT_UNKNOWN')
  assert.deepEqual(reconciled.effects.map(effect => [effect.method, effect.status]), [['tabs.split', 'committed']])
  assert.equal(f.completedSplits, 1)
  assert.equal(f.executorCalls, 1)
})

test('unknown native termination wins over simultaneous cancel even after host work drains', { timeout: 5000 }, async t => {
  const f = await fixture(t, { unknownTermination: true })
  const cancelled = f.cancel()
  await bounded(f.executorAborted.promise, 'Unknown worker termination')
  assert.equal(f.completedSplits, 0)
  f.releaseNative.resolve()
  await bounded(f.settleHostCalls(), 'Host drain despite unknown worker termination')
  const response = await bounded(cancelled, 'Uncertain cancellation')
  assert.equal(response.status, 'interrupted')
  const receipt = await f.receipt()
  assert.equal(receipt.status, 'interrupted')
  assert.equal(receipt.error?.code, 'EFFECT_UNKNOWN', 'CANCELLED from the signal must not replace the executor error')
  assert.deepEqual(receipt.effects.map(effect => [effect.method, effect.status]), [['tabs.split', 'committed']])
  assert.equal(f.completedSplits, 1)
  assert.equal(f.executorCalls, 1)
})

test('unknown termination with no pending host calls still cannot become cancelled', { timeout: 5000 }, async t => {
  const f = await fixture(t, { unknownTermination: true, startHostCall: false, hostDrainMs: 100 })
  const response = await bounded(f.cancel(), 'Unknown termination without host work')
  await bounded(f.executorAborted.promise, 'Executor abort observation')
  assert.equal(response.status, 'interrupted')
  const receipt = await f.receipt()
  assert.equal(receipt.error?.code, 'EFFECT_UNKNOWN')
  assert.equal(receipt.status, 'interrupted')
  assert.deepEqual(receipt.effects, [])
  assert.equal(f.completedSplits, 0)
  assert.equal(f.executorCalls, 1)
})
