import assert from 'node:assert/strict'
import test from 'node:test'
import { BrowserWindowSession } from '@inspector/browser-runtime/session'
import type { BrowserWindowEvent, BrowserWindowModel, BrowserWindowObservation } from '@inspector/browser-runtime/contracts'

type Delta = Extract<BrowserWindowObservation, { kind: 'delta' }>
function setup(count = 70) {
  const model: BrowserWindowModel = { revision: 1, layoutRevision: 1,
    ids: Array.from({ length: count }, (_, index) => index + 1), activeTabId: 1,
    states: Array.from({ length: count }, (_, index) => ({ id: index + 1, title: `Tab ${index}`,
      highlighted: index === 0, metadata: { payload: 'background'.repeat(100) } })),
    groups: [], layout: { slots: [], activeSlotId: null, focusedCellId: null } }
  let next: BrowserWindowObservation = { kind: 'snapshot', cursor: 'initial', snapshot: model }
  let changed = () => {}, closed = () => {}
  let read: ((cursor?: string) => BrowserWindowObservation) | undefined
  const requests: Array<string | undefined> = [], events: BrowserWindowEvent[] = []
  const session = new BrowserWindowSession({
    read: () => { throw Error('Journal sessions must not reread the full window') },
    readObservation: cursor => { requests.push(cursor); return read ? read(cursor) : next },
    observe: (change, close) => { changed = change; closed = close; return () => {} },
    execute: async () => {},
  })
  session.start()
  session.subscribe(event => events.push(event))
  return { session, requests, events, model, closed: () => closed(),
    reader(value: typeof read) { read = value },
    observation(value: BrowserWindowObservation) { next = value; changed() },
    delta(patch: Partial<Delta> = {}) {
      const value: Delta = { kind: 'delta', previousCursor: next.cursor, cursor: next.cursor + ':next',
        revision: model.revision, layoutRevision: model.layoutRevision, activeTabId: model.activeTabId, states: [], ...patch }
      next = value; changed(); return value
    },
  }
}

test('metadata journal clones only changed records and retains unrelated snapshot identities', () => {
  const f = setup(500), before = f.session.getSnapshot()
  const clone = globalThis.structuredClone, inputs: unknown[] = []
  globalThis.structuredClone = ((value: unknown) => { inputs.push(value); return clone(value) }) as typeof structuredClone
  const state = { id: 500, title: 'changed', metadata: { payload: 'new' } }
  try { f.delta({ states: [state] }) } finally { globalThis.structuredClone = clone }
  const after = f.session.getSnapshot()
  assert.equal(inputs.length, 1)
  assert.deepEqual(inputs[0], [state])
  assert.deepEqual(f.requests, [undefined, 'initial'])
  assert.equal(after.model.ids, before.model.ids)
  assert.equal(after.model.groups, before.model.groups)
  assert.equal(after.model.layout, before.model.layout)
  for (let i = 0; i < 499; i++) assert.equal(after.model.states[i], before.model.states[i])
  state.metadata.payload = 'caller mutation'
  assert.deepEqual(after.model.states[499].metadata, { payload: 'new' })
  assert.equal(before.model.states[499].title, 'Tab 499')
  assert.ok(Object.isFrozen(after.model.states))
  assert.ok(Object.isFrozen(after.model.states[499].metadata))
  const event = f.events[1]
  assert.equal(event.type, 'change')
  if (event.type !== 'change') assert.fail()
  assert.deepEqual(event.change.upserted, [after.model.states[499]])
  assert.equal(event.change.ids, undefined)
  assert.equal(event.change.layout, undefined)
})

test('selection folds old and new records, replaces layout and synchronizes before observer delivery', async () => {
  const f = setup(), before = f.session.getSnapshot()
  const next: Delta = { kind: 'delta', cursor: 'selection', previousCursor: 'initial',
    revision: 2, layoutRevision: 1, activeTabId: 2,
    states: [{ ...f.model.states[0], highlighted: false }, { ...f.model.states[1], highlighted: true }],
    layout: { ...f.model.layout, activeSlotId: 'selected', focusedCellId: 'second' } }
  f.reader(() => next)
  await f.session.execute({ type: 'select', target: { kind: 'tab', tabId: 2 } })
  const after = f.session.getSnapshot()
  assert.equal(after.model.activeTabId, 2)
  assert.equal(after.model.states[0].highlighted, false)
  assert.equal(after.model.states[1].highlighted, true)
  assert.equal(after.model.states[69], before.model.states[69])
  assert.equal(after.model.layout.focusedCellId, 'second')
  assert.equal(before.model.layout.focusedCellId, null)
})

