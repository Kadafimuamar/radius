import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createSocket } from 'node:dgram'
import { combinedPageHtml, readLoopbackMedia, stopLoopbackMedia, stunBindingResponse, startLocalStunFixture, collectDownloadEvidence, installNativePreparationObserver, createCombinedBrowserLoad, inspectDocumentExecution, probeDocumentWithBackgroundLease, probeHostWithBackgroundLease, combinedSpaceIndex, summarizeCombinedLifecycle, readCombinedLifecycleHosts } from './fixtures/packaged-combined-load-probe.mjs'

test('stable baseline lifecycle observation retains missing APIs as null, never fake checkpoints', () => {
  const contents = { getOSProcessId: () => 101 }
  const electron = { BrowserWindow: { fromId: (id: number) => ({ id, webContents: contents, getBrowserTabs: () => [] }) } }
  const hosts = runInNewContext(`(${readCombinedLifecycleHosts.toString()})(electron,[{windowId:4}])`, { electron })
  assert.equal(hosts[0].state, null)
  assert.equal(hosts[0].resource, null)
  hosts[0].coldCandidate = true
  const summary = summarizeCombinedLifecycle([{ elapsedMs: 700000, runtime: { active: 8 }, hosts }])
  assert.equal(summary.stableCheckpoint, false)
  assert.deepEqual(summary.checkpointedWindowIds, [])
  Object.assign(contents, { getRestorableHostState() { throw Error('native getter failed') } })
  assert.throws(() => readCombinedLifecycleHosts(electron, [{ windowId: 4 }]), /native getter failed/)
})

test('only the explicit baseline may report lifecycle qualification unavailable; candidate gates stay strict', async () => {
  for (const role of ['baseline', 'candidate']) {
    const report = { manifest: { packageReceipt: { optimizationRole: role } } } as {
      manifest: { packageReceipt: { optimizationRole: string } }, comparisonOnly?: boolean,
      combinedBrowser: { lifecycle: { observations: unknown[], passed?: boolean | null, qualification?: string } },
    }
    if (role === 'candidate') assert.throws(() => createCombinedBrowserLoad({ report, requireMemoryOptimizations: false }), /Only an explicitly/)
    const fixture = createCombinedBrowserLoad({ report, save() {}, stun: { url: 'isolated-test' },
      combinedLifecycle: true, requireMemoryOptimizations: role !== 'baseline' })
    const lifecycle = report.combinedBrowser.lifecycle
    await assert.rejects(fixture.verifyLifecycle(), /Eight streams must remain active/)
    lifecycle.observations.push({ elapsedMs: 700000, runtime: { active: 8 }, hosts: [] })
    if (role === 'baseline') {
      await fixture.verifyLifecycle()
      assert.equal(report.comparisonOnly, true)
      assert.equal(lifecycle.passed, null)
      assert.equal(lifecycle.qualification, 'unavailable-in-stable-baseline')
    } else {
      await assert.rejects(fixture.verifyLifecycle(), /Require an observed native discard/)
      assert.equal(lifecycle.passed, undefined)
    }
  }
})

test('serialized lifecycle snapshot preserves discarded tabs and cold checkpoints using only native getters', () => {
  const spaces = Array.from({ length: 7 }, (_, index) => ({ windowId: index + 1 }))
  const electron = { BrowserWindow: { fromId: (id: number) => ({ id,
    webContents: {
      getOSProcessId: () => id < 4 ? 100 + id : 0,
      getRestorableHostState: () => ({ phase: id < 4 ? 'ready' : 'checkpointed', checkpointBytes: id < 4 ? 0 : 123 }),
      getBrowserResourceState: () => ({ pendingHostActivities: [] }),
      executeJavaScript: () => { throw Error('Native-only observation must not execute in a renderer') },
    },
    getBrowserTabs: () => [{ id: id * 10, discarded: id >= 4, crashed: false,
      ...(id < 4 ? { webContents: { getOSProcessId: () => 200 + id } } : {}) }],
  }) } }
  const snapshot = runInNewContext(`(${readCombinedLifecycleHosts.toString()})(electron,spaces)`, { electron, spaces })
  assert.equal(snapshot.length, 7)
  assert.equal(snapshot[2].coldCandidate, false)
  assert.equal(snapshot[3].coldCandidate, true)
  assert.equal(snapshot[3].state.checkpointBytes, 123)
  assert.equal(snapshot[3].tabs[0].discarded, true)
  assert.equal(snapshot[3].tabs[0].pid, 0)
  assert.equal(snapshot[0].tabs[0].pid, 201)
})

