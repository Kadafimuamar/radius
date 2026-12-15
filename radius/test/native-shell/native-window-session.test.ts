import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { observedTabState } from './fixtures/observed-tab-state'
import {
  NativeWindowSession,
  type NativeWindowIdentity,
  type NativeWindowSessionPort,
} from '../../src/renderer/browser-runtime/native-window-session'
import { RendererNativeTabWindowEventService } from '../../src/renderer/features/tabs/runtime/renderer-native-tab-window-event-service'
import { createApplicationServiceCleanup } from '../../src/renderer/browser-runtime/application-service-cleanup'

function fixture() {
  let identity: NativeWindowIdentity = {
    revision: 5, layoutRevision: 2, ids: [1, 2], activeTabId: 1, pinnedTabIds: [1],
  }
  const identityListeners = new Set<() => void>()
  const snapshotListeners = new Set<Parameters<NativeWindowSessionPort['onCurrentWindowSnapshotChanged']>[0]>()
  const changeListeners = new Set<Parameters<NativeWindowSessionPort['onCurrentWindowChanged']>[0]>()
  const errors: unknown[] = []
  const transactions: BrowserShellElectronWebContentsTabTransaction[] = []
  const opens: BrowserShellElectronWebContentsCreateActiveTabOptions[] = []
  const closes: unknown[] = []
  const result = { acceptedRevision: 6 } as BrowserShellElectronWebContentsTabTransactionResult
  const openResult = { tabId: 3, acceptedRevision: 6 } as ElectronWebContentsCreateActiveTabResult & BrowserShellElectronWebContentsCreateActiveTabResult
  const closeResult = {
    acceptedRevision: 5, acceptedLayoutRevision: 2,
    closedTabIds: [], blockedTabIds: [1], results: { 1: { closed: false } },
  }
  const native: NativeWindowSessionPort = {
    tabStripStore: {
      subscribe(listener) {
        identityListeners.add(listener)
        return () => { identityListeners.delete(listener) }
      },
      getSnapshot: () => identity,
    },
    onCurrentWindowSnapshotChanged(listener) {
      snapshotListeners.add(listener)
      listener({
        revision: identity.revision, layoutRevision: identity.layoutRevision,
        ids: [...identity.ids], activeTabId: identity.activeTabId,
        membershipComplete: true, handles: [], groups: [],
        states: identity.ids.map((id) => observedTabState({ id, pinned: identity.pinnedTabIds.includes(id) })),
        layout: { slots: [], activeSlotId: null, focusedCellId: null },
        validation: { valid: true, issues: [] },
      })
      return () => { snapshotListeners.delete(listener) }
    },
    onCurrentWindowChanged(listener) {
      changeListeners.add(listener)
      return () => { changeListeners.delete(listener) }
    },
    async applyTabTransactionAsync(transaction) { transactions.push(transaction); return result },
    async createActiveTab(options = {}) { opens.push(options); return openResult },
    async closeTabs(ids, options) { closes.push({ ids, options }); return closeResult },
  }
  const session = new NativeWindowSession(native, (error) => errors.push(error))
  return {
    session, native, errors, transactions, result, opens, openResult, closes, closeResult,
    identityListeners, snapshotListeners, changeListeners,
    change(patch: Partial<NativeWindowIdentity>) {
      identity = { ...identity, ...patch }
      for (const listener of identityListeners) listener()
    },
  }
}

test('main session projection never attaches the synchronous legacy observation stream or dispatches handle mutations', async () => {
  const f = fixture()
  let snapshot: BrowserShellElectronWebContentsCurrentWindowSnapshot
  f.native.onCurrentWindowSnapshotChanged(value => { snapshot = value })
  f.snapshotListeners.clear()
  let notify: (() => void) | undefined
  let detached = false
  const session = new NativeWindowSession(f.native, undefined, {
    getSnapshot: () => snapshot,
    subscribe(listener) { notify = listener; return () => { detached = true } },
  })
  session.start()
  await assert.rejects(session.openTab({ url: 'about:blank' }), /must use the main session/)
  await assert.rejects(session.activateTab(1), /must use the main session/)
  await assert.rejects(session.closeTabs([1]), /must use the main session/)
  await assert.rejects(session.execute({ operations: [{ type: 'activateTab', tab: 1 }] }), /must use the main session/)
  assert.deepEqual([...f.transactions, ...f.opens, ...f.closes], [])
  assert.equal(f.snapshotListeners.size, 0)
  assert.equal(f.identityListeners.size, 0)
  assert.equal(f.changeListeners.size, 0)
  const received: number[] = []
  const off = session.subscribeNativeSnapshots(value => received.push(value.revision))
  snapshot = { ...snapshot!, revision: 6, activeTabId: 2 }
  notify!()
  assert.deepEqual(received, [5, 6])
  off()
  assert.equal(detached, false)
  assert.equal(session.getSnapshot().native.activeTabId, 2)
  session.dispose()
  assert.equal(detached, true)
})

