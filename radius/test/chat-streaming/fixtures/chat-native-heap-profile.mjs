import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, statSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'
import { setTimeout, clearTimeout } from 'node:timers'
import { createChatNativeMemoryProbe } from './chat-native-memory-probe.mjs'

export function nativeBrowserHeapConfig(pid) {
  assert(Number.isSafeInteger(pid) && pid > 0)
  return { recording_mode: 'record-until-full', trace_buffer_size_in_kb: 65536,
    included_process_ids: [pid], excluded_categories: ['*'], included_categories: [],
    memory_dump_config: { triggers: [] },
    nativeHeapProfiling: { samplingInterval: 128 * 1024, dumpInterval: 60000 } }
}

/** Serialized into main. The host debugger is borrowed only for this browser
 * profile command. Never replace another debugger or evaluate in a renderer. */
export async function saveBrowserNativeProfile(contents, file, fs, crypto, timeoutMs = 15000) {
  const d = contents.debugger
  if (d.isAttached()) throw Error('Existing host debugger must remain untouched')
  let timer, attached = false
  try {
    d.attach('1.3'); attached = true
    const result = await Promise.race([
      d.sendCommand('Memory.getBrowserSamplingProfile'),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Browser native profile timeout')), timeoutMs) }),
    ])
    if (!result.profile?.samples?.length || !result.profile.modules?.length) throw Error('No native browser allocation stacks')
    if (!result.profile.samples.some(s => s.stack?.length && s.total > 0)) throw Error('Empty native allocation stacks')
    const bytes = Buffer.from(JSON.stringify(result.profile))
    if (bytes.length > 64 * 1024 ** 2) throw Error('Native profile exceeds capture cap')
    fs.writeFileSync(file, bytes, { flag: 'wx' })
    return { file, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      samples: result.profile.samples.length, modules: result.profile.modules.length,
      estimatedLiveBytes: result.profile.samples.reduce((n, s) => n + s.total, 0),
      scope: 'Statistical live native allocations with raw instruction addresses and module identities. getBrowserSamplingProfile includes any other active sampler sessions; not exact retained bytes or symbolized ownership.' }
  } finally { clearTimeout(timer); if (attached && d.isAttached()) d.detach() }
}

export function createChatNativeHeapProfile(options) {
  const { evaluate, report, save, directory, localDirectory } = options
  assert.equal(report.manifest.nativeHeapProfile, true)
  const counters = createChatNativeMemoryProbe({ ...options, endpointMs: 180000, captureRegions: false })
  const record = report.chatNativeHeap = { status: 'created', completed: false, decoded: false, bufferObservations: [],
    scope: 'Intrusive three-minute native allocation profiling of main/browser only during the unchanged long chat replay. No forced GC, renderer heap snapshot or memory-policy change. Not latency, output, retirement or memory-settlement acceptance.' }
  let started = false, stopping, nextBufferObservation = 0
  const main = (body, timeout) => evaluate(`(async()=>{const {e,w}=globalThis.__memoryFixture;${body}})()`, timeout)
  const stop = () => stopping ??= (async () => {
    if (!started) return
    record.status = 'stopping'; save()
    const file = join(localDirectory, 'browser-native-allocations.pftrace')
    const actual = await main(`return e.contentTracing.stopRecording(${JSON.stringify(file)});`, 90000)
    assert.equal(actual, file, 'Trace must be written to the owned guest directory')
    started = false
    const size = statSync(file).size
    assert(size > 0 && size <= 128 * 1024 ** 2, 'Trace export size outside cap')
    const destination = join(directory, 'browser-native-allocations.pftrace')
    copyFileSync(file, destination, 1)
    record.trace = { file: destination, bytes: size, sha256: createHash('sha256').update(readFileSync(destination)).digest('hex') }
    record.traceExported = true; save()
  })().catch(error => {
    record.status = 'trace-export-failed'; record.traceExported = false
    record.traceExportError = String(error); save(); throw error
  })
  return {
    async start(args) {
      const pid = await evaluate('process.pid')
      record.processId = pid; record.config = nativeBrowserHeapConfig(pid); record.status = 'starting'; save()
      await main(`return e.contentTracing.startRecording(${JSON.stringify(record.config)});`)
      started = true; record.status = 'recording'; record.startedAt = new Date().toISOString(); save()
      await counters.start(args)
    },
    async observe(elapsedMs, context) {
      const end = await counters.observe(elapsedMs, context)
      if (elapsedMs >= nextBufferObservation || end) {
        nextBufferObservation = elapsedMs + 30000
        const usage = await main('return e.contentTracing.getTraceBufferUsage();')
        record.bufferObservations.push({ elapsedMs, ...usage }); save()
        assert(Number.isFinite(usage.percentage) && usage.percentage >= 0 && usage.percentage < 0.95, 'Native trace buffer full or unknown')
      }
      if (!end) return false
      record.status = 'browser-profile'; save()
      record.profile = await main(`return (${saveBrowserNativeProfile.toString()})(w.webContents,${JSON.stringify(join(directory, 'browser-native-profile.json'))},process.mainModule.require('node:fs'),process.mainModule.require('node:crypto'));`, 20000)
      await stop()
      record.completed = true; record.status = 'captured-not-yet-symbolized'; save(); return true
    },
    async cleanup() {
      try { await stop(); record.cleanupSucceeded = true }
      catch (error) { record.cleanupSucceeded = false; record.cleanupError = String(error); throw error }
      finally { await counters.cleanup(); save() }
    },
  }
}
