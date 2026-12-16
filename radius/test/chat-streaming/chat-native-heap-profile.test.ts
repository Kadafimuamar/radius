import assert from 'node:assert/strict'
import test from 'node:test'
import * as fs from 'node:fs'
import * as crypto from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { nativeBrowserHeapConfig, saveBrowserNativeProfile, createChatNativeHeapProfile } from './fixtures/chat-native-heap-profile.mjs'

test('native heap trace is bounded, main-process-only and requests no memory dumps', () => {
  const config = nativeBrowserHeapConfig(42)
  assert.deepEqual(config.included_process_ids, [42])
  assert.deepEqual(config.memory_dump_config.triggers, [])
  assert.equal(config.trace_buffer_size_in_kb, 65536)
  assert.deepEqual(config.nativeHeapProfiling, { samplingInterval: 131072, dumpInterval: 60000 })
  assert.throws(() => nativeBrowserHeapConfig(0))
})

test('serialized browser profile captures stacks with module identities and detaches its own debugger', async () => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'native-profile-')), file = join(directory, 'profile.json')
  let attached = false
  const debuggerClient = { isAttached: () => attached, attach() { attached = true }, detach() { attached = false },
    async sendCommand(method: string) { assert.equal(method, 'Memory.getBrowserSamplingProfile'); return { profile: {
      samples: [{ size: 4096, total: 131072, stack: ['0x1234'] }], modules: [{ uuid: 'fixture-build', baseAddress: '0x1000' }],
    } } } }
  try {
    const result = await runInNewContext(`(${saveBrowserNativeProfile.toString()})(contents,file,fs,crypto)`, {
      contents: { debugger: debuggerClient }, file, fs, crypto, Buffer, setTimeout, clearTimeout,
    })
    assert.equal(attached, false); assert.equal(result.samples, 1); assert.equal(result.modules, 1)
    assert.equal(result.estimatedLiveBytes, 131072)
    assert.equal(result.sha256, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'))
  } finally { fs.rmSync(directory, { recursive: true }) }
})

test('browser native profile preserves foreign debugger, bounds hangs and rejects empty evidence', async () => {
  for (const mode of ['attached', 'timeout', 'empty']) {
    let attached = mode === 'attached'
    const debuggerClient = { isAttached: () => attached, attach() { attached = true }, detach() { attached = false },
      sendCommand: () => mode === 'timeout' ? new Promise<never>(() => {}) : Promise.resolve({ profile: { samples: [], modules: [] } }) }
    await assert.rejects(saveBrowserNativeProfile({ debugger: debuggerClient }, '/unused', fs, crypto, 5),
      mode === 'attached' ? /untouched/ : mode === 'timeout' ? /timeout/ : /No native/)
    assert.equal(attached, mode === 'attached')
  }
})

test('native allocation diagnostic exports once and remains unqualified until decoded and symbolized', async () => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'native-heap-trace-')), local = join(directory, 'local'), evidence = join(directory, 'evidence')
  fs.mkdirSync(local); fs.mkdirSync(evidence)
  const report: { manifest: { longChatOnly: boolean; combinedChatProbe: boolean; nativeHeapProfile: boolean }; chatNativeHeap?: {
    completed: boolean; decoded: boolean; cleanupSucceeded: boolean; trace: { bytes: number }
  } } = { manifest: { longChatOnly: true, combinedChatProbe: false, nativeHeapProfile: true } }
  let stopped = 0
  const targets = { hostPid: 42, selectedPid: 42, tabs: [{ id: 1, pid: 42 }], processes: [{ pid: 42, type: 'Tab' }] }
  const probe = createChatNativeHeapProfile({ report, directory: evidence, localDirectory: local, helper: '/helper', appRoot: '/owned', save() {},
    async evaluate(code: string) {
      if (code === 'process.pid') return 99
      if (code.includes('readChatMemoryTargets')) return targets
      if (code.includes('startRecording')) return undefined
      if (code.includes('getTraceBufferUsage')) return { percentage: 0.1, value: 100 }
      if (code.includes('Memory.getBrowserSamplingProfile')) return { samples: 1, modules: 1 }
      if (code.includes('stopRecording')) { stopped++; const f = join(local, 'browser-native-allocations.pftrace'); fs.writeFileSync(f, 'test trace bytes'); return f }
      throw Error('Unexpected main request')
    },
    execute() { return { status: 0, stdout: JSON.stringify({ schemaVersion: 1, processes: [{ pid: 42, startAbsTime: '123',
      physicalFootprintBytes: 100, residentBytes: 50, wiredBytes: 0, lifetimePeakFootprintBytes: 100 }] }) } },
  })
  try {
    await probe.start({})
    assert.equal(await probe.observe(0), false)
    assert.equal(await probe.observe(180000), true)
    await probe.cleanup(); await probe.cleanup()
    assert.equal(stopped, 1)
    assert.equal(report.chatNativeHeap!.completed, true)
    assert.equal(report.chatNativeHeap!.decoded, false)
    assert.equal(report.chatNativeHeap!.cleanupSucceeded, true)
    assert.equal(report.chatNativeHeap!.trace.bytes, 16)
  } finally { fs.rmSync(directory, { recursive: true }) }
})

test('trace export failure is recorded immediately without losing profile evidence or counter cleanup', async () => {
  const report: { manifest: { longChatOnly: boolean; combinedChatProbe: boolean; nativeHeapProfile: boolean };
    chatNativeHeap?: { status: string; profile: { sha256: string }; completed: boolean; cleanupSucceeded: boolean };
    chatNativeMemory?: { cleanupSucceeded: boolean } } = {
    manifest: { longChatOnly: true, combinedChatProbe: false, nativeHeapProfile: true },
  }
  let stops = 0
  const probe = createChatNativeHeapProfile({ report, directory: '/evidence', localDirectory: '/local', save() {},
    async evaluate(code: string) {
      if (code === 'process.pid') return 99
      if (code.includes('startRecording')) return undefined
      if (code.includes('readChatMemoryTargets')) return { hostPid: 42, selectedPid: 42, tabs: [{ id: 1, pid: 42 }], processes: [{ pid: 42, type: 'Tab' }] }
      if (code.includes('getTraceBufferUsage')) return { percentage: 0.01 }
      if (code.includes('Memory.getBrowserSamplingProfile')) return { sha256: 'saved-profile', samples: 10 }
      if (code.includes('stopRecording')) { stops++; throw Error('Inspector timeout') }
      throw Error('Unexpected request')
    },
    execute() { return { status: 0, stdout: JSON.stringify({ schemaVersion: 1, processes: [{ pid: 42, startAbsTime: '123',
      physicalFootprintBytes: 100, residentBytes: 50, wiredBytes: 0, lifetimePeakFootprintBytes: 100 }] }) } },
  })
  await probe.start({})
  await assert.rejects(probe.observe(180000), /Inspector timeout/)
  assert.equal(report.chatNativeHeap!.status, 'trace-export-failed')
  assert.equal(report.chatNativeHeap!.profile.sha256, 'saved-profile')
  assert.equal(report.chatNativeHeap!.completed, false)
  await assert.rejects(probe.cleanup(), /Inspector timeout/)
  assert.equal(stops, 1); assert.equal(report.chatNativeHeap!.cleanupSucceeded, false)
  assert.equal(report.chatNativeMemory!.cleanupSucceeded, true)
})