function managedSnapshotFixture() {
  const f = fixture()
  let current!: BrowserShellElectronWebContentsCurrentWindowSnapshot
  f.native.onCurrentWindowSnapshotChanged(value => { current = value })
  f.snapshotListeners.clear()
  let notify!: () => void
  const session = new NativeWindowSession(f.native, error => f.errors.push(error), {
    getSnapshot: () => current,
    subscribe(listener) { notify = listener; return () => {} },
  })
  session.start()
  return { session, errors: f.errors, emit(patch: Partial<typeof current>) {
    current = { ...current, ...patch }
    notify()
  } }
}

test('managed identity observers read the matching current full native snapshot', () => {
  const f = managedSnapshotFixture(), seen: number[][] = []
  try {
    f.session.subscribe(value => seen.push([value.native.revision, f.session.getNativeSnapshot().revision]))
    f.emit({ revision: 6, activeTabId: 2 })
    assert.deepEqual(seen, [[5, 5], [6, 6]])
    assert.deepEqual(f.errors, [])
  } finally { f.session.dispose() }
})

test('reentrant managed updates cannot publish full native snapshots backwards or replay to a new observer', () => {
  const f = managedSnapshotFixture(), full: number[] = [], late: number[] = []
  try {
    f.session.subscribeNativeSnapshots(value => full.push(value.revision))
    f.session.subscribe(value => {
      if (value.native.revision !== 6) return
      f.emit({ revision: 7, activeTabId: 1 })
      f.session.subscribeNativeSnapshots(snapshot => late.push(snapshot.revision))
    })
    f.emit({ revision: 6, activeTabId: 2 })
    assert.deepEqual(full, [5, 6, 7])
    assert.deepEqual(late, [7])
    assert.equal(f.session.getNativeSnapshot().revision, 7)
    assert.deepEqual(f.errors, [])
  } finally { f.session.dispose() }
})

test('a stale managed payload cannot regress the full cache while the identity rejects it', () => {
  const f = managedSnapshotFixture(), full: number[] = []
  try {
    f.session.subscribeNativeSnapshots(value => full.push(value.revision))
    f.emit({ revision: 6, layoutRevision: 3, activeTabId: 2 })
    const expected = f.session.getNativeSnapshot()
    f.emit({ revision: 5, layoutRevision: 4, activeTabId: 1 })
    f.emit({ revision: 7, layoutRevision: 2, activeTabId: 1 })
    assert.equal(f.session.getNativeSnapshot(), expected)
    assert.equal(f.session.getSnapshot().native.activeTabId, 2)
    assert.deepEqual(full, [5, 6])
  } finally { f.session.dispose() }
})

test('property-only managed snapshots remain observable without republishing tab identity', () => {
  const f = managedSnapshotFixture(), full: number[] = [], identities: number[] = []
  try {
    f.session.subscribeNativeSnapshots(value => full.push(value.revision))
    f.session.subscribe(value => identities.push(value.revision))
    f.emit({ states: [observedTabState({ id: 1, title: 'New title', pinned: true }), observedTabState({ id: 2 })] })
    assert.equal(f.session.getNativeSnapshot().states[0].title, 'New title')
    assert.deepEqual(full, [5, 5])
    assert.deepEqual(identities, [1])
  } finally { f.session.dispose() }
})

