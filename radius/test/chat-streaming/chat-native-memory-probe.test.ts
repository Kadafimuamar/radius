import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import { createChatNativeMemoryProbe, joinNativeMemorySample, readChatMemoryTargets } from './fixtures/chat-native-memory-probe.mjs'
import { isHeavyChatAcceptance } from './fixtures/packaged-heavy-chat-probe.mjs'

const targets = { hostPid: 11, selectedPid: 12, tabs: [{ id: 21, pid: 12 }],
  processes: [{ pid: 10, type: 'Browser' }, { pid: 11, type: 'Tab' }, { pid: 12, type: 'Tab' }] }
const usage = (pid: number) => ({ pid, startAbsTime: '123456789012345678', physicalFootprintBytes: pid * 100,
  residentBytes: pid * 20, wiredBytes: 0, lifetimePeakFootprintBytes: pid * 200 })
const native = { schemaVersion: 1, processes: targets.processes.map(p => usage(p.pid)) }
type DiagnosticReport = { manifest: { longChatOnly: boolean; combinedChatProbe: boolean }; chatNativeMemory?: {
  samples: unknown[]; completed: boolean; cleanupSucceeded?: boolean; regions: { allocatorDetailsComplete: boolean; allocatorWarnings: string | null }[]
} }

test('completed diagnostic capture cannot pass a full workload gate even if a caller sets success', () => {
  assert(isHeavyChatAcceptance({ heavyChat: { passed: true } }))
  assert(!isHeavyChatAcceptance({ heavyChat: { passed: false } }))
  assert(!isHeavyChatAcceptance({ diagnosticCompleted: true, diagnosticOnly: true, heavyChat: { passed: true } }))
  assert(!isHeavyChatAcceptance({ heavyChat: { passed: true, diagnosticOnly: true } }))
  for (const key of ['heapAllocationDiagnostic', 'nativeMemoryDiagnostic', 'nativeHeapProfile', 'chatTransportVolume'])
    assert(!isHeavyChatAcceptance({ manifest: { [key]: true }, heavyChat: { passed: true } }))
})

test('native sample joins exact PIDs and counts each renderer process once, not each tab', () => {
  const result = joinNativeMemorySample({ ...targets, tabs: [...targets.tabs, { id: 22, pid: 12 }] }, native)
  assert.equal(result.rendererFootprintBytes, 2300)
  assert.equal(result.allProcessFootprintBytes, 3300)
  assert.deepEqual(result.processes[2].roles, ['selected-tab', 'tab:21', 'tab:22'])
  assert.equal(result.processes[0].startAbsTime, '123456789012345678')
  assert.throws(() => joinNativeMemorySample(targets, { ...native, processes: [usage(10)] }), /Missing/)
  assert.throws(() => joinNativeMemorySample(targets, { ...native, processes: [usage(10), usage(11), usage(99)] }), /Foreign/)
  const partial = joinNativeMemorySample(targets, { ...native, processes: [usage(10), usage(11), { pid: 12, error: 'gone' }] })
  assert.equal(partial.complete, false); assert.equal(partial.rendererFootprintBytes, null)
  assert.equal(partial.allProcessFootprintBytes, null)
})

test('native target discovery is serializable and uses native getters without renderer work', () => {
  const page = { getOSProcessId: () => 12 }
  const w = { getActiveBrowserTabId: () => 21, webContents: { getOSProcessId: () => 11 },
    getBrowserTabs: () => [{ id: 21, webContents: page, discarded: false, crashed: false }] }
  const e = { app: { getAppMetrics: () => targets.processes, getBrowserResourceBudget: () => ({ samples: 1 }) } }
  const result = runInNewContext(`(${readChatMemoryTargets.toString()})(e,w)`, { e, w })
  assert.equal(result.selectedPid, 12); assert.equal(result.hostPid, 11)
  assert.equal(result.processes.length, 3)
})

