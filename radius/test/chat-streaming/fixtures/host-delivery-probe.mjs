import { performance } from 'node:perf_hooks'

/** Serialized into the owned main process. Counts calls, not native delivery
 * acknowledgements. Never retains payloads, forces execution or changes policy. */
export function installHostDeliveryProbe(owners, maximumChannels = 128) {
  if (!Number.isSafeInteger(maximumChannels) || maximumChannels < 1 || maximumChannels > 128)
    throw Error('Bounded diagnostic channel count required')
  const ids = new Set(), states = [], restorers = [], started = performance.now()
  for (const owner of owners) {
    if (!Number.isSafeInteger(owner.windowId) || ids.has(owner.windowId)) throw Error('Distinct owned window IDs required')
    ids.add(owner.windowId)
    for (const target of [owner.contents, owner.frame])
      for (const method of ['send', 'postMessage'])
        if (typeof target?.[method] !== 'function') throw Error('Expected native delivery method unavailable')
  }
  const cleanup = () => {
    for (const { target, method, wrapped, original, own } of restorers.splice(0).reverse()) {
      // Do not overwrite a wrapper installed later by another observer.
      if (target[method] !== wrapped) continue
      if (own) target[method] = original
      else delete target[method]
    }
  }
  try {
    for (const owner of owners) {
      const state = { windowId: owner.windowId, calls: 0, overflowCalls: 0, channels: new Map() }
      states.push(state)
      for (const [path, target] of [['contents', owner.contents], ['frame', owner.frame]]) {
        for (const method of ['send', 'postMessage']) {
          const original = target[method], own = Object.hasOwn(target, method)
          const wrapped = function (channel, ...args) {
            state.calls++
            const key = typeof channel === 'string' && channel.length <= 256 ? path + '.' + method + ':' + channel : null
            if (key !== null && (state.channels.has(key) || state.channels.size < maximumChannels)) {
              const value = state.channels.get(key) ?? { path, method, channel, calls: 0 }
              value.calls++; state.channels.set(key, value)
            } else state.overflowCalls++
            return original.call(this, channel, ...args)
          }
          restorers.push({ target, method, wrapped, original, own })
          target[method] = wrapped
          if (target[method] !== wrapped) throw Error('Could not install delivery observation')
        }
      }
    }
  } catch (error) { cleanup(); throw error }
  return {
    snapshot: () => ({ elapsedMs: performance.now() - started, scope: 'JS delivery-method calls; nested paths can count the same message. No payloads or native acknowledgement latency captured.',
      hosts: states.map(state => ({ windowId: state.windowId, calls: state.calls, overflowCalls: state.overflowCalls,
        channels: [...state.channels.values()].map(value => ({ ...value })).sort((a, b) => b.calls - a.calls) })) }),
    cleanup,
  }
}
