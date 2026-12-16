import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createContext, runInContext, runInNewContext } from 'node:vm'
import { installChatHeapProbe, createChatHeapAllocationProbe, createChatPageHeapSnapshotProbe } from './fixtures/chat-heap-allocation-probe.mjs'

class Client extends EventEmitter {
  attached = false
  calls: string[] = []
  fail = ''
  chunks = ['{"snapshot":', '{"node_count":1}}']
  isAttached() { return this.attached }
  attach() { this.attached = true }
  detach() { this.attached = false }
  async sendCommand(name: string) {
    this.calls.push(name)
    if (name === this.fail) throw Error('injected failure')
    if (name === 'Runtime.getHeapUsage') return { usedSize: 42 }
    if (name === 'HeapProfiler.getSamplingProfile') return { profile: { head: { id: 1 }, samples: [] } }
    if (name === 'HeapProfiler.takeHeapSnapshot') for (const chunk of this.chunks) this.emit('message', {}, 'HeapProfiler.addHeapSnapshotChunk', { chunk })
    return {}
  }
}

test('serialized heap probe saves profiles and streamed snapshots without collecting explicitly or returning heap objects', async () => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'chat-heap-probe-')), client = new Client()
  try {
    const contents = { debugger: client, getOSProcessId: () => 42 }
    const probe = await runInNewContext(`(${installChatHeapProbe.toString()})(contents,directory,fs,createHash)`, { contents, directory, fs, createHash, Buffer, setTimeout, clearTimeout })
    const allocation = await probe.sample('at-60s'), snapshot = await probe.snapshot('at-300s')
    assert.equal(allocation.heap.usedSize, 42)
    assert(!('profile' in allocation))
    assert.equal(JSON.parse(fs.readFileSync(snapshot.file, 'utf8')).snapshot.node_count, 1)
    assert.equal(snapshot.sha256, createHash('sha256').update(fs.readFileSync(snapshot.file)).digest('hex'))
    assert.equal(client.listenerCount('message'), 0)
    assert(!client.calls.includes('HeapProfiler.collectGarbage'))
    await probe.dispose(); await probe.dispose()
    assert.equal(client.attached, false)
    assert.equal(client.calls.filter(n => n === 'HeapProfiler.stopSampling').length, 1)
    await assert.rejects(probe.sample('after-close'), /not active/)
  } finally { fs.rmSync(directory, { recursive: true }) }
})

test('heap probe preserves another debugger and detaches its own failed start', async () => {
  const client = new Client(), contents = { debugger: client, getOSProcessId: () => 42 }
  client.attached = true
  await assert.rejects(installChatHeapProbe(contents, '/unused', fs, createHash), /existing/)
  assert.equal(client.attached, true)
  client.attached = false; client.fail = 'HeapProfiler.startSampling'
  await assert.rejects(installChatHeapProbe(contents, '/unused', fs, createHash), /injected/)
  assert.equal(client.attached, false)
})

test('unresponsive debugger setup identifies the command and releases its attachment', async () => {
  const client = new Client(), send = client.sendCommand.bind(client)
  client.sendCommand = name => name === 'HeapProfiler.enable' ? new Promise<never>(() => {}) : send(name)
  await assert.rejects(installChatHeapProbe({ debugger: client }, '/unused', fs, createHash, { commandTimeoutMs: 5 }), /HeapProfiler.enable command timeout/)
  assert.equal(client.attached, false)
})

test('oversized or rejected heap snapshots stay partial, release listeners and detach', async () => {
  for (const fail of ['', 'HeapProfiler.takeHeapSnapshot']) {
    const directory = fs.mkdtempSync(join(tmpdir(), 'chat-heap-probe-')), client = new Client()
    client.fail = fail
    try {
      const probe = await installChatHeapProbe({ debugger: client, getOSProcessId: () => 42 }, directory, fs, createHash, { maxSnapshotBytes: 10 })
      await assert.rejects(probe.snapshot('cap'), /capture cap|injected/)
      assert.equal(client.attached, false)
      assert.equal(client.listenerCount('message'), 0)
      assert.equal(fs.existsSync(join(directory, 'chat-host-cap.heapsnapshot')), false)
      assert.equal(fs.existsSync(join(directory, 'chat-host-cap.heapsnapshot.partial')), true)
      await probe.dispose()
    } finally { fs.rmSync(directory, { recursive: true }) }
  }
})

