import test from 'node:test'
import assert from 'node:assert/strict'

import { scheduleCoalesced } from '../../src/renderer/features/chat/lib/coalesced-schedule.ts'

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// These run in node, where requestAnimationFrame is undefined — exactly the
// "document not painting" condition that starved the old rAF-only scheduler.
// The posted task must still fire.

test('fires the callback exactly once when requestAnimationFrame is unavailable', async () => {
  assert.equal(typeof (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame, 'undefined')
  let calls = 0
  scheduleCoalesced(() => {
    calls += 1
  })
  assert.equal(calls, 0, 'should be async, not synchronous')
  await tick(40)
  assert.equal(calls, 1)
})

test('cancel prevents the callback from running', async () => {
  let calls = 0
  const handle = scheduleCoalesced(() => {
    calls += 1
  })
  handle.cancel()
  await tick(40)
  assert.equal(calls, 0)
})

test('event delivery does not consume a presentation frame', async t => {
  const original = globalThis.requestAnimationFrame
  let requested = false
  globalThis.requestAnimationFrame = () => { requested = true; return 1 }
  t.after(() => {
    if (original) globalThis.requestAnimationFrame = original
    else Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
  })
  await new Promise<void>(resolve => scheduleCoalesced(resolve))
  assert.equal(requested, false)
})
