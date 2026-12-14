import assert from 'node:assert/strict'
import test from 'node:test'
import { BrowserWindowSession } from '../../src/main/browser-runtime/window-session'
import { MainAppKitAdapter } from '../../src/main/browser-runtime/main-appkit-adapter'
import type { BrowserWindowModel } from '@inspector/browser-runtime'
import type { NativeBrowserShellState } from '../../src/shared/native-shell/contracts'

function fixture() {
  let model: BrowserWindowModel = { revision: 1, layoutRevision: 1, activeTabId: 1,
    ids: [1, 2], states: [{ id: 1 }, { id: 2 }], groups: [],
    layout: { activeSlotId: 'one', focusedCellId: 'cell-one', slots: [
      { id: 'one', root: { kind: 'leaf', id: 'cell-one', tabId: 1 } },
      { id: 'two', root: { kind: 'leaf', id: 'cell-two', tabId: 2 } },
    ] } }
  let changed = () => {}, accepted = true
  let duringWrite: (() => void) | undefined
  let presentationReads = 0
  const writes: NativeBrowserShellState[] = []
  const errors: unknown[] = []
  const session = new BrowserWindowSession({ read: () => model,
    observe: notify => { changed = notify; return () => {} }, execute: async () => {},
  }, error => errors.push(error))
  session.start()
  const publish = (state: NativeBrowserShellState) => {
    const accept = accepted
    if (accept) writes.push(state)
    const reenter = duringWrite; duringWrite = undefined; reenter?.()
    return accept
  }
  const adapter = new MainAppKitAdapter(session, { show: publish, update: publish,
    hide: () => true, acknowledge: () => true, forward: () => {} }, () => { presentationReads++; return {
    shellId: 'test', profileName: 'Test', accentColor: '#4285f4', dark: false, privateWindow: false,
  } }, error => errors.push(error))
  const select = (id: number) => {
    model = { ...model, revision: model.revision + 1, layoutRevision: model.layoutRevision + 1,
      activeTabId: id, layout: { ...model.layout,
        activeSlotId: id === 1 ? 'one' : 'two', focusedCellId: id === 1 ? 'cell-one' : 'cell-two' } }
  }
  return { session, adapter, writes, errors, select, changed: () => changed(),
    presentationReads: () => presentationReads,
    accept: (value: boolean) => { accepted = value },
    reenter: (callback: () => void) => { duringWrite = callback },
    dispose: () => { adapter.dispose(); session.dispose() } }
}

test('presentation barrier publishes a current target during queued observer delivery', () => {
  const f = fixture()
  let invoke = () => {}
  f.session.subscribe(() => invoke())
  f.adapter.start()
  let presented = 0
  invoke = () => {
    invoke = () => {}
    f.select(2)
    // A fresh read alone leaves the adapter's notification queued behind this
    // subscriber. The input surface must see the new target before returning.
    f.adapter.synchronize()
    presented = f.writes.at(-1)!.activeTabId!
    assert.equal(f.writes.at(-1)!.nativeLayoutRevision, f.session.getSnapshot().model.layoutRevision)
  }
  f.select(1); f.changed()
  assert.equal(presented, 2)
  assert.deepEqual(f.errors, [])
  const count = f.writes.length
  const reads = f.presentationReads()
  for (let i = 0; i < 70; i++) f.adapter.synchronize()
  assert.equal(f.writes.length, count, 'unchanged barriers do not resend native chrome')
  assert.equal(f.presentationReads(), reads, 'unchanged barriers must not rebuild the window projection either')
  f.dispose()
})

test('nested native publication cannot reuse a revision or overwrite the newer accepted state', () => {
  const f = fixture(); f.adapter.start()
  f.reenter(() => { f.select(1); f.session.synchronize(); f.adapter.refresh() })
  f.select(2); f.changed()
  const revisions = f.writes.map(state => state.revision)
  assert(revisions.every((revision, index) => index === 0 || revision > revisions[index - 1]))
  assert.equal(f.writes.at(-1)!.activeTabId, 1)
  const count = f.writes.length
  f.adapter.refresh()
  assert.equal(f.writes.length, count, 'outer completion must not replace the newer publication cache')
  assert.deepEqual(f.errors, [])
  f.dispose()
})

test('failed presentation stays retryable and cannot authorize an input surface', () => {
  const f = fixture(); f.adapter.start(); f.select(2); f.accept(false)
  assert.throws(() => f.adapter.synchronize(), /presentation/)
  assert.equal(f.writes.at(-1)!.activeTabId, 1)
  f.accept(true); f.adapter.synchronize()
  assert.equal(f.writes.at(-1)!.activeTabId, 2)
  f.adapter.dispose()
  assert.throws(() => f.adapter.synchronize(), /presentation/)
  f.session.dispose()
})

test('a failed nested publication cannot make an older accepted target look synchronized', () => {
  const f = fixture(); f.adapter.start()
  // The barrier's read first publishes model 2. Its bridge callback then
  // selects model 3; all attempts to present model 3 are rejected.
  f.reenter(() => { f.select(1); f.accept(false); f.session.synchronize(); f.adapter.refresh() })
  f.select(2)
  assert.throws(() => f.adapter.synchronize(), /presentation/)
  assert.equal(f.writes.at(-1)!.activeTabId, 2)
  f.accept(true); f.adapter.synchronize()
  assert.equal(f.writes.at(-1)!.activeTabId, 1)
  f.dispose()
})

test('disposal during a native bridge call cannot resurrect the accepted publication', () => {
  const f = fixture(); f.adapter.start()
  f.reenter(() => f.adapter.dispose())
  f.select(2)
  assert.throws(() => f.adapter.synchronize(), /presentation/)
  assert.deepEqual(f.adapter.presentedTabs, [])
  assert.deepEqual(f.errors, [])
  f.session.dispose()
})