test('a thousand nested native notifications drain in order without recursive subscriber calls', () => {
  const f = managedSnapshotFixture(), full: number[] = [], identities: number[] = []
  let depth = 0, maximumDepth = 0
  try {
    f.session.subscribeNativeSnapshots(value => full.push(value.revision))
    f.session.subscribe(value => {
      maximumDepth = Math.max(maximumDepth, ++depth)
      identities.push(value.native.revision)
      if (value.native.revision === 6) {
        for (let revision = 7; revision <= 1006; revision++) f.emit({ revision })
      }
      depth--
    })
    f.emit({ revision: 6 })
    const expected = Array.from({ length: 1002 }, (_, index) => index + 5)
    assert.deepEqual(identities, expected)
    assert.deepEqual(full, expected)
    assert.equal(maximumDepth, 1)
    assert.equal(f.session.getNativeSnapshot().revision, 1006)
    assert.deepEqual(f.errors, [])
  } finally { f.session.dispose() }
})

test('disposal during managed identity delivery cancels the paired full delivery and queued updates', () => {
  const f = managedSnapshotFixture(), full: number[] = []
  f.session.subscribeNativeSnapshots(value => full.push(value.revision))
  f.session.subscribe(value => {
    if (value.native.revision !== 6) return
    f.emit({ revision: 7 })
    f.session.dispose()
  })
  f.emit({ revision: 6 })
  assert.deepEqual(full, [5])
  assert.throws(f.session.getSnapshot, /disposed/)
  assert.throws(f.session.getNativeSnapshot, /disposed/)
  assert.deepEqual(f.errors, [])
})

test('optional content services survive UI subscription disposal and retain one document owner across remounts', () => {
  const f = fixture()
  f.session.start()
  const owner = f.session.applicationServicesOwner
  const released: string[] = []
  const unsubscribe = f.session.subscribe(() => {})
  f.session.retainApplicationServices('content', () => { released.push('old binding') })
  unsubscribe()
  assert.equal(released.length, 0)
  assert.equal(f.session.applicationServicesOwner, owner)
  f.session.retainApplicationServices('content', () => { released.push('current binding') })
  f.change({ activeTabId: 2 })
  assert.equal(f.session.getSnapshot().native.activeTabId, 2)
  assert.deepEqual(released, [])
  f.session.dispose(); f.session.dispose()
  assert.deepEqual(released, ['current binding'])
  assert.throws(() => f.session.retainApplicationServices('late', () => {}), /disposed/)
})

test('product suspension releases retained services but keeps canonical native observation live', () => {
  const f = fixture(), released: string[] = []
  f.session.start()
  f.session.retainApplicationServices('first', () => { released.push('first') })
  f.session.retainApplicationServices('second', () => { released.push('second') })
  const updates: number[] = []
  const off = f.session.subscribe(snapshot => updates.push(snapshot.native.activeTabId!))
  assert.equal(f.session.pauseApplicationServices(), true)
  assert.equal(f.session.pauseApplicationServices(), false)
  assert.deepEqual(released, ['second', 'first'])
  assert.equal(f.identityListeners.size, 1)
  assert.equal(f.snapshotListeners.size, 1)
  assert.equal(f.changeListeners.size, 1)
  f.change({ activeTabId: 2, revision: 6 })
  assert.equal(updates.at(-1), 2)
  assert.equal(f.session.getSnapshot().native.activeTabId, 2)
  assert.deepEqual([...f.transactions, ...f.opens, ...f.closes], [])
  f.session.retainApplicationServices('late', () => {
    released.push('late')
    assert.equal(f.session.resumeApplicationServices(), false, 'late cleanup cannot reopen admission')
  })
  assert.deepEqual(released, ['second', 'first', 'late'])
  assert.equal(f.session.resumeApplicationServices(), true)
  assert.equal(f.session.resumeApplicationServices(), false)
  f.session.retainApplicationServices('replacement', () => { released.push('replacement') })
  off(); f.session.dispose()
  assert.deepEqual(released, ['second', 'first', 'late', 'replacement'])
})

