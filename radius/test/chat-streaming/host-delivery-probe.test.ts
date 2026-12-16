import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { installHostDeliveryProbe } from './fixtures/host-delivery-probe.mjs'

function setup() {
  const delivered: unknown[][] = []
  const prototype = { send(this: unknown, ...args: unknown[]) { delivered.push([this, ...args]); return args[1] },
    postMessage(this: unknown, ...args: unknown[]) { delivered.push([this, ...args]); return args[1] } }
  const contents = Object.create(prototype), frame = Object.create(prototype)
  return { delivered, prototype, owner: { windowId: 42, contents, frame } }
}

test('delivery observation preserves receiver, arguments, promise identity and inherited methods', () => {
  const { owner, delivered, prototype } = setup(), probe = installHostDeliveryProbe([owner])
  const payload = { large: 'not copied' }, promise = Promise.resolve(7), ports = [{}]
  assert.equal(owner.contents.send('events', payload, ports), payload)
  assert.equal(owner.frame.postMessage('ports', promise, ports), promise)
  assert.equal(delivered[0][0], owner.contents); assert.equal(delivered[0][2], payload); assert.equal(delivered[0][3], ports)
  const snapshot = probe.snapshot(); assert.equal(snapshot.hosts[0].calls, 2)
  assert.equal(JSON.stringify(snapshot).includes('not copied'), false)
  probe.cleanup(); probe.cleanup()
  assert.equal(Object.hasOwn(owner.contents, 'send'), false)
  assert.equal(owner.contents.send, prototype.send)
})

test('delivery snapshots do not mutate later and bound channel cardinality without dropping sends', () => {
  const { owner, delivered } = setup(), probe = installHostDeliveryProbe([owner], 1)
  owner.contents.send('first', 1); const first = probe.snapshot()
  owner.contents.send('first', 2); owner.contents.send('second', 3); owner.contents.send('x'.repeat(257), 4)
  const last = probe.snapshot().hosts[0]
  assert.equal(first.hosts[0].calls, 1); assert.equal(first.hosts[0].channels[0].calls, 1)
  assert.equal(last.calls, 4); assert.equal(last.channels.length, 1); assert.equal(last.channels[0].calls, 2)
  assert.equal(last.overflowCalls, 2); assert.equal(delivered.length, 4)
  probe.cleanup()
})

test('delivery observer propagates the original exception and does not clobber a newer wrapper', () => {
  const { owner } = setup(), failure = Error('native validation')
  owner.contents.send = () => { throw failure }
  const probe = installHostDeliveryProbe([owner])
  assert.throws(() => owner.contents.send('invalid'), error => error === failure)
  const newer = () => 'new observer'; owner.contents.send = newer
  probe.cleanup(); assert.equal(owner.contents.send, newer)
})

test('delivery observer rejects ambiguous ownership and absent APIs before installing anything', () => {
  const { owner, prototype } = setup()
  assert.throws(() => installHostDeliveryProbe([owner, owner]))
  assert.throws(() => installHostDeliveryProbe([{ ...owner, frame: {} }]))
  assert.throws(() => installHostDeliveryProbe([owner], Infinity))
  assert.equal(owner.contents.send, prototype.send)
})

test('serialized delivery observer has no module-loader or renderer dependencies', () => {
  const { owner } = setup()
  const probe = runInNewContext(`(${installHostDeliveryProbe.toString()})(owners)`, { owners: [owner], performance })
  owner.contents.send('native-state', 1)
  assert.equal(probe.snapshot().hosts[0].calls, 1)
  probe.cleanup()
})
