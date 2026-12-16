import assert from 'node:assert/strict'
import test from 'node:test'
import { runBrowserOnlyPhases } from './fixtures/browser-only-media-probe.mjs'

test('browser-only control retains prepare, all 33 paced interleaves and full verification', async () => {
  const events: string[] = []
  await runBrowserOnlyPhases({
    prepare: async () => { events.push('prepare') },
    interleave: async (n: number) => { events.push('interleave-' + n) },
    verify: async () => { events.push('verify') },
  }, async () => { events.push('hide-media') }, async (n: number) => { events.push('check-' + n) })
  assert.deepEqual(events, ['prepare', 'hide-media', ...Array.from({ length: 33 }, (_, n) => ['interleave-' + n, 'check-' + n]).flat(), 'verify'])
})

test('browser-only control propagates failed interleaves without calling verification', async () => {
  let verified = false, checks = 0
  await assert.rejects(runBrowserOnlyPhases({
    prepare: async () => {},
    interleave: async (n: number) => { if (n === 4) throw Error('media read stalled') },
    verify: async () => { verified = true },
  }, async () => {}, async () => { checks++ }), /media read stalled/)
  assert.equal(checks, 4)
  assert.equal(verified, false)
})
