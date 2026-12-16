import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { prepareSteerFileAttachments } from '../../src/main/lib/chat/steer-file-attachments'
import { steerServiceFixture } from './steer-service-fixture'

function gate<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}

test('an immediate steer waits through startup and dispatches once after native readiness', async () => {
  const f = steerServiceFixture({ starting: true })
  const first = f.steer({ clientMessageId: 'immediate' })
  const duplicate = f.steer({ clientMessageId: 'immediate' })
  for (const phase of ['starting', 'launching', 'running']) {
    f.active.phase = phase
    await setImmediate()
    assert.equal(f.deliveries.length, 0)
    assert.equal(f.notices.length, 0)
  }
  f.ready()
  assert.ok((await first).ok)
  assert.ok((await duplicate).ok)
  assert.equal(f.deliveries.length, 1)
  assert.equal(f.notices.length, 1)
  assert.equal(f.active.acceptedSteers.length, 1)
  assert.equal(f.active.acceptedSteers[0].metadata?.clientMessageId, 'immediate')
})

for (const phase of ['canceling', 'ended', 'replaced']) {
  test(`an immediate steer is rejected if its starting turn is ${phase}`, async () => {
    const f = steerServiceFixture({ starting: true })
    const result = f.steer({ clientMessageId: 'immediate' })
    if (phase === 'replaced') {
      f.activeByTurnId.set('turn', { ...f.active, phase: 'running' })
      f.ready()
    } else if (phase === 'canceling') f.cancel()
    else f.fail()
    assert.equal((await result).ok, false)
    assert.equal(f.deliveries.length, 0)
    assert.equal(f.notices.length, 0)
  })
}

for (const teardown of ['replace', 'dispose'] as const) {
  test(`startup ${teardown} rejects waiting steers before the worktree baseline completes`, async () => {
    const baseline = gate<null>()
    const f = steerServiceFixture({ starting: true, worktreeBaseline: baseline.promise })
    f.active.phase = 'running'
    const run = f.run()
    let settled = false
    const pending = f.steer({ clientMessageId: 'immediate' }).then(result => { settled = true; return result })
    const duplicate = f.steer({ clientMessageId: 'immediate' })
    await setImmediate()
    assert.equal(settled, false)

    f[teardown]()
    // A late end callback cannot rescue the wait after disposal removed the turn.
    f.fail()
    await setImmediate()
    assert.equal(settled, true, 'teardown must release steering without a native ready signal')
    assert.equal((await pending).ok, false)
    assert.equal((await duplicate).ok, false)
    assert.equal(f.activeByTurnId.size, 0)
    assert.equal(f.activeByRequestId.size, 0)

    baseline.resolve(null)
    await run
    f.ready() // A late native notification must not revive or redirect the steer.
    await setImmediate()
    assert.equal(f.deliveries.length, 0)
    assert.equal(f.notices.length, 0)
  })
}

test('service delivers mixed files and images once, preserving paths and text previews', async t => {
  const root = await mkdtemp(join(tmpdir(), 'radius-steer-service-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const absolutePath = join(root, 'notes.txt')
  await writeFile(absolutePath, 'file payload from disk')
  const f = steerServiceFixture()
  const images = [{ type: 'image' as const, data: 'aW1hZ2U=', mimeType: 'image/png' }]
  const request = { clientMessageId: 'same-message', attachments: [{ originalName: 'notes.txt', absolutePath }], images }
  const results = await Promise.all([f.steer(request), f.steer(request)])
  assert.ok(results.every(result => result.ok))
  assert.equal((await f.steer(request)).ok, true)
  assert.equal(f.deliveries.length, 1)
  assert.equal(f.notices.length, 1)
  assert.ok(f.deliveries[0].message.includes(absolutePath))
  assert.match(f.deliveries[0].message, /file payload from disk/)
  assert.deepEqual(f.deliveries[0].images, images)
})

test('one unreadable file prevents partial dispatch and the same ID can retry after repair', async t => {
  const root = await mkdtemp(join(tmpdir(), 'radius-steer-retry-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const absolutePath = join(root, 'recording.mov')
  const f = steerServiceFixture()
  const request = { clientMessageId: 'retry', attachments: [{ originalName: 'recording.mov', absolutePath }] }
  const failed = await f.steer(request)
  assert.equal(failed.ok, false)
  assert.match(failed.error!, /no longer readable/)
  assert.equal(f.deliveries.length, 0)
  assert.equal(f.notices.length, 0)
  await writeFile(absolutePath, Buffer.from([0, 1, 2, 3]))
  assert.equal((await f.steer(request)).ok, true)
  assert.equal(f.deliveries.length, 1)
})

for (const change of ['ended', 'canceling', 'replaced'] as const) {
  test(`service rejects files if the turn is ${change} during preparation`, async () => {
    const ready = gate<void>()
    const f = steerServiceFixture({ prepare: async files => {
      await ready.promise
      return prepareSteerFileAttachments(files)
    } })
    const result = f.steer({ clientMessageId: 'race' })
    if (change === 'replaced') f.activeByTurnId.set('turn', { ...f.active, requestId: 'replacement' })
    else f.active.phase = change
    ready.resolve()
    assert.equal((await result).ok, false)
    assert.equal(f.deliveries.length, 0)
    assert.equal(f.notices.length, 0)
  })
}

test('a provider rejection remains retryable without a confirmation marker', async () => {
  let reject = true
  const f = steerServiceFixture({ dispatch: async () => reject ? 'turn not accepting messages' : null })
  assert.equal((await f.steer({ clientMessageId: 'rejected' })).ok, false)
  assert.equal(f.notices.length, 0)
  reject = false
  assert.equal((await f.steer({ clientMessageId: 'rejected' })).ok, true)
  assert.equal(f.notices.length, 1)
})
