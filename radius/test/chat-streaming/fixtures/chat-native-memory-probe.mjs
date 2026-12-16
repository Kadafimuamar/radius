import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { Buffer } from 'node:buffer'
import { performance } from 'node:perf_hooks'

/** Serialize into main. Native getters only; no renderer evaluation or leases. */
export function readChatMemoryTargets(e, w, mainProcess) {
  const activeTabId = w.getActiveBrowserTabId()
  const tabs = w.getBrowserTabs().map(t => ({ id: t.id, pid: t.webContents?.getOSProcessId() ?? 0,
    discarded: t.discarded, crashed: t.crashed }))
  return { hostPid: w.webContents.getOSProcessId(), activeTabId,
    selectedPid: tabs.find(t => t.id === activeTabId)?.pid ?? 0, tabs,
    processes: e.app.getAppMetrics().map(p => ({ pid: p.pid, type: p.type })),
    budget: e.app.getBrowserResourceBudget(), mainProcess }
}

export function joinNativeMemorySample(targets, native) {
  assert(Array.isArray(targets.processes) && targets.processes.length > 0)
  const expected = new Map(targets.processes.map(p => [p.pid, p]))
  assert.equal(expected.size, targets.processes.length, 'Duplicate app PID')
  assert.equal(native.schemaVersion, 1)
  assert.equal(native.processes.length, expected.size, 'Missing native process sample')
  const seen = new Set()
  const processes = native.processes.map(p => {
    assert(expected.has(p.pid) && !seen.has(p.pid), 'Foreign or duplicate native PID'); seen.add(p.pid)
    const roles = [p.pid === targets.hostPid ? 'host' : null, p.pid === targets.selectedPid ? 'selected-tab' : null,
      ...targets.tabs.filter(t => t.pid === p.pid).map(t => 'tab:' + t.id)].filter(Boolean)
    if (p.error) return { ...p, type: expected.get(p.pid).type, roles }
    assert(typeof p.startAbsTime === 'string' && /^[1-9][0-9]*$/.test(p.startAbsTime))
    for (const key of ['physicalFootprintBytes', 'residentBytes', 'wiredBytes', 'lifetimePeakFootprintBytes'])
      assert(Number.isSafeInteger(p[key]) && p[key] >= 0, 'Invalid native ' + key)
    assert(p.lifetimePeakFootprintBytes >= p.physicalFootprintBytes, 'Peak below current footprint')
    return { ...p, type: expected.get(p.pid).type, roles }
  })
  const complete = processes.every(p => !p.error)
  // Partial evidence stays partial; never turn inaccessible memory into zero.
  const total = type => complete ? processes.filter(p => !type || p.type === type).reduce((n, p) => n + p.physicalFootprintBytes, 0) : null
  return { complete, processes, allProcessFootprintBytes: total(), rendererFootprintBytes: total('Tab') }
}

export function createChatNativeMemoryProbe({ evaluate, report, save, directory, helper, appRoot,
  execute = spawnSync, write = writeFileSync, now = () => performance.now(), endpointMs = 300000, captureRegions = true }) {
  assert.equal(report.manifest.longChatOnly, true)
  assert.equal(report.manifest.combinedChatProbe, false)
  assert([180000, 300000].includes(endpointMs)); assert.equal(typeof captureRegions, 'boolean')
  const record = report.chatNativeMemory = { status: 'created', completed: false, samples: [], regions: [],
    targetSeconds: endpointMs / 1000, captureRegions, sampleIntervalSeconds: 15,
    scope: `Diagnostic: per-process OS counters during unchanged long replay${captureRegions ? ', then bounded vmmap summaries' : ', without vmmap inspection'}. This OS-counter probe adds no heap snapshots, renderer execution, focus changes, forced GC or memory-policy changes. Not latency, output integrity, retirement or memory-settlement acceptance.` }
  let nextSampleMs = 0
  const collect = async elapsedMs => {
    const started = now()
    const targets = await evaluate(`(()=>{const {e,w}=globalThis.__memoryFixture;return (${readChatMemoryTargets.toString()})(e,w,{pid:process.pid,memoryUsage:process.memoryUsage()});})()`)
    assert(targets.processes.length > 0 && targets.processes.length <= 64)
    for (const p of targets.processes) assert(Number.isSafeInteger(p.pid) && p.pid > 0)
    const native = execute(helper, ['--root', appRoot, ...targets.processes.map(p => String(p.pid))], { encoding: 'utf8', timeout: 5000, maxBuffer: 1024 ** 2 })
    assert.equal(native.status, 0, native.error?.message || native.stderr)
    const joined = joinNativeMemorySample(targets, JSON.parse(native.stdout))
    const sample = { at: new Date().toISOString(), elapsedMs, collectionMs: now() - started, targets, ...joined }
    record.samples.push(sample); save()
    return sample
  }
  return {
    async start() { record.status = 'sampling'; save() },
    async observe(elapsedMs) {
      if (record.completed) return true
      if (elapsedMs < nextSampleMs) return false
      nextSampleMs = (Math.floor(elapsedMs / 15000) + 1) * 15000
      const sample = await collect(elapsedMs)
      if (elapsedMs < endpointMs) return false
      record.status = 'region-summaries'; save()
      assert(record.samples.every(s => s.complete), 'Native time series is incomplete')
      const largest = [...sample.processes].sort((a, b) => b.physicalFootprintBytes - a.physicalFootprintBytes)[0]
      const pids = captureRegions ? [...new Set([largest.pid, sample.targets.hostPid, sample.targets.selectedPid])] : []
      for (const pid of pids) {
        const process = sample.processes.find(p => p.pid === pid)
        assert(process, 'Region target must be an owned measured process')
        // Recheck executable ownership and process birth immediately before
        // region inspection, rather than trusting a previously observed PID.
        const check = execute(helper, ['--root', appRoot, String(pid)], { encoding: 'utf8', timeout: 5000, maxBuffer: 65536 })
        assert.equal(check.status, 0)
        const current = JSON.parse(check.stdout).processes[0]
        assert(!current.error && current.pid === pid && current.startAbsTime === process.startAbsTime, 'Region PID identity changed')
        const start = now()
        const result = execute('/usr/bin/vmmap', ['-summary', '-wide', String(pid)], { encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 ** 2 })
        const bytes = Buffer.from(JSON.stringify({ pid, startAbsTime: process.startAbsTime, status: result.status,
          signal: result.signal, error: result.error?.message, stdout: result.stdout, stderr: result.stderr }))
        const file = join(directory, `chat-native-regions-${pid}.json`)
        write(file, bytes, { flag: 'wx' })
        record.regions.push({ pid, roles: process.roles, file, bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'), durationMs: now() - start, status: result.status,
          allocatorWarnings: result.stderr?.trim() || null,
          allocatorDetailsComplete: result.status === 0 && !result.stderr?.trim(),
          succeeded: result.status === 0 && Boolean(result.stdout?.trim()) }); save()
      }
      assert(record.regions.every(r => r.succeeded), 'Native region summary incomplete')
      record.completed = true; record.status = 'captured'; save(); return true
    },
    async cleanup() { record.cleanupSucceeded = true; save() },
  }
}