test('long-run failure saves passive lifecycle state before other diagnostic probes', async () => {
  const report = {} as { combinedBrowser: { lifecycle: {
    failureObservation?: { elapsedMs: number | null; hosts: unknown[] }; failureSnapshotError?: string
  } } }
  const calls: string[] = []
  const hosts = [{ windowId: 1, state: { phase: 'checkpointed', checkpointBytes: 123 }, tabs: [{ id: 10, discarded: true }] }]
  let saves = 0
  const fixture = createCombinedBrowserLoad({ report, save() { saves++ }, stun: { url: 'isolated-test' }, combinedLifecycle: true,
    async evaluate(code: string) {
      calls.push(code)
      if (code.includes('readCombinedLifecycleHosts')) {
        assert.equal(calls.length, 1)
        assert(!/executeJavaScript|\.attach\(|BackgroundRendering|\.discard\(/.test(code))
        return { runtime: { active: 8 }, budget: { successfulPasses: 1 }, hosts }
      }
      assert(saves > 0, 'Native failure observation must already be persisted')
      return undefined
    },
  })
  await fixture.diagnose()
  assert.deepEqual(report.combinedBrowser.lifecycle.failureObservation?.hosts, hosts)
  assert.equal(report.combinedBrowser.lifecycle.failureObservation?.elapsedMs, null)
  assert.equal(report.combinedBrowser.lifecycle.failureSnapshotError, undefined)
})

test('failed passive snapshot is explicit and does not prevent the remaining diagnostics', async () => {
  const report = {} as { combinedBrowser: { lifecycle: { failureSnapshotError?: string } } }
  const calls: string[] = []
  const fixture = createCombinedBrowserLoad({ report, save() {}, stun: { url: 'isolated-test' }, combinedLifecycle: true,
    async evaluate(code: string) {
      calls.push(code)
      if (code.includes('readCombinedLifecycleHosts')) throw Error('Native snapshot unavailable')
      return undefined
    },
  })
  await fixture.diagnose()
  assert.match(report.combinedBrowser.lifecycle.failureSnapshotError!, /Native snapshot unavailable/)
  assert(calls.some(code => code.includes('__combinedPreparationObserver')))
})

test('host-delivery diagnostic rejects absent or inconsistent native labels and still restores observation', async () => {
  for (const resource of [{}, { pendingHostActivities: [], hasPendingHostActivity: true }]) {
    const report = {} as { combinedBrowser: { spaces: unknown[], hostDeliveries: { observations: unknown[], error?: string } } }
    let restored = false
    const fixture = createCombinedBrowserLoad({ report, save() {}, stun: { url: 'isolated-test' },
      hostDeliveryDiagnostic: true, installDeliveryProbe() {},
      async evaluate(code: string) {
        if (code.includes('probe.snapshot()')) return { delivery: {}, hosts: [{ resource }] }
        if (code.includes('delete globalThis.__combinedHostDeliveries')) restored = true
        return true
      },
    })
    report.combinedBrowser.spaces.push({ windowId: 1 })
    await fixture.cleanup()
    assert(report.combinedBrowser.hostDeliveries.error)
    assert.equal(report.combinedBrowser.hostDeliveries.observations.length, 0)
    assert.equal(restored, true)
  }
})

test('host-delivery diagnostic retains matching activity labels without renderer execution', async () => {
  const report = {} as { combinedBrowser: { spaces: unknown[], hostDeliveries: { observations: unknown[], error?: string } } }
  const fixture = createCombinedBrowserLoad({ report, save() {}, stun: { url: 'isolated-test' },
    hostDeliveryDiagnostic: true, installDeliveryProbe() {},
    async evaluate(code: string) {
      assert(!code.includes('executeJavaScript'))
      if (code.includes('probe.snapshot()')) return { delivery: {}, hosts: [{ resource: {
        pendingHostActivities: ['renderer-request'], hasPendingHostActivity: true,
      } }] }
      return true
    },
  })
  report.combinedBrowser.spaces.push({ windowId: 1 })
  await fixture.cleanup()
  assert.equal(report.combinedBrowser.hostDeliveries.error, undefined)
  assert.equal(report.combinedBrowser.hostDeliveries.observations.length, 1)
})

test('long combined schedule leaves four Spaces untouched after warm-up without stopping Space changes', () => {
  assert.deepEqual(Array.from({ length: 30 }, (_, i) => combinedSpaceIndex(i, true)),
    Array.from({ length: 30 }, (_, i) => i % 6 + 1))
  assert.deepEqual(new Set(Array.from({ length: 391 }, (_, i) => combinedSpaceIndex(i + 30, true))), new Set([1, 2]))
  assert.equal(combinedSpaceIndex(32), 3)
  for (const value of [-1, NaN, 0.5]) assert.throws(() => combinedSpaceIndex(value, true))
})

test('lifecycle evidence requires real discarded tabs, stable checkpoint bytes and live streams after grace', () => {
  const observation = (elapsedMs: number, phase: string, checkpointBytes: number, discarded = false, active = 8) => ({
    elapsedMs, runtime: { active }, hosts: [{ windowId: 42, coldCandidate: true,
      state: { phase, checkpointBytes }, tabs: [{ id: 12, discarded }] }],
  })
  const missing = summarizeCombinedLifecycle([observation(700000, 'ready', 0)])
  assert.equal(missing.activeAfterGrace, true); assert.equal(missing.stableCheckpoint, false)
  assert.deepEqual(missing.discardedTabIds, []); assert.deepEqual(missing.checkpointedWindowIds, [])
  const ready = summarizeCombinedLifecycle([observation(660000, 'checkpointed', 100, true), observation(676000, 'checkpointed', 100, true)])
  assert(ready.activeAfterGrace && ready.stableCheckpoint)
  assert.deepEqual(ready.discardedTabIds, [12]); assert.deepEqual(ready.checkpointedWindowIds, [42])
  assert.deepEqual(ready.unexpectedColdHostObservations, [])
  assert.equal(summarizeCombinedLifecycle([observation(650000, 'checkpointed', 100)]).activeAfterGrace, false)
  assert.equal(summarizeCombinedLifecycle([observation(700000, 'checkpointed', 100, true, 0)]).activeAfterGrace, false)
  assert.equal(summarizeCombinedLifecycle([observation(700000, 'checkpointed', 0)]).checkpointedWindowIds.length, 0)
  assert.equal(summarizeCombinedLifecycle([observation(700000, 'checkpointed', 100), observation(700001, 'checkpointed', 100)]).stableCheckpoint, false)
  assert.equal(summarizeCombinedLifecycle([observation(700000, 'checkpointed', 100), observation(730000, 'ready', 0)]).unexpectedColdHostObservations.length, 1)
})

test('failure-only host lease probe preserves the exact read and releases on every completion path', async () => {
  let leases = 0
  const code = 'fixture native diagnostic'
  const contents = { isDestroyed: () => false,
    _acquireBackgroundRendering() { leases++; return 43 },
    _releaseBackgroundRendering(id: number) { assert.equal(id, 43); leases--; return true },
    getRestorableHostState: () => ({ registered: true, phase: 'active' }),
    async executeJavaScript(actual: string, gesture: boolean): Promise<unknown> {
      assert.equal(actual, code); assert.equal(gesture, false); return { process: 7 }
    },
  }
  const result = await probeHostWithBackgroundLease(contents, code)
  assert.deepEqual(result.execution.value, { process: 7 })
  assert.equal(result.released, true); assert.equal(leases, 0)
  contents.executeJavaScript = () => new Promise<never>(() => {})
  assert.equal((await probeHostWithBackgroundLease(contents, code, 5)).execution.timeout, true)
  assert.equal(leases, 0)
  contents.executeJavaScript = () => Promise.reject(Error('execution failed'))
  await assert.rejects(probeHostWithBackgroundLease(contents, code), /execution failed/)
  assert.equal(leases, 0)
  contents.getRestorableHostState = () => { throw Error('state failed') }
  await assert.rejects(probeHostWithBackgroundLease(contents, code), /state failed/)
  assert.equal(leases, 0)
})

test('failure-only background lease probe releases on success, timeout and native snapshot failure', async () => {
  let leases = 0
  const contents = { isDestroyed: () => false,
    _acquireBackgroundRendering() { leases++; return 42 },
    _releaseBackgroundRendering(id: number) { assert.equal(id, 42); leases--; return true },
    getBrowserResourceState: () => ({ lifecycleState: 'running' }),
    async executeJavaScript(_code: string, gesture: boolean): Promise<string> { assert.equal(gesture, false); return 'draft' },
  }
  const result = await probeDocumentWithBackgroundLease(contents, 'draft')
  assert.equal(result.execution.valueMatchesExpected, true)
  assert.equal(result.released, true)
  assert.equal(leases, 0)
  contents.executeJavaScript = () => new Promise<string>(() => {})
  assert.equal((await probeDocumentWithBackgroundLease(contents, 'draft', 5)).execution.timeout, true)
  assert.equal(leases, 0)
  contents.getBrowserResourceState = () => { throw Error('snapshot failed') }
  await assert.rejects(probeDocumentWithBackgroundLease(contents, 'draft'), /snapshot failed/)
  assert.equal(leases, 0)
})

test('document execution diagnostic preserves an existing debugger and detects destroyed contents', async () => {
  assert.deepEqual(await inspectDocumentExecution({ isDestroyed: () => true }, ''), { unavailable: 'destroyed' })
  assert.deepEqual(await inspectDocumentExecution({ isDestroyed: () => false, debugger: { isAttached: () => true } }, ''),
    { unavailable: 'debugger-already-attached' })
})

test('document execution diagnostic reads without activating or mutating and detaches its debugger', async () => {
  let attached = false
  const expected = 'Unsaved "synthetic" draft'
  const contents = { isDestroyed: () => false, debugger: {
    isAttached: () => attached, attach() { attached = true }, detach() { attached = false },
    async sendCommand(method: string, params: { expression: string }) {
      assert.equal(method, 'Runtime.evaluate')
      return runInNewContext(params.expression, { document: { readyState: 'complete', visibilityState: 'hidden',
        querySelector(selector: string) { assert.equal(selector, '#document'); return { value: expected } } } })
    },
  } }
  const result = await inspectDocumentExecution(contents, expected)
  assert.equal(result.valueMatchesExpected, true)
  assert.equal(result.visibility, 'hidden')
  assert.equal(attached, false)
})

test('document execution diagnostic bounds unresponsive renderers and detaches on rejection', async () => {
  let attached = false
  const contents = { isDestroyed: () => false, debugger: {
    isAttached: () => attached, attach() { attached = true }, detach() { attached = false },
    sendCommand: () => new Promise<never>(() => {}),
  } }
  assert.deepEqual(await inspectDocumentExecution(contents, '', 5), { timeout: true })
  assert.equal(attached, false)
  contents.debugger.sendCommand = () => Promise.reject(Error('native evaluation rejected'))
  await assert.rejects(inspectDocumentExecution(contents, ''), /native evaluation rejected/)
  assert.equal(attached, false)
})

test('final document timeout preserves its exact operation and native lifecycle instead of blaming media', async () => {
  const report = {} as { combinedBrowser: {
    operation: { name: string }
    pendingDocumentRead: { pageId: number; native: unknown }
    documents: { pageId: number; tabId: number; windowId: number; draft: string }[]
    mediaSamples: unknown[]
  } }
  const native = { resource: { cannotDiscardReasons: ['Tab is displaying content in picture-in-picture'] } }
  const media = { connection: 'connected', audioContext: 'running', pip: true, paused: false, errors: [],
    presentedFrames: 2, currentTime: 2, inbound: [{ kind: 'audio', bytesReceived: 2 }, { kind: 'video', bytesReceived: 2 }] }
  const documentNative = { pid: 12, resource: { lifecycleState: 'frozen' } }
  const policy = { process: { osProcessId: 12 } }
  const replies = [native, media, documentNative, policy]
  let calls = 0
  const failure = Error('document read timeout')
  const probe = createCombinedBrowserLoad({ report, stun: { url: 'stun:127.0.0.1:1234' }, save() {},
    async evaluate() { if (calls === replies.length) throw failure; return replies[calls++] } })
  report.combinedBrowser.documents.push({ pageId: 3, tabId: 4, windowId: 5, draft: 'unchanged' })
  report.combinedBrowser.mediaSamples.push({ presentedFrames: 1, currentTime: 1,
    inbound: [{ kind: 'audio', bytesReceived: 1 }, { kind: 'video', bytesReceived: 1 }] })
  await assert.rejects(probe.verify(), error => error === failure)
  assert.equal(report.combinedBrowser.operation.name, 'verify:document-5:value')
  assert.equal(report.combinedBrowser.pendingDocumentRead.pageId, 3)
  assert.deepEqual(report.combinedBrowser.pendingDocumentRead.native, { ...documentNative, policy })
  assert.equal(report.combinedBrowser.mediaSamples.length, 2)
})

test('a stalled inactive host policy read retains the target identity before the document read', async () => {
  const report = {} as { combinedBrowser: {
    operation: { name: string }
    pendingDocumentRead: { pageId: number; windowId: number }
    documents: { pageId: number; tabId: number; windowId: number; draft: string }[]
    mediaSamples: unknown[]
  } }
  const replies = [
    { resource: { cannotDiscardReasons: ['Tab is displaying content in picture-in-picture'] } },
    { connection: 'connected', audioContext: 'running', pip: true, paused: false, errors: [], presentedFrames: 2, currentTime: 2,
      inbound: [{ kind: 'audio', bytesReceived: 2 }, { kind: 'video', bytesReceived: 2 }] },
    { pid: 12, host: { pid: 13 } },
  ]
  const failure = Error('host policy read timeout')
  let calls = 0
  const probe = createCombinedBrowserLoad({ report, stun: { url: 'stun:127.0.0.1:1234' }, save() {},
    async evaluate() { if (calls === replies.length) throw failure; return replies[calls++] } })
  report.combinedBrowser.documents.push({ pageId: 3, tabId: 4, windowId: 5, draft: 'unchanged' })
  report.combinedBrowser.mediaSamples.push({ presentedFrames: 1, currentTime: 1,
    inbound: [{ kind: 'audio', bytesReceived: 1 }, { kind: 'video', bytesReceived: 1 }] })
  await assert.rejects(probe.verify(), error => error === failure)
  assert.equal(report.combinedBrowser.operation.name, 'verify:document-5:native-state')
  assert.equal(report.combinedBrowser.pendingDocumentRead.pageId, 3)
  assert.equal(report.combinedBrowser.pendingDocumentRead.windowId, 5)
  assert.equal(calls, 3)
})

test('preparation observer retains native promise identity and does not turn cancellation into success', async () => {
  const promise = Promise.resolve(false)
  class Window {
    constructor(readonly id: number) {}
    webContents = { isLoading: () => false, getURL: () => 'fixture' }
    isDestroyed() { return false }
    getActiveBrowserTabId() { return this.id + 10 }
    getMainWebContentsViewBounds() { return { x: 0, y: 0, width: 100, height: 100 } }
    getBrowserViewportPresentation() { return { activeSourceWindowId: this.id } }
    prepareBrowserWindowPresentation(target: Window) { assert(target.id > 0); return promise }
  }
  const original = Window.prototype.prepareBrowserWindowPresentation
  const observer = installNativePreparationObserver({ BrowserWindow: Window })
  try {
    assert.equal(new Window(1).prepareBrowserWindowPresentation(new Window(2)), promise)
    assert.equal(await promise, false)
    assert.equal(observer.records.length, 1)
    assert.equal(observer.records[0].value, false)
    assert.equal(observer.records[0].before.target.id, 2)
  } finally { observer.dispose() }
  assert.equal(Window.prototype.prepareBrowserWindowPresentation, original)
})

test('native download observer records failures instead of opening an uncaught-exception modal', () => {
  const expected = '/isolated/download.bin', snapshot = { state: 'completed', file: { savePath: expected } }
  assert.deepEqual(collectDownloadEvidence(snapshot, expected, () => Buffer.alloc(4), () => 'hash'),
    { done: true, status: 'completed', bytes: 4, sha256: 'hash' })
  assert.match(collectDownloadEvidence(snapshot, expected, () => { throw Error('missing file') }, () => 'hash').error!, /missing file/)
  let reads = 0
  assert.match(collectDownloadEvidence({ state: 'completed', file: { savePath: '/foreign/file' } }, expected,
    () => { reads++; return Buffer.alloc(1) }, () => 'hash').error!, /Unexpected native snapshot download path/)
  assert.equal(reads, 0)
  assert.deepEqual(collectDownloadEvidence({ state: 'cancelled' }, expected, () => { throw Error('must not read') }, () => 'hash'),
    { done: true, status: 'cancelled' })
  assert.deepEqual(collectDownloadEvidence({ state: 'active' }, expected, () => { throw Error('must not read') }, () => 'hash'),
    { done: false, status: 'active' })
})

test('local STUN fixture echoes transaction identity and encodes the actual mapped endpoint', () => {
  const request = Buffer.from('000100002112a4420102030405060708090a0b0c', 'hex')
  const response = stunBindingResponse(request, '192.168.64.7', 54321)!
  assert.equal(response.length, 32)
  assert.equal(response.readUInt16BE(0), 0x0101)
  assert.equal(response.readUInt16BE(2), 12)
  assert.deepEqual(response.subarray(4, 20), request.subarray(4))
  assert.equal(response.readUInt16BE(20), 0x0020)
  assert.equal(response[25], 1)
  assert.equal(response.readUInt16BE(26) ^ 0x2112, 54321)
  assert.deepEqual([...response.subarray(28)].map((n, i) => n ^ request[4 + i]), [192, 168, 64, 7])
  assert.equal(stunBindingResponse(Buffer.alloc(4), '127.0.0.1', 1), null)
  assert.equal(stunBindingResponse(Buffer.alloc(20), '127.0.0.1', 1), null)
  assert.equal(stunBindingResponse(request, '999.0.0.1', 1), null)
})

test('isolated STUN helper replies over real loopback UDP and closes its socket', async () => {
  const server = await startLocalStunFixture('127.0.0.1'), client = createSocket('udp4')
  const request = Buffer.from('000100002112a4420102030405060708090a0b0c', 'hex')
  let timer: NodeJS.Timeout | undefined
  try {
    const received = new Promise<Buffer>((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Local UDP test timeout')), 2000)
      client.once('message', resolve); client.once('error', reject)
    })
    client.send(request, Number(server.url.split(':').at(-1)), '127.0.0.1')
    const response = await received
    assert.deepEqual(response, stunBindingResponse(request, '127.0.0.1', client.address().port))
    assert.equal(server.state.requests, 1)
  } finally { clearTimeout(timer); client.close(); await server.close() }
})

test('combined browser page is deterministic, substantial and has no external resources', () => {
  const html = combinedPageHtml()
  assert.equal(html, combinedPageHtml())
  assert.equal((html.match(/<p>/g) ?? []).length, 500)
  assert(html.includes('id="document"'))
  assert(html.includes('<canvas'))
  assert(html.includes('<video muted'))
  assert(!/https?:|src=|getUserMedia/.test(html))
})

test('serialized media observation uses actual inbound stats and preserves missing counters', async () => {
  const video = { paused: false, currentTime: 12 }
  const media = { lastStatsPhase: '', receiver: { connectionState: 'connected', getStats: async () => new Map([
    ['audio', { type: 'inbound-rtp', kind: 'audio', bytesReceived: 800, totalSamplesReceived: 48000 }],
    ['video', { type: 'inbound-rtp', kind: 'video', bytesReceived: 1000, framesDecoded: 24 }],
    ['outbound', { type: 'outbound-rtp', kind: 'video', bytesSent: 2000 }],
  ]) }, audio: { state: 'running' }, video, errors: [], presentedFrames: 20, maxFrameCallbackGapMs: 80 }
  const value = await runInNewContext(`(${readLoopbackMedia.toString()})()`, {
    window: { __combinedMedia: media }, document: { pictureInPictureElement: video },
  })
  assert.equal(value.inbound.length, 2)
  assert.equal(value.inbound[0].totalSamplesReceived, 48000)
  assert.equal(value.inbound[1].framesDecoded, 24)
  assert.equal(value.inbound[0].framesDecoded, undefined)
  assert.equal(value.pip, true)
  assert.equal(media.lastStatsPhase, 'received')
  await assert.rejects(runInNewContext(`(${readLoopbackMedia.toString()})()`, { window: {} }), /not running/)
})

test('pending media stats can be distinguished from a script that never entered the renderer', async () => {
  const media = { lastStatsPhase: '', receiver: { getStats: () => new Promise(() => {}) } }
  void runInNewContext(`(${readLoopbackMedia.toString()})()`, { window: { __combinedMedia: media } })
  assert.equal(media.lastStatsPhase, 'requested')
})

test('serialized media cleanup releases PiP, clocks, tracks and both local peers', async () => {
  const calls: string[] = []
  const track = () => ({ stop: () => calls.push('track') })
  const media = { timer: 9, callback: 10, video: { cancelVideoFrameCallback: (id: number) => calls.push('frame-' + id), srcObject: {} },
    stream: { getTracks: () => [track(), track()] }, received: { getTracks: () => [track(), track()] },
    sender: { close: () => calls.push('sender') }, receiver: { close: () => calls.push('receiver') },
    oscillator: { stop: () => calls.push('oscillator') }, audio: { close: async () => calls.push('audio') } }
  const window: { __combinedMedia?: typeof media } = { __combinedMedia: media }
  const context = { window, clearInterval: (id: number) => calls.push('timer-' + id),
    document: { pictureInPictureElement: media.video, exitPictureInPicture: async () => calls.push('pip') } }
  await runInNewContext(`(${stopLoopbackMedia.toString()})()`, context)
  assert.deepEqual(calls, ['pip', 'timer-9', 'frame-10', 'track', 'track', 'track', 'track', 'sender', 'receiver', 'oscillator', 'audio'])
  assert.equal(window.__combinedMedia, undefined)
  assert.equal(media.video.srcObject, null)
  await runInNewContext(`(${stopLoopbackMedia.toString()})()`, context)
  assert.equal(calls.length, 11)
})
