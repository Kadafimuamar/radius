/** Instrument existing shared memory requests without scheduling extra dumps. */
export function memorySamplingTraceConfig() {
  return {
    recording_mode: 'record-until-full',
    trace_buffer_size_in_kb: 16384,
    included_categories: ['disabled-by-default-memory-infra', 'electron'],
    excluded_categories: ['*'],
    memory_dump_config: { triggers: [] },
  }
}

export async function startMemorySamplingTrace({ start, stop, publish, now = () => new Date().toISOString() }) {
  const record = {
    status: 'starting', config: memorySamplingTraceConfig(), startedAt: now(),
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
