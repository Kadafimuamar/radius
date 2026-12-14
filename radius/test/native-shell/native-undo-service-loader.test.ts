import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createNativeUndoServiceLoader } from '../../src/main/features/tabs/native-undo-service-loader'

type Service = Awaited<ReturnType<Parameters<typeof createNativeUndoServiceLoader>[0]>>
function service(overrides: Partial<Service> = {}): Service {
  return { close: async () => ({ closed: true }), closeTabs: async () => ({
    closedTabIds: [], blockedTabIds: [], activeTabId: null, acceptedRevision: 1, acceptedLayoutRevision: 1, ids: [], results: {},
  }), execute: async () => {}, dispose: () => {}, ...overrides }
}

test('control: awaiting an already-resolved service repeats the captured active identity', async () => {
  let active = 20, calls = 0
  const native = service({ close: async id => {
    calls++
    if (id !== active) return { closed: false, reason: 'tab-no-longer-owned' }
    active--; return { closed: true }
  } })
  const loaded = Promise.resolve(native)
  const previousPolicy = async (id: number) => (await loaded).close(id, () => true)
  const requests = Array.from({ length: 20 }, () => previousPolicy(active))
  assert.equal(calls, 0, 'the await postpones every native mutation')
  const receipts = await Promise.all(requests)
  assert.equal(receipts.filter(receipt => receipt.closed).length, 1)
  assert.equal(active, 19)
})

test('prepared close commits every native selection before the next key, without waiting for undo storage', async () => {
  let active = 20, loads = 0
  const targets: number[] = [], finish: Array<() => void> = []
  const authorized = () => true
  const native = service({ close: (id, authorization, record) => {
    assert.equal(authorization, authorized)
    assert.equal(record, false)
    assert.equal(id, active, 'capture must match the authoritative native successor')
    targets.push(id); active--
    return new Promise(resolve => finish.push(() => resolve({ closed: true })))
  } })
  const loader = createNativeUndoServiceLoader(async () => { loads++; return native })
  await loader.load()
  const replies = Array.from({ length: 20 }, () => loader.close(active, authorized, false))
  assert.equal(active, 0, 'all native effects happen before any storage promise resolves')
  assert.deepEqual(targets, Array.from({ length: 20 }, (_, index) => 20 - index))
  assert.equal(loads, 1)
  finish.forEach(resolve => resolve())
  assert((await Promise.all(replies)).every(receipt => receipt.closed))
})

test('prepared batches preserve all native fences and invoke the service synchronously', async () => {
  let received: unknown[] | undefined
  const native = service({ closeTabs: (...args) => { received = args; return Promise.resolve({
    closedTabIds: [1], blockedTabIds: [], activeTabId: null, acceptedRevision: 5, acceptedLayoutRevision: 4, ids: [], results: { 1: { closed: true } },
  }) } })
  const loader = createNativeUndoServiceLoader(async () => native)
  await loader.load()
  const args: Parameters<Service['closeTabs']> = [[1], () => true, 4, 'model', 'layout', { '3': '{}' }, 3]
  const result = loader.closeTabs(...args)
  assert.deepEqual(received, args)
  assert.deepEqual((await result).closedTabIds, [1])
})

test('a blocked native close never advances selection or invents a successor in the loader', async () => {
  const targets: number[] = []
  const loader = createNativeUndoServiceLoader(async () => service({ close: async id => {
    targets.push(id); return { closed: false, reason: 'beforeunload-blocked' }
  } }))
  await loader.load()
  const receipts = await Promise.all(Array.from({ length: 20 }, () => loader.close(5, () => true)))
  assert.deepEqual(targets, Array(20).fill(5))
  assert(receipts.every(receipt => !receipt.closed && receipt.reason === 'beforeunload-blocked'))
})

test('cold non-input callers share initialization and retain their captured target and authorization', async () => {
  let ready!: (value: Service) => void, loads = 0
  const calls: number[] = [], authorized = () => false
  const loader = createNativeUndoServiceLoader(() => { loads++; return new Promise(resolve => { ready = resolve }) })
  const first = loader.close(7, authorized), second = loader.close(8, authorized)
  assert.deepEqual(calls, [])
  await Promise.resolve()
  ready(service({ close: async (id, check) => {
    calls.push(id); assert.equal(check, authorized); return { closed: check() }
  } }))
  assert.deepEqual(await Promise.all([first, second]), [{ closed: false }, { closed: false }])
  assert.deepEqual(calls, [7, 8]); assert.equal(loads, 1)
})

test('a failed load retries, while native rejection is preserved without replaying a command', async () => {
  let loads = 0, closes = 0
  const failure = Error('native rejection')
  const native = service({ close: async () => { closes++; throw failure } })
  const loader = createNativeUndoServiceLoader(async () => {
    if (++loads === 1) throw Error('load failed')
    return native
  })
  await assert.rejects(loader.load(), /load failed/)
  await loader.load()
  await assert.rejects(loader.close(1, () => true), error => error === failure)
  assert.equal(closes, 1); assert.equal(loads, 2)
})

test('browser readiness and close policy use the prepared service without a second await', () => {
  const source = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
  assert(/readyCapabilities: chromeStyle === 'browser' \? \['omnibox', 'recently-closed'\]/.test(source), 'prepare undo before accepting browser input')
  assert(/load: undo\.load/.test(source), 'registry owns disposal of the loaded service')
  assert(/closeTab: undo\.close,/.test(source), 'single close must not add an await')
  assert(/closeTabs: undo\.closeTabs,/.test(source), 'batch close must not add an await')
  assert(!/await loadUndo\(\)/.test(source), 'remove the old await on every close')
  assert(/onWindowClosed\(createdWindow, undo\.dispose\)/.test(source), 'dispose even when a cold policy caller loaded outside the registry')
})

test('disposal cancels queued initialization and rejects later native effects', async () => {
  let loads = 0
  const loader = createNativeUndoServiceLoader(async () => { loads++; return service() })
  const pending = loader.load()
  loader.dispose(); loader.dispose()
  await assert.rejects(pending, /disposed/)
  await assert.rejects(loader.load(), /disposed/)
  await assert.rejects(loader.close(1, () => true), /disposed/)
  await assert.rejects(loader.closeTabs([1], () => true), /disposed/)
  assert.equal(loads, 0)
})

test('a service arriving after disposal is released instead of being cached', async () => {
  let ready!: (value: Service) => void, releases = 0
  const loader = createNativeUndoServiceLoader(() => new Promise(resolve => { ready = resolve }))
  const pending = loader.load()
  await Promise.resolve()
  loader.dispose()
  ready(service({ dispose: () => { releases++ } }))
  await assert.rejects(pending, /disposed/)
  assert.equal(releases, 1)
})