test('native diagnostic samples without heap commands and captures owned regions only at the endpoint', async () => {
  const report: DiagnosticReport = { manifest: { longChatOnly: true, combinedChatProbe: false } }
  const calls: { file: string; args: string[] }[] = [], files: string[] = []
  const probe = createChatNativeMemoryProbe({ report, save() {}, directory: '/evidence', helper: '/helper', appRoot: '/app',
    evaluate: async () => targets, write: (file: string) => files.push(file),
    execute: (file: string, args: string[]) => {
      calls.push({ file, args })
      const pids = file === '/helper' ? args.slice(2).map(Number) : []
      return { status: 0, stdout: file === '/helper' ? JSON.stringify({ schemaVersion: 1, processes: pids.map(usage) }) : 'TOTAL: native region summary', stderr: file === '/helper' ? '' : 'Cannot examine PartitionAlloc zone: incompatible architecture' }
    } })
  await probe.start()
  assert.equal(await probe.observe(0), false)
  assert.equal(await probe.observe(14999), false)
  assert.equal(calls.length, 1)
  assert.equal(await probe.observe(15000), false)
  assert.equal(await probe.observe(300000), true)
  assert.equal(report.chatNativeMemory!.samples.length, 3)
  assert.equal(report.chatNativeMemory!.completed, true)
  assert.deepEqual(calls.filter(c => c.file === '/usr/bin/vmmap').map(c => c.args), [['-summary', '-wide', '12'], ['-summary', '-wide', '11']])
  assert.equal(files.length, 2)
  assert(report.chatNativeMemory!.regions.every(r => !r.allocatorDetailsComplete && r.allocatorWarnings?.includes('PartitionAlloc')))
  await probe.cleanup(); assert.equal(report.chatNativeMemory!.cleanupSucceeded, true)
})

test('native diagnostics refuse PID reuse before region inspection and never promote partial evidence', async () => {
  for (const failure of ['reuse', 'vmmap']) {
    const report: DiagnosticReport = { manifest: { longChatOnly: true, combinedChatProbe: false } }
    let regions = 0
    const probe = createChatNativeMemoryProbe({ report, save() {}, directory: '/evidence', helper: '/helper', appRoot: '/app',
      evaluate: async () => targets, write() {}, execute: (file: string, args: string[]) => {
        if (file === '/usr/bin/vmmap') { regions++; return { status: 1, stdout: '', stderr: 'permission denied' } }
        return { status: 0, stdout: JSON.stringify({ schemaVersion: 1, processes: args.slice(2).map(Number).map(pid => ({ ...usage(pid),
          ...(failure === 'reuse' && args.length === 3 ? { startAbsTime: '999' } : {}) })) }) }
      } })
    await probe.start()
    await assert.rejects(probe.observe(300000), failure === 'reuse' ? /identity changed/ : /summary incomplete/)
    assert.equal(report.chatNativeMemory!.completed, false)
    if (failure === 'reuse') assert.equal(regions, 0)
    await probe.cleanup()
  }
})

test('macOS native helper reads actual owned process counters and rejects invalid or foreign targets', { skip: process.platform !== 'darwin' }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'chat-native-memory-')), binary = join(directory, 'probe')
  try {
    const compiled = spawnSync('/usr/bin/xcrun', ['clang', '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2',
      'test/chat-streaming/fixtures/mac-process-memory.c', '-o', binary], { encoding: 'utf8', timeout: 30000 })
    assert.equal(compiled.status, 0, compiled.stderr)
    const call = (root: string, pid = String(process.pid)) => spawnSync(binary, ['--root', root, pid], { encoding: 'utf8', timeout: 5000 })
    const result = call(dirname(realpathSync(process.execPath)))
    assert.equal(result.status, 0, result.stderr)
    const current = JSON.parse(result.stdout).processes[0]
    assert.equal(current.pid, process.pid); assert(!current.error)
    assert(current.physicalFootprintBytes > 0 && current.residentBytes > 0)
    assert(current.lifetimePeakFootprintBytes >= current.physicalFootprintBytes)
    assert.match(current.startAbsTime, /^[1-9][0-9]*$/)
    assert.match(JSON.parse(call(directory).stdout).processes[0].error, /outside owned root/)
    for (const pid of ['0', '-1', 'NaN', '1oops', '999999999999999999']) assert.equal(call(directory, pid).status, 2)
  } finally { rmSync(directory, { recursive: true }) }
})
