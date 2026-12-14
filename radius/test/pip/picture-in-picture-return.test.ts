import test from 'node:test'
import assert from 'node:assert/strict'
import { PictureInPictureReturnHandler } from '../../src/main/browser-runtime/picture-in-picture-return'

const tick = () => new Promise(resolve => setImmediate(resolve))
const details = { type: 'document', role: 'back-to-tab', button: 'back-to-tab', webContentsId: 7 }
function fixture() {
  let destroyed = false, authorized = true, owner = 'A', captures = 0
  const revealed: string[] = [], errors: unknown[] = [], signals: AbortSignal[] = []
  let wait = Promise.resolve()
  const handler = new PictureInPictureReturnHandler({
    id: 7, isDestroyed: () => destroyed,
    capture: () => {
      captures++
      const captured = owner
      return { isCurrent: () => authorized && owner === captured,
        reveal: async (signal, current) => {
          signals.push(signal)
          await wait
          if (current()) revealed.push(captured)
        } }
    }, report: error => errors.push(error),
  })
  return { handler, revealed, errors, signals, captures: () => captures,
    destroy: () => { destroyed = true }, revoke: () => { authorized = false },
    transfer: () => { owner = 'B' }, wait: (promise: Promise<void>) => { wait = promise } }
}

for (const type of ['document', 'video']) test(`explicit ${type} return resolves the current owner`, async () => {
  const f = fixture(); f.transfer(); f.handler.handle({ ...details, type }); await tick()
  assert.deepEqual(f.revealed, ['B']); assert.deepEqual(f.errors, [])
})

for (const value of [null, {}, 'back-to-tab', { ...details, role: 'close' },
  { ...details, type: 'focus' }, { ...details, webContentsId: 8 }, { ...details, webContentsId: '7' }]) {
  test(`ignores non-return or foreign details ${JSON.stringify(value)}`, async () => {
    const f = fixture(); f.handler.handle(value); await tick()
    assert.equal(f.captures(), 0); assert.deepEqual(f.revealed, [])
  })
}

for (const invalidate of ['destroy', 'revoke', 'transfer', 'dispose'] as const) {
  test(`does not reveal after ${invalidate} while preparing`, async () => {
    const f = fixture(); let release!: () => void
    f.wait(new Promise(resolve => { release = resolve }))
    f.handler.handle(details); await tick()
    if (invalidate === 'dispose') f.handler.dispose(); else f[invalidate]()
    release(); await tick(); assert.deepEqual(f.revealed, [])
    if (invalidate === 'dispose') assert.equal(f.signals[0].aborted, true)
  })
}

test('a newer return cancels the pending request and uses the new owner', async () => {
  const f = fixture(); let release!: () => void
  f.wait(new Promise(resolve => { release = resolve }))
  f.handler.handle(details); await tick(); f.transfer(); f.handler.handle(details); await tick()
  assert.equal(f.signals[0].aborted, true); release(); await tick()
  assert.deepEqual(f.revealed, ['B'])
})

test('disposed and destroyed sources cannot enqueue another return', async () => {
  for (const dispose of [true, false]) {
    const f = fixture(); if (dispose) f.handler.dispose(); else f.destroy()
    f.handler.handle(details); await tick(); assert.equal(f.captures(), 0)
  }
})

test('a rejected native reveal reports once without an unhandled rejection', async () => {
  const failure = new Error('Space unavailable'), errors: unknown[] = []
  const handler = new PictureInPictureReturnHandler({ id: 7, isDestroyed: () => false,
    capture: () => ({ isCurrent: () => true, reveal: async () => { throw failure } }),
    report: error => errors.push(error) })
  handler.handle(details); await tick(); assert.deepEqual(errors, [failure])
})
