import assert from 'node:assert/strict'
import test from 'node:test'
import { benchmarkSleep } from '../../src/renderer/features/tabs/lib/benchmark-sleep'

test('explicit zero settling resolves without scheduling a renderer timer', async () => {
  await benchmarkSleep(0, () => { throw Error('Zero settling must not enter the timer queue') })
})

test('nonpositive or NaN settling does not accidentally introduce a timer', async () => {
  for (const delay of [-1, NaN]) await benchmarkSleep(delay, () => { throw Error('Unexpected timer') })
})

test('positive settling preserves its exact delay and waits for the scheduled callback', async () => {
  for (const delay of [16, 40, 80, 250]) {
    let complete: (() => void) | undefined
    let settled = false
    const wait = benchmarkSleep(delay, (callback, actual) => {
      assert.equal(actual, delay)
      complete = callback
    }).then(() => { settled = true })
    await Promise.resolve()
    assert.equal(settled, false)
    assert(complete)
    complete()
    await wait
    assert.equal(settled, true)
  }
})

test('scheduling failures reject instead of falsely completing settling', async () => {
  await assert.rejects(benchmarkSleep(40, () => { throw Error('Scheduler failed') }), /Scheduler failed/)
})