test('diagnostic schedule stops only after all three profiles and snapshot, and records cleanup', async () => {
  const report: { manifest: { longChatOnly: boolean; combinedChatProbe: boolean }; chatHeapAllocation?: {
    samples: unknown[]; completed: boolean; cleanupSucceeded?: boolean
  } } = { manifest: { longChatOnly: true, combinedChatProbe: false } }
  const calls: string[] = []
  const probe = createChatHeapAllocationProbe({ report, directory: '/owned', save() {}, async evaluate(code: string) {
    calls.push(code); return { file: '/owned/capture', bytes: 10, pid: 42 }
  } })
  await probe.start()
  for (const [elapsed, done] of [[59999, false], [60000, false], [180000, false], [299999, false], [300000, true]] as const)
    assert.equal(await probe.observe(elapsed), done)
  assert.equal(report.chatHeapAllocation!.samples.length, 3)
  assert.equal(report.chatHeapAllocation!.completed, true)
  await probe.cleanup()
  assert.equal(report.chatHeapAllocation!.cleanupSucceeded, true)
  assert(calls.at(-1)?.includes('delete globalThis.__chatHeapProbe'))
  assert.throws(() => createChatHeapAllocationProbe({ report: { manifest: { longChatOnly: false } } }), /Expected/)
})

test('snapshot timeout releases the owned debugger and preserves only a partial file', async () => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'chat-heap-probe-')), client = new Client()
  const send = client.sendCommand.bind(client)
  client.sendCommand = async name => name === 'HeapProfiler.takeHeapSnapshot' ? new Promise<never>(() => {}) : send(name)
  try {
    const probe = await installChatHeapProbe({ debugger: client, getOSProcessId: () => 42 }, directory, fs, createHash, { timeoutMs: 5 })
    await assert.rejects(probe.snapshot('timeout'), /capture timeout/)
    assert.equal(client.attached, false)
    assert.equal(client.listenerCount('message'), 0)
    assert.equal(fs.existsSync(join(directory, 'chat-host-timeout.heapsnapshot')), false)
    await probe.dispose()
  } finally { fs.rmSync(directory, { recursive: true }) }
})

test('earlier retaining-path capture keeps the same cap and reports snapshot failure explicitly', async () => {
  const report: { manifest: { longChatOnly: boolean; combinedChatProbe: boolean }; chatHeapAllocation?: {
    samples: unknown[]; completed: boolean; maximumSnapshotBytes: number; status: string; error?: string
  } } = { manifest: { longChatOnly: true, combinedChatProbe: false } }
  const calls: string[] = []
  const probe = createChatHeapAllocationProbe({ report, directory: '/owned', snapshotAfterMs: 180000, save() {}, async evaluate(code: string) {
    calls.push(code)
    if (code.includes(".snapshot(")) throw Error('capture cap')
    return { file: '/owned/capture', bytes: 10, pid: 42 }
  } })
  await probe.start()
  assert.equal(await probe.observe(60000), false)
  await assert.rejects(probe.observe(180000), /capture cap/)
  assert.equal(report.chatHeapAllocation!.samples.length, 2)
  assert.equal(report.chatHeapAllocation!.maximumSnapshotBytes, 512 * 1024 ** 2)
  assert.equal(report.chatHeapAllocation!.completed, false)
  assert.equal(report.chatHeapAllocation!.status, 'failed')
  assert(calls.at(-1)?.includes('at-180s'))
  assert.throws(() => createChatHeapAllocationProbe({ report, snapshotAfterMs: 1000 }), /bounded/)
})

test('capture abort marker and invalid file labels cannot produce completed evidence', async () => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'chat-heap-probe-')), client = new Client()
  try {
    const probe = await installChatHeapProbe({ debugger: client, getOSProcessId: () => 42 }, directory, fs, createHash)
    await assert.rejects(probe.sample('../outside'), /Invalid owned capture label/)
    fs.writeFileSync(join(directory, 'abort.json'), '{}')
    await assert.rejects(probe.sample('abort'), /storage reserve abort/)
    await assert.rejects(probe.snapshot('abort'), /storage reserve abort/)
    await probe.dispose()
    assert.equal(client.attached, false)
    assert.deepEqual(fs.readdirSync(directory), ['abort.json'])
  } finally { fs.rmSync(directory, { recursive: true }) }
})

