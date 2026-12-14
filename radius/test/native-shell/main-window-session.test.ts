import assert from 'node:assert/strict'
import test from 'node:test'
import { BrowserWindowSession } from '../../src/main/browser-runtime/window-session'
import type { BrowserWindowEvent, BrowserWindowModel } from '../../src/shared/browser-runtime/window-session'

function setup() {
  let model: BrowserWindowModel = { revision: 1, layoutRevision: 1, ids: [1], activeTabId: 1,
    states: [{ id: 1, title: 'One' }], groups: [],
    layout: { slots: [{ id: 'slot', root: { kind: 'leaf', id: 'cell', tabId: 1 } }], activeSlotId: 'slot', focusedCellId: 'cell' } }
  let changed = () => {}, closed = () => {}, released = 0, reads = 0
  const errors: unknown[] = []
  const session = new BrowserWindowSession({
    read: () => { reads++; return model },
    observe: (change, close) => { changed = change; closed = close; return () => { released++ } },
    execute: async command => command,
  }, error => errors.push(error))
  return { session, errors, closed: () => closed(), released: () => released, reads: () => reads,
    change(patch: Partial<BrowserWindowModel>) { model = { ...model, ...patch }; changed() } }
}

test('a main presentation coordinator flushes queued native changes before choosing its target', () => {
  let model: BrowserWindowModel = { revision: 1, layoutRevision: 1, ids: [1], activeTabId: 1,
    states: [{ id: 1 }], groups: [], layout: { slots: [], activeSlotId: null, focusedCellId: null } }
  let reads = 0
  const session = new BrowserWindowSession({ read: () => { reads++; return model }, observe: () => () => {}, execute: async () => {} })
  session.start()
  const events: BrowserWindowEvent[] = []
  session.subscribe(event => events.push(event))
  model = { ...model, revision: 2, ids: [2], activeTabId: 2, states: [{ id: 2 }] }
  assert.equal(session.getSnapshot().model.activeTabId, 1)
  assert.equal(session.synchronize().model.activeTabId, 2)
  assert.equal(events.at(-1)?.type, 'change')
  assert.equal(reads, 2)
  session.dispose()
  assert.throws(() => session.synchronize(), /not running/)
})

test('main session owns the native observation independently of attached UI documents', () => {
  const f = setup(); f.session.start(); f.session.start()
  const events: BrowserWindowEvent[] = []
  const off = f.session.subscribe(event => events.push(event))
  assert.equal(events[0].type, 'snapshot')
  off(); f.change({ revision: 2, states: [{ id: 1, title: 'Changed with no renderer' }] })
  assert.equal(f.released(), 0)
  f.session.subscribe(event => events.push(event))
  assert.equal(events.at(-1)?.type, 'snapshot')
  assert.equal(f.session.getSnapshot().model.states[0].title, 'Changed with no renderer')
  f.closed(); assert.equal(f.released(), 1)
  assert.throws(f.session.getSnapshot, /not running/)
})

test('main session sends only changed fields after the initial snapshot', () => {
  const f = setup(); f.session.start()
  const events: BrowserWindowEvent[] = []
  f.session.subscribe(event => events.push(event))
  f.change({ revision: 2, states: [{ id: 1, title: 'Two' }] })
  const event = events[1]
  assert.equal(event.type, 'change')
  if (event.type !== 'change') assert.fail()
  assert.equal(event.change.previousRevision, 1)
  assert.equal(event.change.revision, 2)
  assert.equal(event.change.ids, undefined)
  assert.equal(event.change.layout, undefined)
  assert.equal(event.change.groups, undefined)
  assert.deepEqual(event.change.upserted, [{ id: 1, title: 'Two' }])
  f.change({}); assert.equal(events.length, 2)
  assert.ok(Object.isFrozen(f.session.getSnapshot().model.states[0]))
})

test('main session serializes reentrant delivery and isolates observer failures', () => {
  const f = setup(); f.session.start()
  const revisions: number[] = []
  f.session.subscribe(event => {
    if (event.type === 'change' && event.change.revision === 2) f.change({ revision: 3 })
  })
  f.session.subscribe(event => {
    if (event.type === 'change') revisions.push(event.change.revision)
  })
  f.session.subscribe(event => { if (event.type === 'change') throw Error('bad adapter') })
  f.change({ revision: 2 })
  assert.deepEqual(revisions, [2, 3])
  assert.equal(f.errors.length, 2)
})

