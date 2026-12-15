import assert from 'node:assert/strict'
import test from 'node:test'
import { createHostProductLifecyclePort } from '../../src/preload/lib/host-product-lifecycle'
import { installHostProductLifecycle } from '../../src/renderer/browser-runtime/host-product-lifecycle'
import type { HostProductLifecycleHandlers, HostProductLifecyclePort } from '../../src/shared/browser-runtime/host-product-lifecycle'

function fixture(product: HostProductLifecycleHandlers) {
  let native!: HostProductLifecycleHandlers, installs = 0
  const port = createHostProductLifecyclePort({ isRestorableHostRecovery: false, setRestorableHostLifecycleHandlers: handlers => {
    assert.equal(++installs, 1)
    native = handlers
  } })
  installHostProductLifecycle(port, product)
  return { native, installs }
}

test('product preparation receives a local signal and the exact native byte limit', async () => {
  const bytes = new Uint8Array([1, 2, 255]), source = new AbortController()
  const f = fixture({ prepare: ({ signal, maximumBytes }) => {
    assert(signal instanceof AbortSignal)
    assert.notEqual(signal, source.signal)
    assert.equal(signal.aborted, false)
    assert.equal(maximumBytes, 4194304)
    return bytes
  }, abort() {}, restore() {} })
  assert.equal(await f.native.prepare({ signal: source.signal, maximumBytes: 4194304 }), bytes)
  assert.equal(f.installs, 1)
})

for (const early of [false, true]) {
  test(`native cancellation reaches the product signal; already cancelled=${early}`, async () => {
    const source = new AbortController()
    if (early) source.abort()
    let productSignal!: AbortSignal, finish!: () => void
    const f = fixture({ prepare: ({ signal }) => {
      productSignal = signal
      return new Promise(resolve => { finish = () => resolve(null) })
    }, abort() {}, restore() {} })
    const pending = f.native.prepare({ signal: source.signal, maximumBytes: 20 })
    assert.equal(productSignal.aborted, early)
    source.abort()
    assert.equal(productSignal.aborted, true)
    finish(); assert.equal(await pending, null)
  })
}

test('settled preparation releases cancellation subscriptions and does not expose the native signal', async () => {
  let native!: HostProductLifecycleHandlers
  const port = createHostProductLifecyclePort({ isRestorableHostRecovery: false, setRestorableHostLifecycleHandlers: handlers => { native = handlers } })
  let subscribe!: Parameters<Parameters<HostProductLifecyclePort['install']>[0]['prepare']>[0]['onAbort']
  let callbacks = 0
  port.install({ prepare: async options => {
    assert.deepEqual(Object.keys(options).sort(), ['maximumBytes', 'onAbort'])
    subscribe = options.onAbort
    options.onAbort(() => { callbacks++ })
    return new Uint8Array()
  }, abort() {}, restore() {} })
  const source = new AbortController()
  await native.prepare({ signal: source.signal, maximumBytes: 20 })
  source.abort()
  assert.equal(callbacks, 0)
  assert.throws(() => subscribe(() => {}), /already settled/)
})

test('rejection preserves failure and releases its abort callback', async () => {
  const source = new AbortController(), failure = new Error('cannot checkpoint')
  let signal!: AbortSignal
  const f = fixture({ prepare: options => { signal = options.signal; throw failure }, abort() {}, restore() {} })
  await assert.rejects(Promise.resolve(f.native.prepare({ signal: source.signal, maximumBytes: 20 })), error => error === failure)
  source.abort()
  assert.equal(signal.aborted, false)
})

test('abort and restore acknowledgements wait for actual product completion and propagate failures', async () => {
  let resume!: () => void, restore!: () => void
  const bytes = new Uint8Array([9, 8, 7])
  const f = fixture({ prepare: () => null,
    abort: () => new Promise<void>(resolve => { resume = resolve }),
    restore: checkpoint => { assert.equal(checkpoint, bytes); return new Promise<void>(resolve => { restore = resolve }) },
  })
  let resumed = false, restored = false
  const aborting = Promise.resolve(f.native.abort()).then(() => { resumed = true })
  const restoring = Promise.resolve(f.native.restore(bytes)).then(() => { restored = true })
  await Promise.resolve()
  assert.equal(resumed || restored, false)
  resume(); await aborting; assert.equal(restored, false)
  restore(); await restoring; assert.equal(restored, true)
  const failure = new Error('restore failed')
  const bad = fixture({ prepare: () => null, abort() { throw failure }, restore() { throw failure } })
  assert.throws(() => bad.native.abort(), error => error === failure)
  assert.throws(() => bad.native.restore(bytes), error => error === failure)
})

