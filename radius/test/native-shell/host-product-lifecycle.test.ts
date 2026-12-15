import assert from 'node:assert/strict'
import test from 'node:test'
import { createHostProductLifecyclePort } from '../../src/preload/lib/host-product-lifecycle'
import { installHostProductLifecycle } from '../../src/renderer/browser-runtime/host-product-lifecycle'
import type { HostProductLifecycleHandlers, HostProductLifecyclePort } from '../../src/shared/browser-runtime/host-product-lifecycle'

function fixture(product: HostProductLifecycleHandlers) {
  let native!: HostProductLifecycleHandlers, installs = 0
  const port = createHostProductLifecyclePort({ setRestorableHostLifecycleHandlers: handlers => {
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
  const port = createHostProductLifecyclePort({ setRestorableHostLifecycleHandlers: handlers => { native = handlers } })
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
  const port = createHostProductLifecyclePort({ setRestorableHostLifecycleHandlers() { installed++ } })
  assert.equal(installed, 0)
  port.install(product)
  assert.equal(installed, 1)
  assert.throws(() => createHostProductLifecyclePort({} as never).install(product), /paired Electron/)
  assert.throws(() => port.install({} as never), /All product/)
})