for (const useStore of [false, true]) {
  test(`synchronize inside a main subscriber returns fresh state with ordered delivery (store=${useStore})`, () => {
    let model: BrowserWindowModel = { revision: 1, layoutRevision: 1, ids: [1, 2], activeTabId: 1,
      states: [{ id: 1 }, { id: 2 }], groups: [], layout: { slots: [], activeSlotId: null, focusedCellId: null } }
    let notify = () => {}
    const errors: unknown[] = [], deliveries: number[] = []
    let selected: number | null | undefined
    const session = new BrowserWindowSession({ read: () => model,
      ...(useStore ? { readStore: () => ({ revision: model.revision, model }) } : {}),
      observe: change => { notify = change; return () => {} }, execute: async () => {} }, error => errors.push(error))
    session.start()
    session.subscribe(() => {
      if (session.getSnapshot().model.revision !== 2) return
      model = { ...model, revision: 3, activeTabId: 2 }
      selected = session.synchronize().model.activeTabId
      deliveries.push(-1)
    })
    session.subscribe(event => deliveries.push(event.type === 'snapshot' ? event.snapshot.revision : event.change.revision))
    model = { ...model, revision: 2 }
    notify()
    assert.equal(selected, 2)
    assert.deepEqual(deliveries, [1, -1, 2, 3])
    assert.deepEqual(errors, [])
    session.dispose()
  })
}

test('window close disposes even when no adapter ever attaches', async () => {
  const f = setup(); f.session.start(); f.closed()
  await assert.rejects(f.session.execute({ type: 'open' }), /not running/)
  assert.equal(f.released(), 1)
  f.session.dispose(); assert.equal(f.released(), 1)
})

test('duplicate observations avoid cloning but same-revision metadata still publishes an isolated frozen snapshot', () => {
  const f = setup()
  const clone = globalThis.structuredClone
  let clones = 0
  globalThis.structuredClone = ((value: unknown) => { clones++; return clone(value) }) as typeof structuredClone
  try {
    f.session.start()
    const original = f.session.getSnapshot()
    for (let i = 0; i < 20; i++) f.change({})
    assert.equal(clones, 1)
    assert.equal(f.session.getSnapshot(), original)
    const nested = { child: { value: 'original' } }
    // Frozen outer objects from an external driver need not be deeply frozen.
    const metadata = Object.freeze(nested)
    f.change({ states: [{ id: 1, title: 'Same revision, changed content', metadata }] })
    const changed = f.session.getSnapshot()
    assert.equal(changed.model.revision, original.model.revision)
    assert.equal(changed.revision, original.revision + 1)
    assert.equal(clones, 2)
    nested.child.value = 'external mutation'
    assert.equal((changed.model.states[0].metadata as typeof nested).child.value, 'original')
    assert(Object.isFrozen((changed.model.states[0].metadata as typeof nested).child))
    assert.equal(original.model.states[0].title, 'One')
  } finally {
    globalThis.structuredClone = clone
    f.session.dispose()
  }
})

test('snapshots and changes remain deeply immutable when observers attempt mutation', () => {
  const f = setup(); f.session.start()
  const seen: BrowserWindowEvent[] = []
  const deepFrozen = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    assert(Object.isFrozen(value))
    for (const child of Object.values(value)) deepFrozen(child)
  }
  f.session.subscribe(event => {
    deepFrozen(event.type === 'snapshot' ? event.snapshot : event)
    if (event.type === 'change') {
      assert.throws(() => event.change.upserted.push({ id: 99 }))
      assert.throws(() => { event.change.upserted[0].title = 'bad adapter' })
    }
  })
  f.session.subscribe(event => seen.push(event))
  f.change({ states: [{ id: 1, title: 'Correct', metadata: { nested: { value: 7 } } }] })
  assert.equal(seen.length, 2)
  assert.equal(f.session.getSnapshot().model.states[0].title, 'Correct')
  assert.deepEqual(f.errors, [])
  f.session.dispose()
})