test('chat-page snapshot attaches only at the capture boundary and records the actual guest PID', async () => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'chat-page-heap-probe-')), client = new Client()
  const page = { debugger: client, getOSProcessId: () => 99, isDestroyed: () => false,
    getURL: () => 'radius://chat/?id=heavy-fixture-0', isFocused: () => false, getBrowserResourceState: () => ({ lifecycleState: 'running' }) }
  const context = createContext({ Buffer, URL, setTimeout, clearTimeout, __memoryFixture: { w: { getActiveBrowserTabId: () => 43 } },
    process: { mainModule: { require: (name: string) => {
      if (name === 'electron') return { webContents: { fromId: (id: number) => { assert.equal(id, 42); return page } } }
      if (name === 'node:fs') return fs
      if (name === 'node:crypto') return { createHash }
      throw Error('Unexpected dependency')
    } } } })
  const report: { manifest: { longChatOnly: boolean; combinedChatProbe: boolean }; chatHeapAllocation?: {
    targetRole: string; pid: number; completed: boolean; cleanupSucceeded?: boolean; snapshot: { file: string }; heapBeforeSnapshot: { usedSize: number }
  } } = { manifest: { longChatOnly: true, combinedChatProbe: false } }
  const probe = createChatPageHeapSnapshotProbe({ report, directory, save() {}, evaluate: (code: string) => runInContext(code, context) })
  try {
    await assert.rejects(probe.start({ chatPageId: -1 }), /owned chat page/)
    await probe.start({ chatPages: [{ pageId: 42, tabId: 43, conversationId: 'heavy-fixture-0' }] })
    assert.equal(client.isAttached(), false, 'Wheel interactions retain exclusive debugger ownership')
    assert.equal(await probe.observe(59999), false)
    assert.equal(client.calls.length, 0)
    await assert.rejects(probe.observe(60000, { chatPageId: 999 }), /selected owned chat page/)
    assert.equal(await probe.observe(60000, { chatPageId: 42 }), true)
    assert.equal(report.chatHeapAllocation!.targetRole, 'chat-page')
    assert.equal(report.chatHeapAllocation!.pid, 99)
    assert.equal(report.chatHeapAllocation!.heapBeforeSnapshot.usedSize, 42)
    assert.equal(report.chatHeapAllocation!.snapshot.file, join(directory, 'chat-page-at-60s.heapsnapshot'))
    assert(!client.calls.includes('HeapProfiler.getSamplingProfile'), 'No interval allocation profile is claimed')
    assert(!client.calls.includes('HeapProfiler.collectGarbage'))
    await probe.cleanup()
    assert.equal(report.chatHeapAllocation!.cleanupSucceeded, true)
    assert.equal(client.isAttached(), false)
  } finally { await probe.cleanup(); fs.rmSync(directory, { recursive: true }) }
})

test('guest heap diagnostics refuse foreign or hidden pages and leave an existing debugger untouched', async () => {
  for (const mode of ['foreign', 'hidden', 'attached']) {
    const foreign = mode === 'foreign'
    const client = new Client(); client.attached = mode === 'attached'
    const page = { debugger: client, isDestroyed: () => false,
      getOSProcessId: () => 99, isFocused: () => true, getBrowserResourceState: () => ({}),
      getURL: () => foreign ? 'https://example.test/private' : 'radius://chat/?id=heavy-fixture-0' }
    const context = createContext({ Buffer, URL, setTimeout, clearTimeout, __memoryFixture: { w: { getActiveBrowserTabId: () => mode === 'hidden' ? 44 : 43 } },
      process: { mainModule: { require: (name: string) => name === 'electron'
        ? { webContents: { fromId: () => page } } : name === 'node:fs' ? fs : { createHash } } } })
    const report: { manifest: { longChatOnly: boolean; combinedChatProbe: boolean }; chatHeapAllocation?: { completed: boolean; status: string } } = {
      manifest: { longChatOnly: true, combinedChatProbe: false },
    }
    const probe = createChatPageHeapSnapshotProbe({ report, directory: '/unused', save() {}, evaluate: (code: string) => runInContext(code, context) })
    await probe.start({ chatPages: [{ pageId: 42, tabId: 43, conversationId: 'heavy-fixture-0' }] })
    await assert.rejects(probe.observe(60000, { chatPageId: 42 }), foreign ? /foreign page/ : mode === 'hidden' ? /nonselected chat page/ : /existing debugger/)
    assert.equal(report.chatHeapAllocation!.completed, false)
    assert.equal(report.chatHeapAllocation!.status, 'failed')
    await probe.cleanup()
    assert.equal(client.attached, mode === 'attached')
    assert.equal(client.calls.length, 0)
  }
  const client = new Client()
  await assert.rejects(installChatHeapProbe({ debugger: client }, '/unused', fs, createHash, { filePrefix: '../escape' }), /capture prefix/)
  assert.equal(client.attached, false)
})
