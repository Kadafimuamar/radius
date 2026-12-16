import assert from 'node:assert/strict'
import test from 'node:test'
import { assertOwnedRenderer, waitForFreshMemorySample, withStoppedRenderer } from './fixtures/stopped-renderer-memory-probe.mjs'

const ownership = { appPid: 123, appRoot: '/fixture/Radius.app', uid: 501, url: 'http://127.0.0.1:12345/' }
const identity = { ...ownership, pid: 456, contentsId: 78, creationTime: 1000, windowId: 10,
  type: 'remote', processType: 'Tab', nativeTabOwned: true, active: false, contentsSharingPid: 1,
  resourceState: { pageType: 'tab', hasLifecycleUnit: true },
  executable: '/fixture/Radius.app/Contents/Frameworks/Radius Helper (Renderer).app/Contents/MacOS/Radius Helper (Renderer)',
  parentPid: 123, started: 'Tue Dec 15 21:00:00 2026', state: 'S' }

test('requires an exclusive background renderer in the exact staged app and native tab', () => {
  assert.equal(assertOwnedRenderer(identity, ownership), identity)
  for (const change of [
    { pid: 0 }, { pid: 123 }, { pid: -456 }, { contentsId: 0 }, { creationTime: 0 },
    { appPid: 124 }, { parentPid: 124 }, { uid: 502 }, { url: 'http://example.test/' },
    { type: 'window' }, { processType: 'Browser' }, { nativeTabOwned: false },
    { active: true }, { contentsSharingPid: 2 }, { executable: '/fixture/Radius.app-other/helper' },
    { started: '' }, { resourceState: undefined },
    { resourceState: { pageType: 'unknown', hasLifecycleUnit: true } },
    { resourceState: { pageType: 'tab', hasLifecycleUnit: false } },
  ]) assert.throws(() => assertOwnedRenderer({ ...identity, ...change }, ownership), JSON.stringify(change))
})

test('rejects PID reuse, contents replacement and changed ownership before another signal', () => {
  for (const change of [{ creationTime: 1001 }, { pid: 457 }, { contentsId: 79 }, { windowId: 11 }, { started: 'different' }]) {
    assert.throws(() => assertOwnedRenderer({ ...identity, ...change }, ownership, identity))
  }
})

function stoppedHarness() {
  let current = { ...identity }
  const signals: string[] = [], events: { event: string }[] = []
  return {
    current: () => current,
    replace: (change: object) => { current = { ...current, ...change } },
    signals, events,
    options: {
      ownership, inspect: async () => current,
      signal: async (pid: number, signal: string) => { assert.equal(pid, identity.pid); signals.push(signal) },
      waitForState: async () => {}, record: (event: { event: string }) => events.push(event),
    },
  }
}

test('resumes after successful stopped-body validation', async () => {
  const h = stoppedHarness()
  const result = await withStoppedRenderer({ ...h.options, body: async () => 42 })
  assert.equal(result, 42)
  assert.deepEqual(h.signals, ['SIGSTOP', 'SIGCONT'])
  assert.deepEqual(h.events.map(e => e.event), ['stopped', 'resumed'])
})

test('resumes and preserves the original body failure', async () => {
  const h = stoppedHarness(), original = Error('no fresh measurement')
  await assert.rejects(withStoppedRenderer({ ...h.options, body: async () => { throw original } }), error => error === original)
  assert.deepEqual(h.signals, ['SIGSTOP', 'SIGCONT'])
})

test('attempts guarded resume when a stop operation reports failure', async () => {
  const h = stoppedHarness()
  await assert.rejects(withStoppedRenderer({ ...h.options,
    signal: async (_pid: number, signal: string) => { h.signals.push(signal); if (signal === 'SIGSTOP') throw Error('stop failed') },
    body: async () => assert.fail('body must not run'),
  }), /stop failed/)
  assert.deepEqual(h.signals, ['SIGSTOP', 'SIGCONT'])
})

test('never signals a replacement PID during cleanup; preserves both failures', async () => {
  const h = stoppedHarness()
  await assert.rejects(withStoppedRenderer({ ...h.options, body: async () => {
    h.replace({ creationTime: 2000 }); throw Error('body failed')
  } }), (error: unknown) => error instanceof AggregateError && error.errors.length === 2)
  assert.deepEqual(h.signals, ['SIGSTOP'])
  assert.equal(h.events.at(-1)?.event, 'resume-failed')
})

test('invalid initial ownership prevents even the first signal', async () => {
  const h = stoppedHarness(); h.replace({ active: true })
  await assert.rejects(withStoppedRenderer({ ...h.options, body: async () => {} }))
  assert.deepEqual(h.signals, [])
})

test('cleanup failure prevents a false positive result', async () => {
  const h = stoppedHarness()
  await assert.rejects(withStoppedRenderer({ ...h.options,
    signal: async (_pid: number, signal: string) => { if (signal === 'SIGCONT') throw Error('resume failed') },
    body: async () => 42,
  }), /resume failed/)
})

test('requires an incremented, fresh, nonzero sample and verifies stop state on both sides', async () => {
  let time = 0, checks = 0, reads = 0
  const valid = { samples: 5, metricsFresh: true, sampleAgeMs: 1, measuredRendererMemoryMB: 100 }
  const sequence = [
    { ...valid, samples: 4 }, { ...valid, metricsFresh: false }, { ...valid, sampleAgeMs: 60001 },
    { ...valid, sampleAgeMs: -1 }, { ...valid, sampleAgeMs: null }, { ...valid, measuredRendererMemoryMB: 0 }, valid,
  ]
  const result = await waitForFreshMemorySample({ minimumSamples: 4, now: () => time,
    pause: async (ms: number) => { time += ms }, read: async () => sequence[reads++],
    check: async () => { checks++ }, record: () => {}, timeoutMs: 10000,
  })
  assert.equal(result, valid); assert.equal(reads, 7); assert.equal(checks, 14)
})

test('stale or missing samples time out without manufacturing a measurement', async () => {
  let time = 0, reads = 0
  await assert.rejects(waitForFreshMemorySample({ minimumSamples: 4, now: () => time,
    pause: async (ms: number) => { time += ms }, read: async () => { reads++; return { samples: 4 } },
    check: async () => {}, record: () => {}, timeoutMs: 3000,
  }), /No new fresh nonzero/)
  assert.equal(reads, 3)
})

test('stop-state loss fails rather than accepting a fresh sample after unexpected resume', async () => {
  await assert.rejects(waitForFreshMemorySample({ minimumSamples: 0, now: () => 0,
    pause: async () => {}, read: async () => assert.fail('do not query after identity/state failure'),
    check: async () => { throw Error('not stopped') }, record: () => {},
  }), /not stopped/)
})