test('installing a transport never opts a host into retirement and missing native support fails clearly', () => {
  const product = { prepare: async () => null, abort() {}, restore() {} }
  let installed = 0
  const port = createHostProductLifecyclePort({ isRestorableHostRecovery: false, setRestorableHostLifecycleHandlers() { installed++ } })
  assert.equal(installed, 1)
  port.install(product)
  assert.equal(installed, 1)
  assert.throws(() => createHostProductLifecyclePort({} as never).install(product), /paired Electron/)
  assert.throws(() => createHostProductLifecyclePort({ setRestorableHostLifecycleHandlers() {
    assert.fail('Do not enable retirement on a fork without pre-startup recovery identity')
  } } as never).install(product), /paired Electron/)
  assert.throws(() => port.install({} as never), /All product/)
})

test('preload receives cold restore before renderer installation without acknowledging it early', async () => {
  let native: HostProductLifecycleHandlers | undefined
  const port = createHostProductLifecyclePort({
    isRestorableHostRecovery: true,
    setRestorableHostLifecycleHandlers(handlers) { native = handlers },
  })
  assert(native, 'Preload must register before application code is evaluated')
  assert.equal(port.isRecovery, true)
  const checkpoint = new Uint8Array([2, 4, 6])
  let acknowledged = false, calls = 0, finish!: () => void
  const pending = Promise.resolve(native.restore(checkpoint)).then(() => { acknowledged = true })
  assert.throws(() => port.install({} as never), /All product/)
  await Promise.resolve()
  assert.equal(acknowledged, false)
  port.install({ prepare: async () => null, abort() {}, restore(bytes) {
    assert.equal(bytes, checkpoint)
    calls++
    return new Promise<void>(resolve => { finish = resolve })
  } })
  await Promise.resolve()
  assert.equal(calls, 1)
  assert.equal(acknowledged, false)
  finish(); await pending
  assert.equal(acknowledged, true)
})

test('uninitialized product declines preparation and aborts without waiting for application startup', async () => {
  let native: HostProductLifecycleHandlers | undefined
  const port = createHostProductLifecyclePort({
    isRestorableHostRecovery: false,
    setRestorableHostLifecycleHandlers(handlers) { native = handlers },
  })
  assert(native)
  assert.equal(port.isRecovery, false)
  assert.equal(await native.prepare({ signal: new AbortController().signal, maximumBytes: 16 }), null)
  await native.abort()
  let preparations = 0
  port.install({ prepare: async () => { preparations++; return new Uint8Array() }, abort() {}, restore() {} })
  await native.prepare({ signal: new AbortController().signal, maximumBytes: 16 })
  assert.equal(preparations, 1)
  assert.throws(() => port.install({ prepare: async () => null, abort() {}, restore() {} }), /already installed/)
})

test('early restore propagates rejection and permits a later native retry with the installed product', async () => {
  let native: HostProductLifecycleHandlers | undefined
  const port = createHostProductLifecyclePort({
    isRestorableHostRecovery: true,
    setRestorableHostLifecycleHandlers(handlers) { native = handlers },
  })
  assert(native)
  const failure = new Error('fresh metadata unavailable')
  const pending = Promise.resolve(native.restore(new Uint8Array()))
  const rejected = assert.rejects(pending, error => error === failure)
  let attempts = 0
  port.install({ prepare: async () => null, abort() {}, restore() { if (++attempts === 1) throw failure } })
  await rejected
  await native.restore(new Uint8Array())
  assert.equal(attempts, 2)
})

test('the contextBridge startup reason is a readonly preload snapshot', () => {
  let reads = 0
  const port = createHostProductLifecyclePort({
    get isRestorableHostRecovery() { reads++; return true },
    setRestorableHostLifecycleHandlers() {},
  })
  assert.equal(port.isRecovery, true)
  assert.equal(Reflect.set(port, 'isRecovery', false), false)
  assert.equal(port.isRecovery, true)
  assert.equal(reads, 1)
})
