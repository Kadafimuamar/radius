import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { createChatNativeMemoryProbe } from './chat-native-memory-probe.mjs'
/* global TextEncoder */

/** Serialized into the owned host renderer. Observe the existing native binding,
 * never replace delivery with a mock. Sample JSON size, not Mojo wire bytes. */
export function installChatTransportVolume(pages, sampleEvery = 64) {
  if (!Array.isArray(pages) || !pages.length || pages.length > 16 ||
      !Number.isSafeInteger(sampleEvery) || sampleEvery < 1) throw Error('Invalid probe bounds')
  const allowed = new Set(pages.map(page => page.id))
  if (allowed.size !== pages.length || pages.some(page => !Number.isSafeInteger(page.id) || page.id <= 0))
    throw Error('Distinct owned page IDs required')
  const bindings = [...new Set(pages.map(page => page.binding))]
  if (bindings.some(binding => typeof binding?.postInternalPageMessage !== 'function'))
    throw Error('Exact native transport unavailable')
  const states = new Map(), restorers = [], encoder = new TextEncoder()
  let overflowCalls = 0, observerErrors = 0
  const cleanup = () => {
    for (const { binding, original, wrapped, own } of restorers.splice(0).reverse()) {
      if (binding.postInternalPageMessage !== wrapped) continue
      if (own) binding.postInternalPageMessage = original
      else delete binding.postInternalPageMessage
    }
  }
  try {
    for (const binding of bindings) {
      const original = binding.postInternalPageMessage, own = Object.hasOwn(binding, 'postInternalPageMessage')
      const wrapped = function (id, channel, payload, documentId) {
        let state
        if (allowed.has(id)) {
          const key = typeof channel === 'string' && channel.length <= 256 ? id + ':' + channel : null
          if (key !== null && (states.has(key) || states.size < 128)) {
            state = states.get(key)
            if (!state) {
              state = { id, channel, calls: 0, resolved: 0, rejected: 0, thrown: 0, pending: 0, peakPending: 0,
                sampled: 0, sampledJsonBytes: 0, minJsonBytes: null, maxJsonBytes: 0, measurementMs: 0,
                fullSnapshots: 0, patchSnapshots: 0, maxMessages: 0, maxPatchMessages: 0 }
              states.set(key, state)
            }
            state.calls++
            if (channel === 'chat:snapshot') {
              const session = payload?.session
              if (Array.isArray(session?.messages)) { state.fullSnapshots++; state.maxMessages = Math.max(state.maxMessages, session.messages.length) }
              if (Array.isArray(session?.messagePatch?.messages)) { state.patchSnapshots++; state.maxPatchMessages = Math.max(state.maxPatchMessages, session.messagePatch.messages.length) }
            }
            if ((state.calls - 1) % sampleEvery === 0) {
              const start = performance.now()
              try {
                const bytes = encoder.encode(JSON.stringify(payload)).byteLength
                state.sampled++; state.sampledJsonBytes += bytes
                state.minJsonBytes = Math.min(state.minJsonBytes ?? bytes, bytes)
                state.maxJsonBytes = Math.max(state.maxJsonBytes, bytes)
              } catch { observerErrors++ }
              state.measurementMs += performance.now() - start
            }
          } else overflowCalls++
        }
        let result
        try { result = original.call(this, id, channel, payload, documentId) }
        catch (error) { if (state) state.thrown++; throw error }
        if (state && result instanceof Promise) {
          state.pending++; state.peakPending = Math.max(state.peakPending, state.pending)
          // This continuation closes over counters only, never a payload.
          result.then(() => { state.pending--; state.resolved++ }, () => { state.pending--; state.rejected++ })
        }
        return result
      }
      restorers.push({ binding, original, wrapped, own })
      binding.postInternalPageMessage = wrapped
      if (binding.postInternalPageMessage !== wrapped) throw Error('Native binding is not observable')
    }
  } catch (error) { cleanup(); throw error }
  return {
    snapshot: () => ({ sampleEvery, overflowCalls, observerErrors, channels: [...states.values()].map(state => ({ ...state })),
      scope: 'Native binding calls and enqueue acknowledgements, not guest delivery. JSON UTF-8 sizes sampled first/every N calls; not exact wire bytes or cumulative byte totals. Observer adds serialization and promise callbacks; not a latency benchmark.' }),
    cleanup,
  }
}

export function createChatTransportVolumeProbe(options) {
  const { evaluate, report, save } = options
  assert.equal(report.manifest.chatTransportVolume, true)
  const counters = createChatNativeMemoryProbe({ ...options, endpointMs: 180000, captureRegions: false })
  const record = report.chatTransportVolume = { completed: false, observations: [],
    scope: 'Three-minute intrusive transport attribution during unchanged heavy replay. No suppression/coalescing, tracing, forced GC, retirement-policy change or package mutation. Not acceptance.' }
  const host = script => evaluate(`globalThis.__memoryFixture.w.webContents.executeJavaScript(${JSON.stringify(script)})`, 20000)
  let installed = false, nextSample = 0
  return {
    async start({ chatPages }) {
      const ids = chatPages.map(page => page.tabId)
      await host(`(()=>{if(window.__chatTransportVolume)throw Error('Existing probe');window.__chatTransportVolume=(${installChatTransportVolume.toString()})(${JSON.stringify(ids)}.map(id=>window.webContents.fromId(id)));return true})()`)
      installed = true
      await counters.start()
    },
    async observe(elapsedMs) {
      const end = await counters.observe(elapsedMs)
      if (elapsedMs >= nextSample || end) {
        nextSample = elapsedMs + 15000
        const started = performance.now()
        const snapshot = await host('window.__chatTransportVolume.snapshot()')
        record.observations.push({ elapsedMs, collectionMs: performance.now() - started, ...snapshot }); save()
      }
      if (end) { record.completed = true; save() }
      return end
    },
    async cleanup() {
      try {
        if (installed) await host('(()=>{window.__chatTransportVolume.cleanup();delete window.__chatTransportVolume;return true})()')
        record.cleanupSucceeded = true
      } catch (error) { record.cleanupSucceeded = false; record.cleanupError = String(error); throw error }
      finally { await counters.cleanup(); save() }
    },
  }
}
