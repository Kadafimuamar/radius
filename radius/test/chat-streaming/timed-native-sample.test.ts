import assert from 'node:assert/strict'
import test from 'node:test'
import { scheduleNativeSample } from './fixtures/timed-native-sample.mjs'

test('timed native capture does not await renderer IPC and retains its PID and distinct label', async () => {
  let callback: () => void = () => { throw Error('Not scheduled') }
  const calls: unknown[] = []
  const controller = scheduleNativeSample({ pid: 42, delayMs: 35000,
    setTimer: (fn: () => void, delay: number) => { callback = fn; assert.equal(delay, 35000); return 1 },
    clearTimer: () => {}, publish: () => {},
    collect: async (pid: number, label: string) => { calls.push([pid, label]); return { sha256: 'fixture' } } })
  assert.equal(controller.record.status, 'scheduled')
  assert.deepEqual(calls, [])
  callback(); await controller.cancel()
  assert.deepEqual(calls, [[42, 'timed']])
  assert.equal(controller.record.status, 'collected')
  assert.equal(controller.record.sample.sha256, 'fixture')
})

test('timed capture cancellation clears pending work; errors remain diagnostic failures', async () => {
  let cleared = false
  const cancelled = scheduleNativeSample({ pid: 42, delayMs: 1000, setTimer: () => 1,
    clearTimer: () => { cleared = true }, publish: () => {}, collect: () => { throw Error('Must not run') } })
  await cancelled.cancel()
  assert(cleared); assert.equal(cancelled.record.status, 'cancelled')
  let callback: () => void = () => {}
  const failed = scheduleNativeSample({ pid: 42, delayMs: 1000,
    setTimer: (fn: () => void) => { callback = fn; return 1 }, clearTimer: () => {}, publish: () => {},
    collect: () => { throw Error('PID no longer belongs to fixture') } })
  callback(); await failed.cancel()
  assert.equal(failed.record.status, 'failed')
  assert.match(failed.record.error, /PID no longer belongs/)
  assert.throws(() => scheduleNativeSample({ pid: 0, delayMs: 35000 }))
  assert.throws(() => scheduleNativeSample({ pid: 42, delayMs: 0 }))
})