test('product readiness waits for the requested retained owner, not a render request or a paused late mount', async () => {
  const f = fixture()
  f.session.start()
  let resolved = 0
  const waiting = [f.session.whenApplicationServicesRetained('content'), f.session.whenApplicationServicesRetained('content')]
    .map(pending => pending.then(() => { resolved++ }))
  f.session.retainApplicationServices('unrelated', () => {})
  await Promise.resolve()
  assert.equal(resolved, 0)
  f.session.pauseApplicationServices()
  let lateReleased = 0
  f.session.retainApplicationServices('content', () => { lateReleased++ })
  await Promise.resolve()
  assert.equal(resolved, 0)
  assert.equal(lateReleased, 1)
  f.session.resumeApplicationServices()
  f.session.retainApplicationServices('content', () => {})
  await Promise.all(waiting)
  assert.equal(resolved, 2)
  await f.session.whenApplicationServicesRetained('content')
  assert.deepEqual([...f.transactions, ...f.opens, ...f.closes], [])
  f.session.dispose()
})

test('product readiness cancellation and disposal settle waiters without affecting other mounts', async () => {
  const f = fixture(), abort = new AbortController(), reason = new Error('product disposed')
  f.session.start()
  const cancelled = assert.rejects(f.session.whenApplicationServicesRetained('content', abort.signal), error => error === reason)
  const other = f.session.whenApplicationServicesRetained('content')
  abort.abort(reason)
  await cancelled
  assert.throws(() => f.session.whenApplicationServicesRetained('content', abort.signal), error => error === reason)
  f.session.retainApplicationServices('content', () => {})
  await other
  const disposed = assert.rejects(f.session.whenApplicationServicesRetained('never-mounted'), /disposed/)
  f.session.dispose()
  await disposed
})

test('failed product suspension attempts every cleanup and stays closed until explicit resume', () => {
  const f = fixture(), released: string[] = [], failure = new Error('cleanup failed')
  f.session.start()
  f.session.retainApplicationServices('first', () => { released.push('first') })
  f.session.retainApplicationServices('last', () => {
    released.push('last')
    assert.equal(f.session.resumeApplicationServices(), false)
    assert.equal(f.session.pauseApplicationServices(), false)
    f.session.retainApplicationServices('reentrant', () => { released.push('reentrant') })
    throw failure
  })
  assert.throws(() => f.session.pauseApplicationServices(), error => error === failure)
  assert.deepEqual(released, ['last', 'reentrant', 'first'])
  f.change({ activeTabId: 2 })
  assert.equal(f.session.getSnapshot().native.activeTabId, 2)
  f.session.retainApplicationServices('still-paused', () => { released.push('still-paused') })
  assert.equal(released.at(-1), 'still-paused')
  assert.equal(f.session.resumeApplicationServices(), true)
  f.session.dispose()
})

test('session disposal during product suspension revokes resumption without double cleanup', () => {
  const f = fixture(), released: string[] = []
  f.session.start()
  f.session.retainApplicationServices('first', () => { released.push('first') })
  f.session.retainApplicationServices('last', () => { released.push('last'); f.session.dispose() })
  assert.equal(f.session.pauseApplicationServices(), false)
  assert.equal(f.session.resumeApplicationServices(), false)
  assert.deepEqual(released, ['last', 'first'])
  assert.equal(f.identityListeners.size + f.snapshotListeners.size + f.changeListeners.size, 0)
  assert.throws(() => f.session.pauseApplicationServices(), /disposed/)
})

test('content cleanup failure cannot strand sibling owners or native observers on window disposal', () => {
  const f = fixture(), released: string[] = [], failure = new Error('snapshot cleanup')
  f.session.start()
  f.session.retainApplicationServices('radius-content', createApplicationServiceCleanup([
    () => { released.push('snapshot'); f.session.dispose(); throw failure },
    () => { released.push('chat') },
    () => { released.push('tabs') },
  ]))
  f.session.dispose()
  f.session.dispose()
  assert.deepEqual(released, ['snapshot', 'chat', 'tabs'])
  assert.deepEqual(f.errors, [failure])
  assert.equal(f.identityListeners.size, 0)
  assert.equal(f.snapshotListeners.size, 0)
  assert.equal(f.changeListeners.size, 0)
})