test('selection clones only changed tab records and retains isolated background records', () => {
  const f = setup()
  const states = Array.from({ length: 70 }, (_, i) => ({ id: i + 1,
    title: `Tab ${i + 1}`, highlighted: i === 0, metadata: { nested: { value: i } } }))
  f.change({ ids: states.map(state => state.id), states })
  f.session.start()
  const before = f.session.getSnapshot()
  const clone = globalThis.structuredClone
  const clonedCounts: number[] = []
  const events: BrowserWindowEvent[] = []
  f.session.subscribe(event => events.push(event))
  globalThis.structuredClone = ((value: BrowserWindowModel) => {
    clonedCounts.push(value.states.length)
    return clone(value)
  }) as typeof structuredClone
  try {
    f.change({ revision: 2, activeTabId: 2,
      states: states.map(state => ({ ...state, highlighted: state.id === 2 })) })
    const after = f.session.getSnapshot()
    assert.deepEqual(clonedCounts, [2])
    assert.notEqual(after.model.states[0], before.model.states[0])
    assert.notEqual(after.model.states[1], before.model.states[1])
    for (let i = 2; i < states.length; i++) assert.equal(after.model.states[i], before.model.states[i])
    states[2].metadata.nested.value = 999
    assert.equal((after.model.states[2].metadata as typeof states[2]['metadata']).nested.value, 2)
    const event = events.at(-1)!
    assert.equal(event.type, 'change')
    if (event.type === 'change') {
      assert.deepEqual(event.change.upserted.map(state => state.id), [1, 2])
      assert.equal(event.change.upserted[1], after.model.states[1])
    }
    // Reorder and removal must use the current native order, not the retained
    // records' old indexes; removed records must not survive in the snapshot.
    f.change({ revision: 3, ids: [3, 2], states: [states[2], { ...states[1], highlighted: true }] })
    const reordered = f.session.getSnapshot()
    assert.deepEqual(reordered.model.states.map(state => state.id), [3, 2])
    assert.equal(reordered.model.states[1], after.model.states[1])
    assert.deepEqual(clonedCounts, [2, 1])
    assert(Object.isFrozen(reordered.model.states[0].metadata))
    assert.equal(before.model.states[0].highlighted, true)
  } finally {
    globalThis.structuredClone = clone
    f.session.dispose()
  }
})

test('every observation reads reused external metadata, even when its record is frozen', () => {
  const f = setup()
  const states = Array.from({ length: 70 }, (_, index) => ({ id: index + 1,
    title: `Tab ${index}`, metadata: { nested: { value: index } } }))
  f.change({ ids: states.map(state => state.id), states })
  f.session.start()
  const initial = f.session.getSnapshot()
  const stable = initial.model.states[69]
  try {
    for (let i = 0; i < 10; i++) f.change({})
    assert.equal(f.reads(), 11)
    for (let i = 2; i < 10; i++) {
      f.change({ activeTabId: i })
      assert.equal(f.session.getSnapshot().model.states[69], stable)
    }
    // The driver may reuse an externally frozen record with mutable children.
    // A projection must not trust outer frozen state or unchanged revisions.
    Object.freeze(states[69])
    states[69].metadata.nested.value = 100
    f.change({ states })
    const changed = f.session.getSnapshot()
    assert.notEqual(changed.model.states[69], stable)
    assert.equal((stable.metadata as typeof states[69]['metadata']).nested.value, 69)
    states[69].metadata.nested.value = 101
    f.change({ states })
    assert.equal((f.session.getSnapshot().model.states[69].metadata as typeof states[69]['metadata']).nested.value, 101)
    assert.equal(f.session.getSnapshot().model.revision, initial.model.revision)
    assert.equal((changed.model.states[69].metadata as typeof states[69]['metadata']).nested.value, 100)
    assert.equal(f.reads(), 21)
  } finally {
    f.session.dispose()
  }
})

test('a failed clone cannot mark an observation as published or hide a same-revision retry', () => {
  const f = setup(); f.session.start()
  const initial = f.session.getSnapshot()
  const events: BrowserWindowEvent[] = []
  f.session.subscribe(event => events.push(event))
  f.change({})
  const clone = globalThis.structuredClone
  try {
    globalThis.structuredClone = () => { throw Error('clone failed') }
    assert.throws(() => f.change({ states: [{ id: 1, title: 'Two' }] }), /clone failed/)
    assert.equal(f.session.getSnapshot(), initial)
    assert.equal(events.length, 1)
  } finally {
    globalThis.structuredClone = clone
  }
  try {
    f.change({}) // Retry the same native value without changing its revisions.
    assert.equal(f.session.getSnapshot().model.states[0].title, 'Two')
    f.change({ states: [{ id: 1, title: 'One' }] })
    assert.equal(f.session.getSnapshot().model.states[0].title, 'One')
    assert.equal(f.session.getSnapshot().revision, initial.revision + 2)
    f.change({})
    assert.equal(events.length, 3)
  } finally {
    f.session.dispose()
  }
})
