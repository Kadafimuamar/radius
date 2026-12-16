import assert from 'node:assert/strict'
import { setTimeout, clearTimeout } from 'node:timers'

/** Observe an owned PID without first waiting on its renderer event loop. */
export function scheduleNativeSample({ pid, delayMs, collect, publish, setTimer = setTimeout, clearTimer = clearTimeout }) {
  assert(Number.isSafeInteger(pid) && pid > 0)
  assert(Number.isSafeInteger(delayMs) && delayMs >= 1000 && delayMs <= 60000)
  const record = { status: 'scheduled', pid, delayMs, scheduledAt: new Date().toISOString() }
  let job
  publish(record)
  const timer = setTimer(() => {
    record.status = 'collecting'; record.startedAt = new Date().toISOString(); publish(record)
    job = Promise.resolve().then(() => collect(pid, 'timed')).then(value => {
      record.status = 'collected'; record.sample = value
    }, error => {
      record.status = 'failed'; record.error = String(error)
    }).finally(() => { record.finishedAt = new Date().toISOString(); publish(record) })
  }, delayMs)
  return { record, async cancel() {
    clearTimer(timer)
    if (record.status === 'scheduled') { record.status = 'cancelled'; publish(record) }
    await job
  } }
}
