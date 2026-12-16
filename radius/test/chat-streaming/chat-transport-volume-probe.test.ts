import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { installChatTransportVolume, createChatTransportVolumeProbe } from './fixtures/chat-transport-volume-probe.mjs'

type Binding = { postInternalPageMessage(...args: unknown[]): unknown }

test('serialized transport observer preserves arguments, receiver, return promise and delivery order', async () => {
  const delivered: unknown[][] = []
  let resolve!: () => void
  const acknowledgement = new Promise<void>(r => { resolve = r })
  const binding: Binding = { postInternalPageMessage(...args: unknown[]) { assert.equal(this, binding); delivered.push(args); return acknowledgement } }
  const original = binding.postInternalPageMessage
  const probe = runInNewContext(`(${installChatTransportVolume.toString()})(pages,2)`, {
    pages: [{ id: 7, binding }], TextEncoder, performance, Promise,
  })
  const payload = { session: { messages: [{ text: 'é' }] } }
  for (let i = 0; i < 3; i++) assert.equal(binding.postInternalPageMessage(7, 'chat:snapshot', payload, 'doc'), acknowledgement)
  assert.equal(delivered.length, 3); assert.equal(delivered[0][2], payload)
  let state = probe.snapshot().channels[0]
  assert.equal(state.calls, 3); assert.equal(state.sampled, 2); assert.equal(state.pending, 3)
  assert.equal(state.sampledJsonBytes, 2 * Buffer.byteLength(JSON.stringify(payload)))
  assert.equal(state.fullSnapshots, 3); assert.equal(state.maxMessages, 1)
  resolve(); await acknowledgement
  state = probe.snapshot().channels[0]
  assert.equal(state.pending, 0); assert.equal(state.resolved, 3)
  probe.cleanup(); probe.cleanup(); assert.equal(binding.postInternalPageMessage, original)
})

test('transport observer bounds channels, counts patches and leaves foreign calls unobserved', () => {
  const binding: Binding = { postInternalPageMessage() { return undefined } }
  const probe = installChatTransportVolume([{ id: 7, binding }])
  binding.postInternalPageMessage(99, 'foreign', {})
  binding.postInternalPageMessage(7, 'chat:snapshot', { session: { messagePatch: { messages: [1, 2] } } })
  for (let i = 0; i < 200; i++) binding.postInternalPageMessage(7, 'channel-' + i, {})
  const snapshot = probe.snapshot()
  assert.equal(snapshot.channels.length, 128); assert.equal(snapshot.overflowCalls, 73)
  assert.equal(snapshot.channels[0].patchSnapshots, 1); assert.equal(snapshot.channels[0].maxPatchMessages, 2)
  assert.equal(snapshot.channels[0].fullSnapshots, 0)
  probe.cleanup()
})

test('transport observer preserves thrown failures and contains failed size samples', () => {
  const failure = Error('native failure')
  const binding: Binding = { postInternalPageMessage() { throw failure } }
  const probe = installChatTransportVolume([{ id: 7, binding }])
  const payload: { cycle?: unknown } = {}; payload.cycle = payload
  assert.throws(() => binding.postInternalPageMessage(7, 'event', payload), error => error === failure)
  assert.equal(probe.snapshot().observerErrors, 1); assert.equal(probe.snapshot().channels[0].thrown, 1)
  const later = () => undefined
  binding.postInternalPageMessage = later
  probe.cleanup(); assert.equal(binding.postInternalPageMessage, later)
})

test('transport observer rejects missing bindings and invalid ownership before wrapping', () => {
  assert.throws(() => installChatTransportVolume([]), /bounds/)
  assert.throws(() => installChatTransportVolume([{ id: 1, binding: {} }]), /unavailable/)
  assert.throws(() => installChatTransportVolume([{ id: 1 }, { id: 1 }]), /Distinct/)
})

test('transport diagnostic samples OS counters and observed transport, ends early and restores its wrapper', async () => {
  const report: { manifest: { chatTransportVolume: boolean; longChatOnly: boolean; combinedChatProbe: boolean };
    chatTransportVolume?: { completed: boolean; cleanupSucceeded: boolean; observations: unknown[] };
    chatNativeMemory?: { completed: boolean; cleanupSucceeded: boolean } } = {
    manifest: { chatTransportVolume: true, longChatOnly: true, combinedChatProbe: false },
  }
  const calls: string[] = []
  const probe = createChatTransportVolumeProbe({ report, save() {}, helper: '/helper', appRoot: '/owned',
    async evaluate(code: string) {
      calls.push(code)
      if (code.includes('readChatMemoryTargets')) return { hostPid: 42, selectedPid: 42, tabs: [{ id: 1, pid: 42 }], processes: [{ pid: 42, type: 'Tab' }] }
      if (code.includes('.snapshot()')) return { channels: [] }
      return true
    },
    execute(file: string) {
      assert.equal(file, '/helper', 'No vmmap or trace export')
      return { status: 0, stdout: JSON.stringify({ schemaVersion: 1, processes: [{ pid: 42, startAbsTime: '123',
        physicalFootprintBytes: 100, residentBytes: 50, wiredBytes: 0, lifetimePeakFootprintBytes: 100 }] }) }
    },
  })
  await probe.start({ chatPages: [{ tabId: 1 }] })
  assert.equal(await probe.observe(0), false)
  assert.equal(await probe.observe(180000), true)
  await probe.cleanup()
  assert.equal(report.chatTransportVolume!.completed, true)
  assert.equal(report.chatTransportVolume!.cleanupSucceeded, true)
  assert.equal(report.chatNativeMemory!.completed, true)
  assert.equal(report.chatNativeMemory!.cleanupSucceeded, true)
  assert.equal(report.chatTransportVolume!.observations.length, 2)
  assert(calls.at(-1)!.includes('delete window.__chatTransportVolume'))
})
