import assert from 'node:assert/strict'
import test from 'node:test'
import { installProductCheckpointStartup, type ProductCheckpointOwner } from '../../src/renderer/browser-runtime/product-checkpoint-startup'
import { createHostProductLifecyclePort } from '../../src/preload/lib/host-product-lifecycle'
import type { HostProductLifecycleHandlers } from '../../src/shared/browser-runtime/host-product-lifecycle'

function fixture(isRecovery = false, overrides: Partial<ProductCheckpointOwner> = {}) {
  const events: string[] = [], bytes = new Uint8Array([1, 2, 3])
  let native!: HostProductLifecycleHandlers
  const port = createHostProductLifecyclePort({ isRestorableHostRecovery: isRecovery,
    setRestorableHostLifecycleHandlers: value => { native = value } })
  const lifecycle = installProductCheckpointStartup(port, {
    start() { events.push('start') }, pause() { events.push('pause'); return true },
    resume() { events.push('resume') }, encode(maximumBytes) { events.push(`encode:${maximumBytes}`); return bytes },
    restore(value) { assert.equal(value, bytes); events.push('restore') }, ...overrides,
  })
  return { lifecycle, native, events, bytes,
    prepare: (signal = new AbortController().signal) => native.prepare({ signal, maximumBytes: 256 }) }
}

test('ordinary startup runs once; prepare stops writers before encoding and abort resumes once', async () => {
  const f = fixture()
  assert.equal(await f.prepare(), null)
  await Promise.all([f.lifecycle.start(), f.lifecycle.start()])
  assert.deepEqual(f.events, ['start'])
  assert.equal(await f.prepare(), f.bytes)
  assert.deepEqual(f.events, ['start', 'pause', 'encode:256'])
  assert.equal(await f.prepare(), null)
  await Promise.all([f.native.abort(), f.native.abort()])
  assert.deepEqual(f.events, ['start', 'pause', 'encode:256', 'resume'])
  assert.equal(await f.prepare(), f.bytes)
})

test('recovery installs state before any startup writer and before resolving the native restore', async () => {
  let finish!: () => void
  const events: string[] = []
  const f = fixture(true, { restore: () => new Promise<void>(resolve => { events.push('restore'); finish = resolve }),
    start() { events.push('start') } })
  let booted = false
  const boot = f.lifecycle.start().then(() => { booted = true })
  assert.equal(await f.prepare(), null)
  const restoring = f.native.restore(f.bytes)
  await Promise.resolve()
  assert.deepEqual(events, ['restore'])
  assert.equal(booted, false)
  finish(); await restoring; await boot
  assert.deepEqual(events, ['restore', 'start'])
  assert.equal(booted, true)
  await assert.rejects(async () => f.native.restore(f.bytes), /Unexpected/)
})

for (const decline of ['busy', 'encoding', 'aborted'] as const) {
  test(`declined ${decline} preparation resumes without returning checkpoint bytes`, async () => {
    const abort = new AbortController()
    const f = fixture(false, decline === 'busy' ? { pause: () => false }
      : decline === 'encoding' ? { encode: () => null }
        : { pause: () => { abort.abort(); return true } })
    await f.lifecycle.start()
    assert.equal(await f.prepare(abort.signal), null)
    assert.equal(f.events.filter(event => event === 'resume').length, 1)
    await f.native.abort()
    assert.equal(f.events.filter(event => event === 'resume').length, 1)
  })
}

test('partial pause and resume failures never permit another checkpoint until explicit successful resumption', async () => {
  const failure = new Error('pause failed'), events: string[] = []
  let fail = true
  const f = fixture(false, { pause() { throw failure }, resume() { events.push('resume'); if (fail) throw Error('resume failed') } })
  await f.lifecycle.start()
  await assert.rejects(async () => f.prepare(), error => error === failure)
  assert.equal(await f.prepare(), null)
  fail = false
  await f.native.abort()
  assert.deepEqual(events, ['resume', 'resume'])
})