test('session starts once, reads cached native identity, and survives adapter detach', () => {
  const f = fixture()
  assert.throws(f.session.getSnapshot, /new/)
  f.session.start()
  f.session.start()
  assert.equal(f.identityListeners.size, 1)
  assert.equal(f.snapshotListeners.size, 1)
  assert.equal(f.changeListeners.size, 1)
  const seen: number[] = []
  const off = f.session.subscribe((snapshot) => seen.push(snapshot.revision))
  const first = f.session.getSnapshot()
  assert.equal(f.session.getSnapshot(), first)
  f.change({})
  assert.equal(f.session.getSnapshot(), first, 'duplicate native notifications do not publish')
  assert.deepEqual(seen, [1])
  off()
  f.change({ revision: 6, activeTabId: 2 })
  assert.equal(f.identityListeners.size, 1, 'UI detach does not stop the native session')
  f.session.subscribe((snapshot) => seen.push(snapshot.revision))
  assert.deepEqual(seen, [1, 2], 'reattaching receives the latest cached state')
  assert.ok(Object.isFrozen(first.native.ids))
  assert.ok(Object.isFrozen(first.native))
  assert.ok(Object.isFrozen(first))
})

test('subscribe-before-read captures native changes during initial connection', () => {
  const f = fixture()
  const subscribe = f.native.tabStripStore.subscribe
  f.native.tabStripStore.subscribe = (listener) => {
    const off = subscribe(listener)
    f.change({ revision: 6, activeTabId: 2 })
    return off
  }
  f.session.start()
  assert.equal(f.session.getSnapshot().native.revision, 6)
  assert.equal(f.session.getSnapshot().native.activeTabId, 2)
  assert.equal(f.session.getSnapshot().revision, 1)
})

test('delivery revisions are distinct from native revisions and reject stale identity', () => {
  const f = fixture()
  f.session.start()
  const seen: number[] = []
  f.session.subscribe((snapshot) => seen.push(snapshot.revision))
  f.change({ revision: 4 })
  f.change({ revision: 6, layoutRevision: 1 })
  assert.deepEqual(seen, [1])
  f.change({ revision: 6, layoutRevision: 3 })
  f.change({ layoutRevision: 4 })
  assert.deepEqual(seen, [1, 2, 3])
  assert.equal(f.session.getSnapshot().native.revision, 6)
  assert.equal(f.session.getSnapshot().native.layoutRevision, 4)
})

test('reentrant observers, including observers added mid-delivery, receive ordered snapshots', () => {
  const f = fixture()
  f.session.start()
  const a: number[] = []
  const b: number[] = []
  const c: number[] = []
  f.session.subscribe((snapshot) => {
    a.push(snapshot.revision)
    if (snapshot.revision === 2) {
      f.change({ revision: 7 })
      f.session.subscribe((value) => c.push(value.revision))
    }
  })
  f.session.subscribe((snapshot) => b.push(snapshot.revision))
  f.change({ revision: 6 })
  f.change({ revision: 8 })
  assert.deepEqual(a, [1, 2, 3, 4])
  assert.deepEqual(b, [1, 2, 3, 4])
  assert.deepEqual(c, [3, 4])
})

test('observer failures and duplicate callback subscriptions are isolated', () => {
  const f = fixture()
  f.session.start()
  const failure = new Error('adapter failed')
  f.session.subscribe(() => { throw failure })
  const seen: number[] = []
  const listener = (snapshot: { revision: number }) => { seen.push(snapshot.revision) }
  const offFirst = f.session.subscribe(listener)
  f.session.subscribe(listener)
  offFirst()
  f.change({ revision: 6 })
  assert.deepEqual(seen, [1, 1, 2])
  assert.deepEqual(f.errors, [failure, failure])
})

