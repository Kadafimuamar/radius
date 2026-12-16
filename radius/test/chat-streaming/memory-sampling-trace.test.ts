import assert from 'node:assert/strict'
import test from 'node:test'
import { memorySamplingTraceConfig, startMemorySamplingTrace } from './fixtures/memory-sampling-trace.mjs'

test('memory trace is bounded and does not schedule periodic dumps', () => {
  const config = memorySamplingTraceConfig()
  assert.deepEqual(config.included_categories, ['disabled-by-default-memory-infra', 'electron'])
  assert.deepEqual(config.excluded_categories, ['*'])
  assert.deepEqual(config.memory_dump_config, { triggers: [] })
  assert.equal(config.trace_buffer_size_in_kb, 16384)
  assert.equal(config.recording_mode, 'record-until-full')
  config.memory_dump_config.triggers.push('mutation')
  assert.deepEqual(memorySamplingTraceConfig().memory_dump_config.triggers, [])
})

test('memory trace records its scope and stops exactly once', async () => {
  const states: string[] = []
  let starts = 0, stops = 0
  const trace = await startMemorySamplingTrace({
    start: async (config: unknown) => { starts++; assert.deepEqual(config, memorySamplingTraceConfig()) },
    stop: async () => { stops++; return 'fixture.pftrace' },
    publish: (record: { status: string }) => states.push(record.status),
  })
  assert.match(trace.record.scope, /not latency acceptance/)
  await Promise.all([trace.stop(), trace.stop()])
  assert.equal(starts, 1); assert.equal(stops, 1)
  assert.deepEqual(states, ['starting', 'recording', 'stopping', 'recorded'])
  assert.equal(trace.record.file, 'fixture.pftrace')
})

test('memory trace startup failure is not reported as a recording', async () => {
  const states: string[] = []
  await assert.rejects(startMemorySamplingTrace({
    start: async () => { throw Error('start failed') }, stop: async () => {},
    publish: (record: { status: string }) => states.push(record.status),
  }), /start failed/)
  assert.deepEqual(states, ['starting', 'failed'])
})

test('memory trace flush failure propagates rather than becoming a successful diagnostic', async () => {
  const trace = await startMemorySamplingTrace({
    start: async () => {}, stop: async () => { throw Error('flush failed') }, publish: () => {},
  })
  await assert.rejects(trace.stop(), /flush failed/)
  assert.equal(trace.record.status, 'failed')
  assert.match(trace.record.error, /flush failed/)
})
