import assert from 'node:assert/strict'
import test from 'node:test'
import { BrowserWindowSession } from '@inspector/browser-runtime/session'
import type { BrowserWindowEvent, BrowserWindowModel, BrowserTabStoreSnapshot } from '@inspector/browser-runtime/contracts'

function setup() {
  const model: BrowserWindowModel = { revision: 1, layoutRevision: 1, ids: [1, 2], activeTabId: 1,
    states: [{ id: 1, title: 'first' }, { id: 2, title: 'second' }], groups: [],
    layout: { slots: [], activeSlotId: null, focusedCellId: null } }
  const freeze = <T>(value: T): T => {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      for (const child of Object.values(value)) freeze(child)
      Object.freeze(value)
    }
    return value
  }
  let observed: BrowserTabStoreSnapshot = freeze({ revision: 1, model })
  let changed = () => {}, closed = () => {}
  let read: (() => BrowserTabStoreSnapshot) | undefined
  const reads: boolean[] = [], events: BrowserWindowEvent[] = []
  const session = new BrowserWindowSession({
    read: () => { throw Error('Application must not reconstruct the fork model') },
    readStore: force => { reads.push(force); return read ? read() : observed },
    observe: (change, close) => { changed = change; closed = close; return () => {} },
    execute: async () => {},
  })
  session.start()
  session.subscribe(event => events.push(event))
  return { session, events, reads, closed: () => closed(), changed: () => changed(),
    reader(value: typeof read) { read = value },
    next(title: string, gap = 1) {
      const previous = observed, revision = previous.revision + gap
      const state = { ...previous.model.states[0], title }
      observed = freeze({ revision, model: { ...previous.model, states: [state, previous.model.states[1]] },
        change: { revision, previousRevision: revision - 1, nativeRevision: model.revision,
          layoutRevision: model.layoutRevision, activeTabId: model.activeTabId,
          upserted: [state], removed: [], tabOrderUnchanged: true } })
      return observed
    },
  }
}

test('application adopts fork-owned models and changed records without cloning or reconciling', () => {
  const f = setup(), previous = f.session.getSnapshot()
  const owned = f.next('changed')
  const clone = globalThis.structuredClone
  globalThis.structuredClone = () => { throw Error('No second application clone') }
  try { f.changed() } finally { globalThis.structuredClone = clone }
  const after = f.session.getSnapshot()
  assert.equal(after.model, owned.model)
  assert.equal(after.model.states[1], previous.model.states[1])
  const event = f.events[1]
  assert.equal(event.type, 'change')
  if (event.type !== 'change') assert.fail()
  assert.equal(event.change.upserted, owned.change!.upserted)
  assert.equal(event.change.tabOrderUnchanged, true)
})

test('a missed store delivery publishes its full owned snapshot, never a partial application repair', () => {
  const f = setup(), owned = f.next('gap', 4)
  f.changed()
  const event = f.events[1]
  assert.equal(event.type, 'snapshot')
  if (event.type !== 'snapshot') assert.fail()
  assert.equal(event.snapshot.model, owned.model)
  assert.equal(event.snapshot.revision, 2, 'Product delivery revisions are independent of store revisions')
  f.next('contiguous'); f.changed()
  const next = f.events[2]
  assert.equal(next.type, 'change')
  if (next.type !== 'change') assert.fail()
  assert.equal(next.change.previousRevision, 2)
  assert.equal(next.change.revision, 3)
})

test('same owned model never republishes or replaces application snapshots', () => {
  const f = setup(), previous = f.session.getSnapshot()
  f.changed(); f.changed()
  assert.equal(f.events.length, 1)
  assert.equal(f.session.getSnapshot(), previous)
})

test('explicit commands force fork synchronization before queued observer delivery', async () => {
  const f = setup(), owned = f.next('command committed')
  await f.session.execute({ type: 'select', target: { kind: 'tab', tabId: 1 } })
  assert.equal(f.reads.at(-1), true)
  assert.equal(f.session.getSnapshot().model, owned.model)
  f.changed()
  assert.equal(f.events.length, 2)
  f.session.synchronize()
  assert.equal(f.reads.at(-1), true)
})

test('failed fork reads retain the last accepted model and delivery revision', () => {
  const f = setup(), before = f.session.getSnapshot()
  f.reader(() => { throw Error('native recovery failed') })
  assert.throws(() => f.session.synchronize(), /native recovery failed/)
  assert.equal(f.session.getSnapshot(), before)
  f.reader(undefined); f.next('retry'); f.changed()
  assert.equal(f.events[1].type, 'change')
})

test('closing during a fork read cannot resurrect the application session', () => {
  const f = setup(), owned = f.next('closing')
  f.reader(() => { f.closed(); return owned })
  assert.throws(() => f.session.synchronize(), /not running/)
  assert.throws(() => f.session.getSnapshot(), /not running/)
  assert.equal(f.events.length, 1)
})

test('reentrant application delivery preserves order without another tab-model reducer', () => {
  const f = setup(), revisions: number[] = []
  f.session.subscribe(event => {
    if (event.type === 'change' && event.change.revision === 2) {
      f.next('nested'); f.changed()
    }
  })
  f.session.subscribe(event => { if (event.type === 'change') revisions.push(event.change.revision) })
  f.next('first'); f.changed()
  assert.deepEqual(revisions, [2, 3])
})