test('native commands preserve atomic operations, conflicts, and beforeunload results', async () => {
  const f = fixture()
  await assert.rejects(f.session.activateTab(1), /new/)
  f.session.start()
  const options = { url: 'https://example.test', expectedRevision: 5, placement: { after: 1 } }
  assert.equal(await f.session.openTab(options), f.openResult)
  assert.deepEqual(f.opens, [options])
  assert.equal(await f.session.activateTab(2, 6), f.result)
  const transaction: BrowserShellElectronWebContentsTabTransaction = {
    expectedRevision: 7,
    operations: [
      { type: 'groupTabs', tabs: [1, 2] },
      { type: 'activateTab', tab: 1 },
    ],
  }
  await f.session.execute(transaction)
  assert.deepEqual(f.transactions, [
    { expectedRevision: 6, operations: [{ type: 'activateTab', tab: 2 }] },
    transaction,
  ])
  const closeOptions = { expectedRevision: 5, waitForBeforeUnload: true }
  assert.equal(await f.session.closeTabs([1], closeOptions), f.closeResult)
  assert.deepEqual(f.closes, [{ ids: [1], options: closeOptions }])
  assert.equal(f.session.getSnapshot().native.activeTabId, 1, 'command results do not invent state')
  const conflict = new Error('native revision conflict')
  f.native.applyTabTransactionAsync = async () => { throw conflict }
  await assert.rejects(f.session.activateTab(2, 4), (error) => error === conflict)
  assert.equal(f.transactions.length, 2, 'conflicts are not retried')
})

test('dispose rejects new work, removes all upstream subscriptions, and fences queued callbacks', async () => {
  const f = fixture()
  f.session.start()
  const staleCallback = [...f.identityListeners][0]
  const seen: number[] = []
  f.session.subscribe((value) => {
    seen.push(value.revision)
    if (value.revision === 2) f.session.dispose()
  })
  f.session.subscribe((value) => seen.push(value.revision * 10))
  f.change({ revision: 6 })
  f.session.dispose()
  staleCallback()
  assert.deepEqual(seen, [1, 10, 2])
  assert.equal(f.identityListeners.size + f.snapshotListeners.size + f.changeListeners.size, 0)
  assert.throws(() => f.session.start(), /disposed/)
  assert.throws(f.session.getSnapshot, /disposed/)
  assert.throws(() => f.session.subscribe(() => {}), /disposed/)
  await assert.rejects(f.session.closeTabs([1]), /disposed/)
  await assert.rejects(f.session.openTab({}), /disposed/)
})

test('failed startup rolls back already-installed listeners', () => {
  const f = fixture()
  f.native.onCurrentWindowChanged = () => { throw new Error('native unavailable') }
  assert.throws(() => f.session.start(), /native unavailable/)
  assert.equal(f.identityListeners.size + f.snapshotListeners.size, 0)
  assert.throws(() => f.session.start(), /disposed/)
})

test('missing or incomplete initial native snapshots roll back registration without leaking listeners', () => {
  for (const incomplete of [false, true]) {
    const f = fixture()
    let removed = false
    f.native.onCurrentWindowSnapshotChanged = (listener) => {
      if (incomplete) listener({ membershipComplete: false } as BrowserShellElectronWebContentsCurrentWindowSnapshot)
      return () => { removed = true }
    }
    assert.throws(() => f.session.start(), /initial native window snapshot/)
    assert.equal(removed, true)
    assert.equal(f.identityListeners.size, 0)
  }
})

test('native initial snapshot takes precedence over an uninitialized compact cache', () => {
  const f = fixture()
  const getNativeIdentity = f.native.tabStripStore.getSnapshot
  f.native.tabStripStore.getSnapshot = () => ({
    revision: 0, layoutRevision: 0, ids: [], activeTabId: null, pinnedTabIds: [],
  })
  f.session.start()
  assert.deepEqual(f.session.getSnapshot().native, getNativeIdentity())
  for (const listener of f.identityListeners) listener()
  assert.deepEqual(f.session.getSnapshot().native, getNativeIdentity())
})

test('disposing with a native command in flight does not fabricate cancellation or republish its result', async () => {
  const f = fixture()
  let finish!: (result: BrowserShellElectronWebContentsTabTransactionResult) => void
  f.native.applyTabTransactionAsync = () => new Promise((resolve) => { finish = resolve })
  f.session.start()
  const command = f.session.activateTab(2)
  f.session.dispose()
  finish(f.result)
  assert.equal(await command, f.result)
  assert.throws(f.session.getSnapshot, /disposed/)
})

