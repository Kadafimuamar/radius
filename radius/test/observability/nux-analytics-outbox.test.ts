import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createNuxAnalyticsOutbox } from '../../src/main/lib/nux-analytics-outbox'

test('retains a failed send across restart with its original identity and timestamp, without credentials', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'radius-nux-outbox-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'outbox')
  let original: unknown
  const outbox = createNuxAnalyticsOutbox({
    path,
    retryMs: 60_000,
    report: reason => assert.fail(reason),
    send: async (item, accessToken) => {
      original = item
      assert.equal(await accessToken, 'test-access-token')
      return 'retry'
    },
  })

  outbox.enqueue('radius_nux_completed', {
    nux_version: 2, nux_run_id: 'test-run', entrypoint: 'startup', step: 'auth', step_index: 2,
  }, Promise.resolve('test-access-token'))
  await setImmediate()
  assert.ok(original)
  assert.doesNotMatch(readFileSync(join(path, readdirSync(path)[0]), 'utf8'), /test-access-token/)

  let replayed: unknown
  const restarted = createNuxAnalyticsOutbox({
    path,
    report: reason => assert.fail(reason),
    send: async (item, accessToken) => {
      assert.equal(accessToken, undefined)
      replayed = item
      return 'sent'
    },
  })
  restarted.start()
  await setImmediate()
  assert.deepEqual(replayed, original)
  assert.deepEqual(readdirSync(path), [])
})