test('failed recovery rejects its native operation without poisoning a later successful startup', async () => {
  const failure = new Error('fresh metadata unavailable')
  let fail = true, booted = false
  const f = fixture(true, { restore() { if (fail) throw failure } })
  const boot = f.lifecycle.start().then(() => { booted = true })
  await assert.rejects(async () => f.native.restore(f.bytes), error => error === failure)
  assert.deepEqual(f.events, [])
  assert.equal(booted, false)
  assert.equal(await f.prepare(), null)
  fail = false
  await f.native.restore(f.bytes)
  await boot
  assert.deepEqual(f.events, ['start'])
  assert.equal(booted, true)
})

test('disposal during preparation never resumes a dead product owner', async () => {
  let finish!: (accepted: boolean) => void
  const f = fixture(false, { pause: () => new Promise(resolve => { finish = resolve }) })
  await f.lifecycle.start()
  const preparation = f.prepare()
  f.lifecycle.dispose(); finish(true)
  await assert.rejects(async () => preparation, /disposed/)
  await f.native.abort()
  assert.deepEqual(f.events, ['start'])
})

test('a recovery mount retry does not reinstall old checkpoint state over partially started writers', async () => {
  let fail = true
  const events: string[] = []
  const f = fixture(true, { restore() { events.push('install') }, start() {
    events.push('mount')
    if (fail) throw new Error('mount failed')
  } })
  const boot = f.lifecycle.start()
  await assert.rejects(async () => f.native.restore(f.bytes), /mount failed/)
  assert.deepEqual(events, ['install', 'mount'])
  fail = false
  await f.native.restore(f.bytes)
  await boot
  assert.deepEqual(events, ['install', 'mount', 'mount'])
})

test('disposal during recovery fences late state completion before startup', async () => {
  let finish!: () => void
  const f = fixture(true, { restore: () => new Promise<void>(resolve => { finish = resolve }) })
  const boot = assert.rejects(f.lifecycle.start(), /disposed/)
  const restoring = f.native.restore(f.bytes)
  f.lifecycle.dispose(); finish()
  await assert.rejects(async () => restoring, /disposed/)
  await boot
  assert.deepEqual(f.events, [])
})

test('ordinary documents reject unexpected restore without starting or replacing product state', async () => {
  const f = fixture()
  await assert.rejects(async () => f.native.restore(f.bytes), /Unexpected/)
  assert.deepEqual(f.events, [])
})

test('native cancellation reaches product preparation while disposal reaches a pending restore', async () => {
  const nativeAbort = new AbortController()
  let pauseSignal!: AbortSignal, finishPause!: () => void
  const ordinary = fixture(false, { pause: signal => {
    pauseSignal = signal
    return new Promise<boolean>(resolve => { finishPause = () => resolve(true) })
  } })
  await ordinary.lifecycle.start()
  const preparing = ordinary.prepare(nativeAbort.signal)
  assert.equal(pauseSignal.aborted, false)
  nativeAbort.abort()
  assert.equal(pauseSignal.aborted, true)
  finishPause()
  assert.equal(await preparing, null)
  assert.deepEqual(ordinary.events, ['start', 'resume'])

  let restoreSignal!: AbortSignal
  const recovery = fixture(true, { restore: (_bytes, signal) => {
    restoreSignal = signal
    return new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  } })
  const boot = assert.rejects(recovery.lifecycle.start(), /disposed/)
  const restoring = assert.rejects(async () => recovery.native.restore(recovery.bytes), /abort/i)
  assert.equal(restoreSignal.aborted, false)
  recovery.lifecycle.dispose()
  assert.equal(restoreSignal.aborted, true)
  await Promise.all([boot, restoring])
  assert.deepEqual(recovery.events, [])
})

test('disposal cancels an unfinished ordinary mount and cannot make it checkpoint-ready', async () => {
  const f = fixture(false, { start: signal => new Promise<void>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }) })
  const starting = assert.rejects(f.lifecycle.start(), /abort/i)
  await Promise.resolve()
  f.lifecycle.dispose()
  await starting
  assert.equal(await f.prepare(), null)
})
