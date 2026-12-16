import assert from 'node:assert/strict'

/** The memory coordinator runs on the browser's dump thread. */
export function memorySamplingTraceConfig(processId, { clientTimings = false } = {}) {
  assert(Number.isSafeInteger(processId) && processId > 0)
  assert.equal(typeof clientTimings, 'boolean')
  return {
    recording_mode: 'record-until-full',
    trace_buffer_size_in_kb: 16384,
    included_categories: clientTimings
      ? ['disabled-by-default-electron.memory-measurement']
      : ['disabled-by-default-memory-infra', 'electron'],
    excluded_categories: ['*'],
    ...(clientTimings ? {} : { included_process_ids: [processId] }),
    memory_dump_config: { triggers: [] },
  }
}

export async function startMemorySamplingTrace({ processId, clientTimings = false, start, stop, publish, now = () => new Date().toISOString() }) {
  const record = {
    status: 'starting', config: memorySamplingTraceConfig(processId, { clientTimings }), startedAt: now(),
    clientTimings,
    scope: 'Instrumented diagnostic, not latency acceptance. No explicit memory dump, GC, discard or resource-policy change.',
  }
  publish(record)
  try {
    await start(record.config)
    record.status = 'recording'
    publish(record)
  } catch (error) {
    record.status = 'failed'; record.error = String(error); publish(record)
    throw error
  }
  let stopping
  return { record, stop() {
    stopping ??= Promise.resolve().then(async () => {
      record.status = 'stopping'; publish(record)
      try {
        record.file = await stop()
        record.status = 'recorded'; record.finishedAt = now(); publish(record)
      } catch (error) {
        record.status = 'failed'; record.error = String(error); publish(record)
        throw error
      }
    })
    return stopping
  } }
}