test('empty and equal deltas advance native cursor without publishing or replacing the snapshot', () => {
  const f = setup(), before = f.session.getSnapshot()
  f.delta({ states: [structuredClone(f.model.states[0])] })
  f.delta()
  assert.deepEqual(f.requests, [undefined, 'initial', 'initial:next'])
  assert.equal(f.session.getSnapshot(), before)
  assert.equal(f.events.length, 1)
})

for (const patch of [
  { previousCursor: 'foreign' }, { cursor: 'initial' }, { revision: -1 }, { layoutRevision: 2 },
  { activeTabId: 900 }, { states: [{ id: 900 }] }, { states: [{ id: 1 }, { id: 1 }] },
  { ids: [] }, { layout: null },
]) {
  test(`invalid delta recovers once without partial mutation: ${JSON.stringify(patch)}`, () => {
    const f = setup(), before = f.session.getSnapshot()
    const replacement = { ...f.model, ids: [71], activeTabId: 71, states: [{ id: 71 }] }
    f.reader(cursor => cursor
      ? ({ kind: 'delta', cursor: 'bad', previousCursor: 'initial', revision: 1, layoutRevision: 1,
          activeTabId: 1, states: [], ...patch }) as Delta
      : { kind: 'snapshot', cursor: 'recovered', snapshot: replacement })
    f.session.synchronize()
    assert.deepEqual(f.requests, [undefined, 'initial', undefined])
    assert.deepEqual(f.session.getSnapshot().model.ids, [71])
    assert.equal(before.model.ids.length, 70)
    f.reader(cursor => ({ kind: 'delta', cursor: 'after-recovery', previousCursor: cursor!, revision: 1,
      layoutRevision: 1, activeTabId: 71, states: [{ id: 71, title: 'new identity indexed' }] }))
    f.session.synchronize()
    assert.equal(f.session.getSnapshot().model.states[0].title, 'new identity indexed')
  })
}

test('failed recovery preserves the committed cursor and snapshot for retry', () => {
  const f = setup(), before = f.session.getSnapshot()
  f.reader(() => ({ kind: 'delta', cursor: 'bad', previousCursor: 'foreign',
    revision: 1, layoutRevision: 1, activeTabId: 1, states: [] }))
  assert.throws(() => f.session.synchronize(), /recovery did not return a snapshot/)
  assert.deepEqual(f.requests, [undefined, 'initial', undefined])
  assert.equal(f.session.getSnapshot(), before)
  f.reader(cursor => ({ kind: 'delta', cursor: 'retry', previousCursor: cursor!,
    revision: 1, layoutRevision: 1, activeTabId: 1, states: [{ id: 1, title: 'retry' }] }))
  f.session.synchronize()
  assert.equal(f.requests.at(-1), 'initial')
  assert.equal(f.session.getSnapshot().model.states[0].title, 'retry')
})

test('clone failure cannot advance cursor or mutate retained records', () => {
  const f = setup(), before = f.session.getSnapshot()
  assert.throws(() => f.delta({ states: [{ id: 1, metadata: { uncloneable: () => {} } }] }))
  assert.equal(f.session.getSnapshot(), before)
  f.delta({ previousCursor: 'initial', states: [{ id: 1, title: 'retried' }] })
  assert.equal(f.requests.at(-1), 'initial')
  assert.equal(f.session.getSnapshot().model.states[0].title, 'retried')
})

test('closing during an observation cannot resurrect the window session', () => {
  const f = setup()
  f.reader(() => { f.closed(); return { kind: 'snapshot', cursor: 'closed', snapshot: f.model } })
  assert.throws(() => f.session.synchronize(), /not running/)
  assert.throws(() => f.session.getSnapshot(), /not running/)
  assert.equal(f.events.length, 1)
})

test('reentrant delta delivery serializes revisions', () => {
  const f = setup(), revisions: number[] = []
  f.session.subscribe(event => {
    if (event.type === 'change' && event.change.revision === 2) f.delta({ states: [{ id: 2, title: 'nested' }] })
  })
  f.session.subscribe(event => { if (event.type === 'change') revisions.push(event.change.revision) })
  f.delta({ states: [{ id: 1, title: 'first' }] })
  assert.deepEqual(revisions, [2, 3])
  assert.equal(f.session.getSnapshot().model.states[1].title, 'nested')
})
