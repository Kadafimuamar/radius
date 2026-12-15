import assert from 'node:assert/strict'
import test from 'node:test'
import * as grammarModule from '@inspector/chat-core/agent/canonical-event-grammar'
import { CHAT_BASELINE, HEAVY_CHAT, REQUIRED_PROFILES, REQUIRED_PRODUCT_CHECKS,
  chatComponentMatrix, missingProductChecks, productChecksForProfile, validateChatLoad } from './performance/workloads.ts'
import { canonicalJson, historyEvents, replayBatches, replaySchedule } from './performance/canonical-replay.ts'
import { benchmarkJournal, distribution } from './performance/journal-benchmark.ts'

const { validateCanonicalEventStream } = (
  Reflect.get(grammarModule, 'default') ?? grammarModule
) as typeof grammarModule

test('combined profile is primary and uses the complete chat and multitasking workloads', () => {
  const combined = REQUIRED_PROFILES.find(profile => profile.id === 'combined-stress')!
  assert.equal(combined.primary, true)
  assert.deepEqual(combined.chat, HEAVY_CHAT)
  assert.equal(combined.browser.tabs, 70)
  assert.equal(combined.browser.testCall, true)
  assert.equal(missingProductChecks().length, 31)
  assert.deepEqual(productChecksForProfile('combined-stress'), REQUIRED_PRODUCT_CHECKS)
  assert.ok(!productChecksForProfile('super-heavy-chatter').includes('call-recording-video-pip-continuity'))
  assert.ok(!productChecksForProfile('super-heavy-chatter').includes('space-switch-to-correct-frame'))
  assert.ok(missingProductChecks(['node-journal-and-viewport-component']).includes('combined-stress:typing-to-visible-text'))
})

test('one-axis sweeps hold conversation count, payload sizes, duration and other axes fixed', () => {
  const matrix = chatComponentMatrix()
  assert.equal(new Set(matrix.map(entry => entry.id)).size, matrix.length)
  for (const entry of matrix) {
    validateChatLoad(entry.load)
    const changed = Object.keys(CHAT_BASELINE).filter(key =>
      entry.load[key as keyof typeof CHAT_BASELINE] !== CHAT_BASELINE[key as keyof typeof CHAT_BASELINE])
    if (entry.id === 'baseline') assert.equal(changed.length, 0)
    else if (entry.id !== 'heavy-chat-component') assert.equal(changed.length, 1, entry.id)
  }
})

test('invalid, non-finite, excessive and same-conversation stream loads fail before work starts', () => {
  for (const overrides of [{ concurrentStreams: 9 }, { durationSeconds: 0 },
    { updatesPerSecondPerStream: Infinity }, { historyTurnsTotal: -1 }, { deltaTextChars: 0.5 }]) {
    assert.throws(() => validateChatLoad({ ...CHAT_BASELINE, ...overrides }))
  }
})

test('synthetic replay is deterministic, grammar-valid and independently sequenced', () => {
  const load = { ...CHAT_BASELINE, durationSeconds: 1 }
  const first = [...replayBatches(load)], second = [...replayBatches(load)]
  assert.deepEqual(first, second)
  assert.equal(first.at(-1)!.dueMs, 1000)
  assert.deepEqual(validateCanonicalEventStream(first.flatMap(batch => batch.events)), [])
  assert.deepEqual(validateCanonicalEventStream(historyEvents(0, load)), [])
  for (let stream = 0; stream < load.concurrentStreams; stream++) {
    const events = first.flatMap(batch => batch.events).filter(event => event.turnId === `live-${stream}`)
    assert.equal(events.length, load.updatesPerSecondPerStream + 5)
    assert.deepEqual(events.map(event => event.seq), events.map((_, index) => index + 1))
    assert.equal(events.find(event => event.kind === 'message.completed')?.payload.text,
      events.filter(event => event.kind === 'message.delta').map(event => event.payload.text).join(''))
  }
})

test('history and stream count do not change an existing stream; cadence changes its schedule', () => {
  const onlyFirst = (load: typeof CHAT_BASELINE) => [...replayBatches(load)]
    .flatMap(batch => batch.events).filter(event => event.turnId === 'live-0')
  assert.deepEqual(onlyFirst(CHAT_BASELINE), onlyFirst({ ...CHAT_BASELINE, historyTurnsTotal: 5000 }))
  assert.deepEqual(onlyFirst(CHAT_BASELINE), onlyFirst({ ...CHAT_BASELINE, concurrentStreams: 8 }))
  assert.notEqual([...replayBatches(CHAT_BASELINE)][1].dueMs,
    [...replayBatches({ ...CHAT_BASELINE, updatesPerSecondPerStream: 60 })][1].dueMs)
})

test('empty metric samples stay missing, not an invented zero-millisecond success', () => {
  assert.equal(distribution([]).p95, null)
  assert.deepEqual(distribution([3, 1, 2]), { samples: 3, median: 2, p95: 3, p99: 3, max: 3 })
})

test('viewport clock is independent of stream rate and all work stays ordered without dropping batches', () => {
  for (const rate of [5, 20, 60]) {
    const load = { ...CHAT_BASELINE, updatesPerSecondPerStream: rate }
    const schedule = [...replaySchedule(load)]
    assert.deepEqual(schedule.filter(step => step.kind === 'viewport').map(step => step.dueMs),
      Array.from({ length: 80 }, (_, index) => index * 125))
    assert.deepEqual(schedule.map(step => step.dueMs), schedule.map(step => step.dueMs).sort((a, b) => a - b))
    assert.deepEqual(schedule.filter(step => step.kind === 'stream').map(step => ({ dueMs: step.dueMs, events: step.events })),
      [...replayBatches(load)])
  }
})

test('integrity hashes ignore object key order, not content or array order', () => {
  assert.equal(canonicalJson({ a: 1, b: { c: 2, d: 3 } }), canonicalJson({ b: { d: 3, c: 2 }, a: 1 }))
  assert.notEqual(canonicalJson({ text: 'first' }), canonicalJson({ text: 'second' }))
  assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]))
})

test('real journal and projection pipeline retain exact interleaved output without claiming UI acceptance', async () => {
  const result = await benchmarkJournal({ ...CHAT_BASELINE, historyTurnsTotal: 16,
    durationSeconds: 1, updatesPerSecondPerStream: 5 })
  assert.equal(result.integrity.persistedCanonicalEventsExact, true)
  assert.equal(result.measurements.persistedEvents, 40)
  assert.equal(result.measurements.viewportHydrationMs.samples, 8)
  assert.equal(result.productAcceptance, 'not-tested')
  assert.ok(result.excluded.includes('UI retirement'))
})