test('legacy projection adapters attach and release without taking ownership of native observation', () => {
  const f = fixture()
  f.session.start()
  const events: string[] = []
  const service = new RendererNativeTabWindowEventService({
    subscribeSnapshot: f.session.subscribeNativeSnapshots,
    subscribeWindowChanged: f.session.subscribeNativeWindowChanges,
    queueMicrotask: (callback) => callback(),
    requestAnimationFrame: (callback) => callback(),
  })
  const owner = {}
  service.bind(owner, {
    enabled: true,
    prepareSnapshotReconcile: () => true,
    revalidateSnapshot: () => false,
    onSnapshotReconcile: () => events.push('snapshot'),
    onWindowChanged: () => events.push('change'),
  })
  const snapshot = { revision: 6, ids: [1, 2] } as BrowserShellElectronWebContentsCurrentWindowSnapshot
  const details = { revision: 6 } as BrowserShellElectronWebContentsCurrentWindowChangedDetails
  for (const notify of f.snapshotListeners) notify(snapshot)
  for (const notify of f.changeListeners) notify([1, 2], details)
  assert.deepEqual(f.errors, [])
  assert.deepEqual(events, ['snapshot', 'snapshot', 'change'])
  service.release(owner)
  for (const notify of f.snapshotListeners) notify(snapshot)
  assert.deepEqual(events, ['snapshot', 'snapshot', 'change'])
  assert.equal(f.snapshotListeners.size, 1)
  assert.equal(f.changeListeners.size, 1)
})

test('window session emitted module graph contains no UI or product-service imports', () => {
  const files = new Set<string>()
  function visit(url: URL) {
    if (files.has(url.pathname)) return
    files.add(url.pathname)
    const emitted = ts.transpileModule(readFileSync(url, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText
    for (const dependency of ts.preProcessFile(emitted).importedFiles) {
      if (dependency.fileName === '@inspector/browser-runtime/client') {
        visit(new URL('../../../packages/browser-runtime/src/client.ts', import.meta.url))
        continue
      }
      if (dependency.fileName === '@shared/browser-runtime/window-session-client') {
        visit(new URL('../../src/shared/browser-runtime/window-session-client.ts', import.meta.url))
        continue
      }
      assert.ok(dependency.fileName.startsWith('./'), `Unexpected dependency: ${dependency.fileName}`)
      visit(new URL(`${dependency.fileName}.ts`, url))
    }
  }
  visit(new URL('../../src/renderer/browser-runtime/window-session.ts', import.meta.url))
  assert.deepEqual([...files].map((path) => path.split('/').at(-1)).sort(), [
    'client.ts', 'native-window-session.ts', 'window-session-client.ts', 'window-session.ts',
  ])
})

test('production renderer entry starts the session even when the React import never resolves', async () => {
  const f = fixture()
  const imports: string[] = []
  const source = readFileSync(new URL('../../src/renderer/main.tsx', import.meta.url), 'utf8')
  // The environment branch is reached only after UI imports resolve; provide
  // its build-time expression so the production entry can run in a CJS VM.
  const executable = ts.transpileModule(source.replaceAll('import.meta.env', '({})'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const never = new Promise(() => {})
  const context = {
    exports: {}, console: { info() {}, error() {} }, performance,
    window: {
      location: { href: 'radius://host' }, browserShell: { hostProductLifecycle: { isRecovery: false } },
      addEventListener() {}, setTimeout: () => 1, clearTimeout() {},
    },
    document: { readyState: 'complete', addEventListener() {} },
    require(name: string) {
      imports.push(name)
      if (name === '@renderer/browser-runtime/window-session') {
        return { startWindowSession: async () => { f.session.start(); return f.session }, isMainOwnedWindow: () => true }
      }
      if (name === '@renderer/browser-runtime/radius-window-bootstrap') {
        return { startRadiusWindowBootstrap() {} }
      }
      // __esModule keeps the deferred import's thenable intact in TS's helper.
      return Object.assign(never, { __esModule: true })
    },
  }
  vm.runInNewContext(executable, context)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(imports[0], '@renderer/browser-runtime/window-session')
  assert.ok(imports.includes('react'))
  assert.equal(f.session.getSnapshot().native.activeTabId, 1)
  f.change({ revision: 6, activeTabId: 2 })
  assert.equal(f.session.getSnapshot().native.activeTabId, 2)
  assert.equal(await f.session.activateTab(1), f.result)
  f.session.dispose()
})
