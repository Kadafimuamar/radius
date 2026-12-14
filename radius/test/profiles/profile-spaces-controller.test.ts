import assert from 'node:assert/strict'
import test from 'node:test'
import type { BeginSpaceOperation, SpaceOperationAttributes } from '../../src/main/lib/observability/space-lifecycle'
import {
  ProfileSpaceReadinessDeferredError,
  ProfileSpaceSwitchCancelledError,
  ProfileSpacesController,
  SPACE_PREPARATION_CONCURRENCY,
  type ProfileSpacesHost,
} from '../../src/main/features/profiles/window-manager/profile-spaces-controller.ts'

class Window {
  destroyed = false
  visible = false
  readonly draft = { text: 'unsaved', caret: 4 }
  readonly tabs = [1, 2, 3]
  constructor(readonly id: number, readonly profile: string) {}
  isDestroyed() { return this.destroyed }
}

function fixture(prewarming = false, order = ['a', 'b', 'c'], beginOperation?: BeginSpaceOperation,
  preparePresentation?: ProfileSpacesHost<Window>['preparePresentation']) {
  const profiles = new Set(order)
  const windows = [new Window(1, 'a')]
  windows[0].visible = true
  const waits = new Map<string, Promise<void>>()
  const presentationWaits = new Map<string, Promise<void>>()
  const presentations: string[] = []
  let failure = false
  const selected: string[] = []
  const idle = new Set<() => void>(), discarded: number[] = [], claimed: number[] = []
  const create = (id: string) => { const window = new Window(windows.length + 1, id); windows.push(window); return window }
  const controller = new ProfileSpacesController({
    beginOperation,
    preparePresentation,
    spaceId: (window: Window) => window.profile,
    hasSpace: id => profiles.has(id),
    create,
    ...(prewarming ? { prewarm: {
      candidates: (source: Window) => {
        const ids = [...profiles], index = ids.indexOf(source.profile)
        return [ids[index - 1], ids[index + 1]].filter((id): id is string => Boolean(id))
      }, create,
      schedule: (work: () => void) => { idle.add(work); return () => { idle.delete(work) } },
      discard: (window: Window) => { window.destroyed = true; discarded.push(window.id) },
      claimed: (window: Window) => { claimed.push(window.id) },
    } } : {}),
    ready: window => waits.get(window.profile) ?? Promise.resolve(),
    present: async (source, target) => {
      presentations.push(`${source.profile}->${target.profile}`)
      await presentationWaits.get(target.profile)
      if (failure) throw new Error('presentation failed')
      source.visible = false; target.visible = true
    },
    selected: id => selected.push(id),
  })
  return { controller, windows, waits, presentationWaits, presentations, selected, profiles,
    idle, discarded, claimed,
    runIdle: async () => { const jobs = [...idle]; idle.clear(); jobs.forEach(work => work()); await new Promise(resolve => setImmediate(resolve)) },
    fail: () => { failure = true } }
}

function preparationFixture() {
  const requests: Array<{ source: Window; target: Window; cancelled: number;
    resolve(value: boolean): void; reject(error: Error): void }> = []
  const f = fixture(false, ['a', 'b', 'c'], undefined, (source, target) => {
    let resolve!: (value: boolean) => void, reject!: (error: Error) => void
    const ready = new Promise<boolean>((yes, no) => { resolve = yes; reject = no })
    const request = { source, target, resolve, reject, cancelled: 0 }
    requests.push(request)
    return { ready, cancel: () => { request.cancelled++; resolve(false) } }
  })
  return { ...f, requests, tick: () => new Promise<void>(resolve => setImmediate(resolve)) }
}

test('cold native preparation never blocks a newer switch or presents partial product state', async () => {
  const f = preparationFixture(), a = f.windows[0]
  const old = assert.rejects(f.controller.switchTo(a, 'b'), /cancelled/)
  await f.tick()
  assert.deepEqual(f.presentations, [])
  assert.equal(f.controller.activeWindowFor(a), a)
  const current = f.controller.switchTo(a, 'c')
  await f.tick(); await old
  assert.equal(f.requests[0].cancelled, 1)
  assert.equal(f.requests[1].cancelled, 0, 'old finally must not cancel the latest native request')
  f.requests[1].resolve(true)
  const { window: c } = await current
  assert.deepEqual(f.presentations, ['a->c'])
  assert.deepEqual(f.selected, ['c'])
  assert.equal(f.controller.activeWindowFor(a), c)
  assert.equal(f.requests[1].cancelled, 1, 'release the consumed preparation lease')
})

test('reselecting the visible Space cancels native preparation without waiting for restoration', async () => {
  const f = preparationFixture(), a = f.windows[0]
  const old = assert.rejects(f.controller.switchTo(a, 'b'), /cancelled/)
  await f.tick()
  assert.equal((await f.controller.switchTo(a, 'a')).window, a)
  await old
  assert.equal(f.requests[0].cancelled, 1)
  assert.deepEqual(f.presentations, [])
})

test('aborting native preparation releases only that request and removes the signal listener', async () => {
  const f = preparationFixture(), a = f.windows[0], abort = new AbortController()
  const old = assert.rejects(f.controller.switchTo(a, 'b', abort.signal), { name: 'AbortError' })
  await f.tick(); abort.abort(); await old
  const current = f.controller.switchTo(a, 'c')
  await f.tick()
  assert.deepEqual(f.requests.map(request => request.cancelled), [1, 0])
  f.requests[1].resolve(true); await current
  assert.deepEqual(f.presentations, ['a->c'])
})

test('failed or invalidated native readiness never changes selection and is released', async () => {
  for (const fail of ['false', 'reject', 'deleted'] as const) {
    const f = preparationFixture(), a = f.windows[0]
    const pending = assert.rejects(f.controller.switchTo(a, 'b'))
    await f.tick()
    if (fail === 'reject') f.requests[0].reject(new Error('restore failed'))
    else {
      if (fail === 'deleted') f.profiles.delete('b')
      f.requests[0].resolve(fail !== 'false')
    }
    await pending
    assert.equal(f.requests[0].cancelled, 1)
    assert.equal(f.controller.activeWindowFor(a), a)
    assert.deepEqual(f.presentations, [])
    assert.deepEqual(f.selected, [])
  }
})

test('aborting a completed switch cannot cancel a later native preparation', async () => {
  const f = preparationFixture(), a = f.windows[0], abort = new AbortController()
  const first = f.controller.switchTo(a, 'b', abort.signal)
  await f.tick(); f.requests[0].resolve(true)
  const { window: b } = await first
  const second = f.controller.switchTo(b, 'c')
  await f.tick(); abort.abort()
  assert.equal(f.requests[1].cancelled, 0)
  f.requests[1].resolve(true); await second
  assert.deepEqual(f.presentations, ['a->b', 'b->c'])
})

test('close cancellation, explicit activation and teardown release pending native preparation', async () => {
  for (const invalidate of ['cancel', 'activate', 'forget'] as const) {
    const f = preparationFixture(), a = f.windows[0]
    const pending = assert.rejects(f.controller.switchTo(a, 'b'), /cancelled/)
    await f.tick()
    if (invalidate === 'cancel') f.controller.cancelPending(a.id)
    else if (invalidate === 'activate') f.controller.activate(a)
    else f.controller.forget(a.id)
    await pending
    assert.equal(f.requests[0].cancelled, 1)
    assert.deepEqual(f.presentations, [])
  }
})

test('independent surfaces cannot cancel each other\'s native preparation', async () => {
  const f = preparationFixture(), a = f.windows[0], other = new Window(101, 'a')
  const first = assert.rejects(f.controller.switchTo(a, 'b'), /cancelled/)
  const second = f.controller.switchTo(other, 'c')
  await f.tick()
  f.controller.cancelPending(a.id)
  await first
  assert.equal(f.requests[1].cancelled, 0)
  f.requests[1].resolve(true)
  await second
  assert.deepEqual(f.presentations, ['a->c'])
})

test('native preparation begins after the prior commit settles, not inside its ownership transaction', async () => {
  const f = preparationFixture(), a = f.windows[0]
  let release!: () => void
  f.presentationWaits.set('b', new Promise(resolve => { release = resolve }))
  const first = f.controller.switchTo(a, 'b')
  await f.tick(); f.requests[0].resolve(true); await f.tick()
  const second = f.controller.switchTo(a, 'c')
  await f.tick()
  assert.equal(f.requests.length, 1)
  release(); await first; await f.tick()
  assert.equal(f.requests.length, 2)
  assert.equal(f.requests[1].source.profile, 'b')
  f.requests[1].resolve(true); await second
  assert.deepEqual(f.presentations, ['a->b', 'b->c'])
})

test('idle prewarm is bounded, hidden, unselected and reused by an actual switch', async () => {
  const f = fixture(true), a = f.windows[0]
  f.controller.schedulePrewarm(a)
  assert.equal(f.windows.length, 1, 'never create synchronously on input')
  await f.runIdle()
  assert.equal(f.windows.length, 2)
  const b = f.windows[1]
  assert(f.controller.isInactive(b) && !b.visible)
  assert.deepEqual(f.selected, [])
  assert.deepEqual(f.presentations, [])
  f.controller.schedulePrewarm(a); await f.runIdle()
  assert.equal(f.windows.length, 2, 'only one never-visited candidate')
  const result = await f.controller.switchTo(a, 'b')
  assert.equal(result.window, b); assert.equal(result.created, false)
  assert.deepEqual(f.claimed, [b.id])
  await f.runIdle()
  assert.equal(f.windows.length, 3)
  f.controller.forget(b.id)
  assert.deepEqual(f.discarded, [f.windows[2].id])
  assert.equal(a.destroyed, false, 'previously visited runtimes are never disposable')
})

test('cancelling creation during readiness prevents selection and discards only unclaimed runtimes', async () => {
  const f = fixture(true), source = f.windows[0]
  f.controller.schedulePrewarm(source); await f.runIdle()
  let finish!: () => void
  f.waits.set('b', new Promise<void>(resolve => { finish = resolve }))
  const cancellation = new AbortController()
  const pending = f.controller.switchTo(source, 'b', cancellation.signal)
  cancellation.abort()
  f.controller.cancelPending(source.id, 'b')
  assert.equal(f.controller.discardUnclaimedSpace('b'), true)
  assert.equal(f.controller.discardUnclaimedSpace('a'), false)
  finish()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.deepEqual(f.presentations, [])
  assert.deepEqual(f.claimed, [])
  assert.equal(f.windows[1].destroyed, true)
  assert.equal(source.destroyed, false)
})

test('creation cleanup cannot destroy a Space that has already been opened', async () => {
  const f = fixture(true), source = f.windows[0]
  f.controller.schedulePrewarm(source); await f.runIdle()
  const { window } = await f.controller.switchTo(source, 'b')
  await f.controller.switchTo(window, 'a')
  assert.equal(f.controller.discardUnclaimedSpace('b'), false)
  assert.equal(window.destroyed, false)
})

test('both actual neighbours are prepared without selecting; obsolete unvisited pages are discarded', async () => {
  const f = fixture(true, ['b', 'a', 'c', 'd']), a = f.windows[0]
  f.controller.schedulePrewarm(a); await f.runIdle()
  assert.deepEqual(f.windows.map(w => w.profile), ['a', 'b', 'c'])
  assert.deepEqual(f.selected, [])
  assert.deepEqual(f.presentations, [])
  assert.equal(f.windows.filter(w => w.visible).length, 1)
  f.controller.schedulePrewarm(a); await f.runIdle()
  assert.equal(f.windows.length, 3, 'bounded by two actual neighbours')
  const c = f.windows[2]
  assert.equal((await f.controller.switchTo(a, 'c')).window, c)
  await f.runIdle()
  assert(f.windows[1].destroyed, 'unvisited b is no longer adjacent')
  assert(!a.destroyed && !c.destroyed, 'visited pages retain tabs and drafts')
  assert.deepEqual(f.windows.filter(w => !w.destroyed).map(w => w.profile), ['a', 'c', 'd'])
  assert.deepEqual(f.claimed, [c.id])
})

test('close invalidation cancels a pending switch without presenting a cold runtime', async () => {
  const f = fixture(), a = f.windows[0]
  let release!: () => void
  f.waits.set('b', new Promise<void>(resolve => { release = resolve }))
  const pending = f.controller.switchTo(a, 'b')
  f.controller.cancelPending(a.id)
  release()
  await assert.rejects(pending, /cancelled/)
  assert.deepEqual(f.presentations, [])
  assert.equal(f.controller.activeWindowFor(a), a)
})

test('closing the selected runtime preserves its siblings under a surviving physical host', async () => {
  const f = fixture(), a = f.windows[0]
  const { window: b } = await f.controller.switchTo(a, 'b')
  const { window: c } = await f.controller.switchTo(b, 'c')
  c.destroyed = true
  f.controller.forget(c.id, { activeWindow: a })
  assert.equal(f.controller.activeWindowFor(b), a)
  assert.equal((await f.controller.switchTo(a, 'b')).window, b)
})

test('temporary unload selections and fallback do not overwrite the restore preference', async () => {
  const f = fixture(), a = f.windows[0]
  const { window: b } = await f.controller.switchTo(a, 'b')
  const { window: c } = await f.controller.switchTo(b, 'c')
  f.controller.activate(b, { persistSelection: false })
  b.destroyed = true
  f.controller.forget(b.id, { activeWindow: a, persistSelection: false })
  assert.deepEqual(f.selected, ['b', 'c'])
  f.controller.activate(c, { persistSelection: false })
  f.controller.activate(c, { persistSelection: true })
  assert.deepEqual(f.selected, ['b', 'c', 'c'], 'persist even when the surviving selection is unchanged')
})

test('host teardown dissolves controller mappings without destroying visited runtimes', async () => {
  const f = fixture(), a = f.windows[0]
  const { window: b } = await f.controller.switchTo(a, 'b')
  const { window: c } = await f.controller.switchTo(b, 'c')
  a.destroyed = true
  f.controller.forget(a.id, { dissolve: true })
  assert.equal(f.controller.activeWindowFor(b), b)
  assert.equal(f.controller.activeWindowFor(c), c)
  assert.equal(b.destroyed || c.destroyed, false)
  const reopened = await f.controller.switchTo(b, 'a')
  assert.equal(reopened.created, true)
  assert.notEqual(reopened.window, a)
})

test('foreground input cancels queued prewarming and shares in-flight readiness', async () => {
  const f = fixture(true), a = f.windows[0]
  f.controller.schedulePrewarm(a)
  await f.controller.switchTo(a, 'c')
  assert.equal(f.windows[1].profile, 'c')
  assert(!f.windows.some(w => w.profile === 'b'))
  let release!: () => void
  f.waits.set('b', new Promise(resolve => { release = resolve }))
  await f.runIdle()
  assert.equal(f.windows.length, 3)
  const pending = f.controller.switchTo(f.windows[1], 'b')
  release(); await pending
  assert.equal(f.windows.length, 3)
  assert.deepEqual(f.selected, ['c', 'b'])
})

test('closed/deleted/failed prewarm candidates cannot present or leak a speculative runtime', async () => {
  for (const reason of ['close', 'delete', 'failure']) {
    const f = fixture(true), a = f.windows[0]
    let release!: () => void, reject!: (e: Error) => void
    f.waits.set('b', new Promise((resolve, fail) => { release = resolve; reject = fail }))
    f.controller.schedulePrewarm(a); await f.runIdle()
    if (reason === 'close') { a.destroyed = true; f.controller.forget(a.id); release() }
    if (reason === 'delete') { f.profiles.delete('b'); release() }
    if (reason === 'failure') reject(new Error('cold runtime failed'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.windows[1].destroyed, true)
    assert.deepEqual(f.discarded, [f.windows[1].id])
    assert.deepEqual(f.presentations, [])
    assert.deepEqual(f.selected, [])
  }
})

test('prewarm queues do not outlive a closed source or cross browser surfaces', async () => {
  const f = fixture(true), a = f.windows[0], other = new Window(101, 'a')
  f.controller.schedulePrewarm(a); f.controller.forget(a.id); await f.runIdle()
  assert.equal(f.windows.length, 1)
  f.controller.schedulePrewarm(a); f.controller.schedulePrewarm(other); await f.runIdle()
  assert.equal(f.windows.length, 3)
  assert.notEqual(f.windows[1], f.windows[2])
})

test('A/B/C and repeated revisits retain exact runtimes, tabs and drafts', async () => {
  const f = fixture(), a = f.windows[0]
  const b = (await f.controller.switchTo(a, 'b')).window
  const c = (await f.controller.switchTo(b, 'c')).window
  assert(f.controller.isInactive(a) && f.controller.isInactive(b))
  assert.equal(f.controller.isInactive(c), false)
  for (let index = 0; index < 12; index++) {
    const from = index === 0 ? c : b
    assert.equal((await f.controller.switchTo(from, 'a')).window, a)
    assert.equal((await f.controller.switchTo(a, 'b')).window, b)
  }
  assert.equal(f.windows.length, 3)
  assert.equal(f.windows.filter(window => window.visible).length, 1)
  assert.deepEqual(a.tabs, [1, 2, 3])
  assert.deepEqual(a.draft, { text: 'unsaved', caret: 4 })
  assert(f.windows.every(window => !window.destroyed))
})

test('late completion cannot override a newer Space request', async () => {
  const f = fixture(), a = f.windows[0]
  let release!: () => void
  f.waits.set('b', new Promise(resolve => { release = resolve }))
  const b = f.controller.switchTo(a, 'b')
  const rejected = assert.rejects(b, /cancelled/)
  const c = await f.controller.switchTo(a, 'c')
  release(); await rejected
  assert(c.window.visible)
  assert.deepEqual(f.selected, ['c'])
  assert.equal((await f.controller.switchTo(c.window, 'b')).created, false)
})

test('clicking the current Space cancels a pending switch', async () => {
  const f = fixture(), a = f.windows[0]
  let release!: () => void
  f.waits.set('b', new Promise(resolve => { release = resolve }))
  const pending = assert.rejects(f.controller.switchTo(a, 'b'), /cancelled/)
  assert.equal((await f.controller.switchTo(a, 'a')).window, a)
  release(); await pending
  assert(a.visible)
})

test('separate logical browser windows do not steal a Profile runtime', async () => {
  const f = fixture(), a = f.windows[0], other = new Window(101, 'a')
  const first = await f.controller.switchTo(a, 'b')
  const second = await f.controller.switchTo(other, 'b')
  assert.notEqual(first.window, second.window)
  assert(first.window.visible && second.window.visible)
})

test('invalid/private/deleted Profiles cannot switch or instantiate windows', async () => {
  const f = fixture()
  await assert.rejects(f.controller.switchTo(f.windows[0], 'missing'), /available/)
  await assert.rejects(f.controller.switchTo(new Window(9, 'incognito'), 'b'), /available/)
  assert.equal(f.windows.length, 1)
})

test('failure leaves the original Space live, visible and selected', async () => {
  const f = fixture(), a = f.windows[0]
  f.fail()
  await assert.rejects(f.controller.switchTo(a, 'b'), /presentation failed/)
  assert(a.visible && !a.destroyed)
  assert.equal((await f.controller.switchTo(a, 'a')).window, a)
  assert.deepEqual(f.selected, [])
})

test('deleted target and closed source invalidate a pending activation', async () => {
  for (const closeSource of [false, true]) {
    const f = fixture(), a = f.windows[0]
    let release!: () => void
    f.waits.set('b', new Promise(resolve => { release = resolve }))
    const pending = assert.rejects(f.controller.switchTo(a, 'b'), /cancelled/)
    if (closeSource) { a.destroyed = true; f.controller.forget(a.id) } else f.profiles.delete('b')
    release(); await pending
    assert.deepEqual(f.selected, [])
  }
})

test('hidden source requests are rejected; explicit activation identifies siblings', async () => {
  const f = fixture(), a = f.windows[0], b = (await f.controller.switchTo(a, 'b')).window
  await assert.rejects(f.controller.switchTo(a, 'c'), /visible/)
  assert.deepEqual(f.controller.activate(a), [b])
  assert.equal((await f.controller.switchTo(a, 'b')).window, b)
})

test('new input during presentation prepares concurrently and only the newest destination proceeds', async () => {
  const f = fixture(), a = f.windows[0]
  let release!: () => void
  f.presentationWaits.set('b', new Promise(resolve => { release = resolve }))
  const first = f.controller.switchTo(a, 'b')
  while (f.presentations.length === 0) await new Promise(resolve => setImmediate(resolve))
  const obsolete = assert.rejects(f.controller.switchTo(a, 'c'), /cancelled/)
  const reverse = f.controller.switchTo(a, 'a')
  release()
  await first; await obsolete; await reverse
  assert.deepEqual(f.presentations, ['a->b', 'b->a'])
  assert.deepEqual(f.selected, ['a'])
  assert.equal(f.windows.filter(w => w.visible).length, 1)
  assert.equal(f.controller.activeWindowFor(a), a)
})

test('the newly visible target can request another Space before the OS handoff resolves', async () => {
  const f = fixture(), a = f.windows[0]
  let release!: () => void
  f.presentationWaits.set('b', new Promise(resolve => { release = resolve }))
  const first = f.controller.switchTo(a, 'b')
  while (f.presentations.length === 0) await new Promise(resolve => setImmediate(resolve))
  const b = f.windows.find(w => w.profile === 'b')!
  const next = f.controller.switchTo(b, 'c')
  release(); await first; const c = (await next).window
  assert.deepEqual(f.presentations, ['a->b', 'b->c'])
  assert.deepEqual(f.selected, ['c'])
  assert.equal(f.controller.activeWindowFor(a), c)
})

test('reselecting the in-flight destination persists the latest selection exactly once', async () => {
  const f = fixture(), a = f.windows[0]
  let release!: () => void
  f.presentationWaits.set('b', new Promise(resolve => { release = resolve }))
  const first = f.controller.switchTo(a, 'b')
  while (f.presentations.length === 0) await new Promise(resolve => setImmediate(resolve))
  const again = f.controller.switchTo(a, 'b')
  release(); await first; await again
  assert.deepEqual(f.presentations, ['a->b'])
  assert.deepEqual(f.selected, ['b'])
})

test('relative Space switching follows supplied dot order and wraps in both directions', async () => {
  const f = fixture(), a = f.windows[0]
  const order = ['a', 'c', 'b']
  await f.controller.switchAdjacent(a, order, 1)
  assert.equal(f.controller.activeWindowFor(a).profile, 'c')
  await f.controller.switchAdjacent(f.controller.activeWindowFor(a), order, 1)
  assert.equal(f.controller.activeWindowFor(a).profile, 'b')
  await f.controller.switchAdjacent(f.controller.activeWindowFor(a), order, 1)
  assert.equal(f.controller.activeWindowFor(a), a)
  await f.controller.switchAdjacent(a, order, -1)
  assert.equal(f.controller.activeWindowFor(a).profile, 'b')
  assert.equal(f.windows.length, 3)
  assert.deepEqual(a.draft, { text: 'unsaved', caret: 4 })
})

test('rapid relative presses advance from the pending destination and reverse without a queued hop', async () => {
  const f = fixture(), a = f.windows[0], order = ['a', 'b', 'c']
  let release!: () => void
  f.waits.set('b', new Promise(resolve => { release = resolve }))
  const pending = assert.rejects(f.controller.switchAdjacent(a, order, 1), /cancelled/)
  await f.controller.switchAdjacent(a, order, 1)
  assert.equal(f.controller.activeWindowFor(a).profile, 'c')
  release(); await pending
  assert.deepEqual(f.presentations, ['a->c'])

  await f.controller.switchTo(f.controller.activeWindowFor(a), 'a')
  f.waits.set('b', new Promise(resolve => { release = resolve }))
  const next = assert.rejects(f.controller.switchAdjacent(a, order, 1), /cancelled/)
  await f.controller.switchAdjacent(a, order, -1)
  release(); await next
  assert.equal(f.controller.activeWindowFor(a), a)
  assert.deepEqual(f.presentations, ['a->c', 'c->a'])
})

test('relative presses during a handoff use the latest intent and do not steal another surface', async () => {
  const f = fixture(), a = f.windows[0], other = new Window(101, 'a')
  const order = ['a', 'b', 'c']
  let release!: () => void
  f.presentationWaits.set('b', new Promise(resolve => { release = resolve }))
  const first = f.controller.switchAdjacent(a, order, 1)
  while (f.presentations.length === 0) await new Promise(resolve => setImmediate(resolve))
  const b = f.windows.find(window => window.profile === 'b')!
  const next = f.controller.switchAdjacent(b, order, 1)
  await f.controller.switchAdjacent(other, order, -1)
  release(); await first; await next
  const selected = f.controller.activeWindowFor(a)
  assert.equal(selected.profile, 'c')
  assert.notEqual(selected, f.controller.activeWindowFor(other))
  assert.equal(f.controller.activeWindowFor(other).profile, 'c')
})

test('relative cursor resets after failed readiness and respects direct dot selection', async () => {
  const f = fixture(), a = f.windows[0], order = ['a', 'b', 'c']
  f.waits.set('b', Promise.reject(new Error('renderer failed')))
  await assert.rejects(f.controller.switchAdjacent(a, order, 1), /renderer failed/)
  f.waits.delete('b')
  await f.controller.switchAdjacent(a, order, 1)
  assert.equal(f.controller.activeWindowFor(a).profile, 'b')
  await f.controller.switchTo(f.controller.activeWindowFor(a), 'a')
  let release!: () => void
  f.waits.set('c', new Promise(resolve => { release = resolve }))
  const pending = assert.rejects(f.controller.switchTo(a, 'c'), /cancelled/)
  await f.controller.switchAdjacent(a, order, 1)
  release(); await pending
  assert.equal(f.controller.activeWindowFor(a), a)
})

test('relative switching ignores missing, duplicate, private, closed and one-Space targets', async () => {
  const f = fixture(), a = f.windows[0]
  for (const order of [[], ['missing'], ['a'], ['a', 'a', 'missing']]) {
    await f.controller.switchAdjacent(a, order, 1)
  }
  await f.controller.switchAdjacent(new Window(9, 'incognito'), ['a', 'b'], 1)
  const closed = new Window(10, 'a'); closed.destroyed = true
  await f.controller.switchAdjacent(closed, ['a', 'b'], 1)
  assert.equal(f.windows.length, 1)
  assert.deepEqual(f.presentations, [])
  await f.controller.switchAdjacent(a, ['a', 'missing', 'b'], 1)
  assert.equal(f.controller.activeWindowFor(a).profile, 'b')
})

function collectionFixture(prewarm = false, beginOperation?: BeginSpaceOperation) {
  const ids = ['a', 'b', 'c', 'd', 'e']
  const windows = [new Window(1, 'a')]
  const waits = new Map<string, Promise<void>>()
  const published: string[][] = []
  const readyCalls: string[] = []
  const idle = new Set<() => void>()
  const create = (id: string) => {
    const window = new Window(windows.length + 1, id)
    windows.push(window)
    return window
  }
  const controller = new ProfileSpacesController<Window>({
    beginOperation,
    spaceId: window => window.profile,
    hasSpace: id => ids.includes(id),
    create: () => { throw new Error('Selection must never construct a cold runtime') },
    ready: window => { readyCalls.push(window.profile); return waits.get(window.profile) ?? Promise.resolve() },
    present: async () => {},
    selected: () => {},
    collection: {
      ids: () => ids,
      create,
      discard: window => { window.destroyed = true },
      changed: () => published.push([...controller.readySpaceIds(windows[0])]),
      ...(prewarm ? { schedule: (work: () => void) => { idle.add(work); return () => { idle.delete(work) } } } : {}),
    },
  })
  const runIdle = async () => {
    for (const work of [...idle]) { idle.delete(work); work() }
    await nextTurn()
  }
  return { controller, windows, waits, ids, published, readyCalls, runIdle }
}

const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve))

test('a page that has not started its browser shell defers the collection instead of failing it', async () => {
  const outcomes: string[] = []
  const beginOperation: BeginSpaceOperation = operation => ({
    finish: outcome => { outcomes.push(`${operation}:${outcome}`) },
  })
  const f = collectionFixture(false, beginOperation), source = f.windows[0]
  // The sign-in screen comes before the browser shell, so readiness is deferred.
  f.waits.set('a', Promise.reject(new ProfileSpaceReadinessDeferredError()))
  await assert.rejects(f.controller.prepareAllSpaces(source), ProfileSpaceReadinessDeferredError)
  assert.deepEqual(outcomes, ['prepare-collection:deferred'])
  assert.equal(f.controller.readySpaceIds(source).has('a'), false)
  // The page attaches after sign-in and the host prepares the collection again.
  f.waits.delete('a')
  await f.controller.prepareAllSpaces(source)
  assert.deepEqual(outcomes, ['prepare-collection:deferred', 'prepare-collection:succeeded'])
  assert.deepEqual(new Set(f.controller.readySpaceIds(source)), new Set(f.ids))
})

test('first-show preparation is bounded, coalesced and waits for every native page', async () => {
  const f = collectionFixture(), source = f.windows[0]
  while (f.ids.length < SPACE_PREPARATION_CONCURRENCY + 2) f.ids.push(`extra-${f.ids.length}`)
  const release = new Map<string, () => void>()
  for (const id of f.ids) f.waits.set(id, new Promise<void>(resolve => { release.set(id, resolve) }))
  const first = f.controller.prepareAllSpaces(source)
  assert.equal(f.controller.prepareAllSpaces(source), first)
  let done = false
  void first.then(() => { done = true })
  await nextTurn()
  assert.equal(f.windows.length, SPACE_PREPARATION_CONCURRENCY)
  assert.equal(done, false)
  release.get('a')!(); await nextTurn()
  assert.equal(f.windows.length, SPACE_PREPARATION_CONCURRENCY + 1)
  assert.deepEqual(f.published, [], 'no all-window projection per native completion')
  release.get('b')!(); await nextTurn()
  assert.equal(f.windows.length, f.ids.length)
  for (const [id, finish] of release) if (id !== 'c') finish()
  await nextTurn()
  assert.equal(done, false, 'even a nonadjacent pending native page gates first show')
  release.get('c')!(); await first
  assert.deepEqual(new Set(f.controller.readySpaceIds(source)), new Set(f.ids))
  assert.equal(f.published.length, 1)
  assert.equal(f.controller.activeWindowFor(source), source)
})

test('large catalogs prepare once and every subsequent selection reuses an existing runtime', async () => {
  const f = collectionFixture(), source = f.windows[0]
  f.ids.push(...Array.from({ length: 100 }, (_, i) => `space-${i}`))
  await f.controller.prepareAllSpaces(source)
  assert.equal(f.windows.length, f.ids.length)
  assert.equal(f.readyCalls.length, f.ids.length)
  assert.equal(f.published.length, 1)
  await f.controller.prepareAllSpaces(source)
  assert.equal(f.readyCalls.length, f.ids.length, 'warm catalog refresh skips ready pages')
  assert.equal(f.published.length, 1, 'no redundant catalog-wide projection')
  for (const id of f.ids) assert.equal((await f.controller.switchTo(f.controller.activeWindowFor(source), id)).created, false)
  assert.equal(f.windows.length, f.ids.length)
})

test('catalog additions join the pending barrier and a failed page can be retried alone', async () => {
  const f = collectionFixture(), source = f.windows[0]
  let release!: () => void
  f.waits.set('b', new Promise<void>(resolve => { release = resolve }))
  const initial = f.controller.prepareAllSpaces(source)
  await nextTurn()
  f.ids.push('f')
  release(); await initial
  assert(f.controller.readySpaceIds(source).has('f'))
  f.ids.push('g')
  f.waits.set('g', Promise.reject(new Error('native failure')))
  await assert.rejects(f.controller.prepareAllSpaces(source), /Could not prepare Spaces: g/)
  const calls = f.readyCalls.length
  f.waits.delete('g')
  await f.controller.prepareAllSpaces(source)
  assert.equal(f.readyCalls.length, calls + 1)
  assert.equal(f.windows.length, f.ids.length)
})

test('discarding a stalled creation releases the catalog barrier without waiting for its obsolete callback', async () => {
  const f = collectionFixture(), source = f.windows[0]
  let release!: () => void
  f.waits.set('b', new Promise<void>(resolve => { release = resolve }))
  const initial = f.controller.prepareAllSpaces(source)
  const rejected = assert.rejects(initial, /cancelled/)
  await nextTurn()
  assert(f.controller.discardUnclaimedSpace('b'))
  f.ids.splice(f.ids.indexOf('b'), 1)
  await rejected
  await f.controller.prepareAllSpaces(source)
  release(); await nextTurn()
  assert.deepEqual(new Set(f.controller.readySpaceIds(source)), new Set(f.ids))
})

test('closing during catalog preparation stops queued construction and settles the barrier', async () => {
  const f = collectionFixture(), source = f.windows[0]
  while (f.ids.length < SPACE_PREPARATION_CONCURRENCY + 2) f.ids.push(`extra-${f.ids.length}`)
  for (const id of f.ids) f.waits.set(id, new Promise(() => {}))
  const initial = f.controller.prepareAllSpaces(source)
  const rejected = assert.rejects(initial, /cancelled/)
  await nextTurn()
  source.destroyed = true
  f.controller.forget(source.id, { dissolve: true })
  await rejected
  assert.equal(f.windows.length, SPACE_PREPARATION_CONCURRENCY)
  assert(f.windows.slice(1).every(window => !window.destroyed))
})

test('persisted background work cannot be discarded as an unclaimed Space', async () => {
  const f = collectionFixture(), source = f.windows[0]
  const background = await f.controller.prepareSpace(source, 'b')
  f.controller.claim(background)
  assert.equal(f.controller.discardUnclaimedSpace('b'), false)
  assert.equal(f.controller.activeWindowFor(source), source)
  source.destroyed = true
  f.controller.forget(source.id, { dissolve: true })
  assert.equal(background.destroyed, false)
  assert.equal(f.controller.activeWindowFor(background), background)
})

test('surface dissolution never destroys unvisited collection runtimes with restored sessions', async () => {
  const f = collectionFixture(), source = f.windows[0]
  const background = await f.controller.prepareSpace(source, 'b')
  source.destroyed = true
  f.controller.forget(source.id, { dissolve: true })
  assert.equal(background.destroyed, false)
  assert.equal(f.controller.activeWindowFor(background), background)
})

test('a cancelled stalled Space does not block preparation of the next draft', async () => {
  const f = collectionFixture(), source = f.windows[0]
  await f.controller.prepareSurface(source)
  let finish!: () => void
  f.ids.push('cancelled')
  f.waits.set('cancelled', new Promise(resolve => { finish = resolve }))
  const old = f.controller.prepareSpace(source, 'cancelled')
  const rejected = assert.rejects(old, /cancelled/)
  await nextTurn()
  assert(f.controller.discardUnclaimedSpace('cancelled'))
  f.ids.splice(f.ids.indexOf('cancelled'), 1)
  f.ids.push('new-draft')
  await f.controller.prepareSpace(source, 'new-draft')
  assert(f.controller.readySpaceIds(source).has('new-draft'))
  assert(!f.controller.readySpaceIds(source).has('cancelled'))
  finish()
  await rejected
  assert(f.controller.readySpaceIds(source).has('new-draft'), 'obsolete completion preserves the new collection')
})

test('selected-page preparation remains independent of full-catalog startup', async () => {
  const f = collectionFixture(), source = f.windows[0]
  f.ids.push(...Array.from({ length: 100 }, (_, index) => `cold-${index}`))
  let finish!: () => void
  f.waits.set('e', new Promise(resolve => { finish = resolve }))
  const preparing = f.controller.prepareSurface(source)
  await nextTurn()
  assert.deepEqual(f.windows.map(window => window.profile), ['a'])
  assert.deepEqual([...f.controller.readySpaceIds(source)], ['a'])
  assert.deepEqual(f.published, [['a']])
  finish(); await preparing
  for (const id of ['e', 'b', 'd', 'a']) {
    const result = await f.controller.switchTo(f.controller.activeWindowFor(source), id)
    assert.equal(result.created, id !== 'a')
  }
  assert.equal(f.windows.length, 4, 'only explicitly selected runtimes are constructed')
})

test('same-Space preparation coalesces without constructing newly added catalog entries', async () => {
  const f = collectionFixture(), source = f.windows[0]
  let finish!: () => void
  f.waits.set('b', new Promise(resolve => { finish = resolve }))
  const first = f.controller.prepareSpace(source, 'b')
  const second = f.controller.prepareSpace(source, 'b')
  await nextTurn()
  f.ids.push('f')
  finish(); await Promise.all([first, second])
  assert.deepEqual(f.windows.map(window => window.profile), ['a', 'b'])
  assert.deepEqual(f.published, [['b']], 'publish the prepared page once')
})

test('failed additions never enter the published collection and can be retried', async () => {
  const f = collectionFixture(), source = f.windows[0]
  await f.controller.prepareSurface(source)
  const original = [...f.controller.readySpaceIds(source)]
  f.ids.push('f')
  f.waits.set('f', Promise.reject(new Error('native page failed')))
  await assert.rejects(f.controller.prepareSpace(source, 'f'), /native page failed/)
  assert.deepEqual([...f.controller.readySpaceIds(source)], original)
  f.waits.delete('f')
  await f.controller.prepareSpace(source, 'f')
  assert.deepEqual([...f.controller.readySpaceIds(source)], ['a', 'f'])
  assert.equal(f.windows.length, 2, 'retry does not duplicate the owned runtime')
})

test('a closed native runtime is removed from publication and reconstructed before republishing', async () => {
  const f = collectionFixture(), source = f.windows[0]
  await f.controller.prepareSurface(source)
  const closed = await f.controller.prepareSpace(source, 'd')
  closed.destroyed = true
  f.controller.forget(closed.id)
  assert(!f.controller.readySpaceIds(source).has(closed.profile))
  await f.controller.prepareSpace(source, 'd')
  assert.deepEqual([...f.controller.readySpaceIds(source)], ['a', 'd'])
  assert.equal(f.windows.length, 3)
})

test('native detach revokes publication and stale readiness cannot republish that page', async () => {
  const f = collectionFixture(), source = f.windows[0]
  await f.controller.prepareSurface(source)
  const b = await f.controller.prepareSpace(source, 'b')
  let oldReady!: () => void, newReady!: () => void
  f.waits.set('b', new Promise(resolve => { oldReady = resolve }))
  const preparing = f.controller.prepareSpace(source, 'b')
  await nextTurn()
  f.waits.set('b', new Promise(resolve => { newReady = resolve }))
  f.controller.invalidatePage(b)
  assert(!f.controller.readySpaceIds(source).has('b'))
  oldReady(); await nextTurn()
  assert(!f.controller.readySpaceIds(source).has('b'), 'old preparation cannot publish a detached page')
  newReady(); await preparing
  assert(f.controller.readySpaceIds(source).has('b'))
})

test('cold selection prepares its own runtime without waiting for unrelated preparation', async () => {
  const f = collectionFixture(), source = f.windows[0]
  await f.controller.prepareSurface(source)
  f.ids.push('f')
  let finish!: () => void
  f.waits.set('f', new Promise(resolve => { finish = resolve }))
  const preparing = f.controller.prepareSpace(source, 'f')
  await nextTurn()
  assert.equal((await f.controller.switchTo(source, 'c')).created, true)
  finish(); await preparing
  assert.equal((await f.controller.switchTo(f.controller.activeWindowFor(source), 'f')).created, false)
})

test('background preparation is bounded to adjacent Spaces, not the complete catalog', async () => {
  const f = collectionFixture(true), source = f.windows[0]
  f.ids.push(...Array.from({ length: 100 }, (_, index) => `cold-${index}`))
  await f.controller.prepareSurface(source)
  assert.equal(f.windows.length, 1, 'no speculative allocation on startup call stack')
  await f.runIdle()
  assert.deepEqual(f.windows.map(window => window.profile), ['a', 'b'])
  const b = await f.controller.switchTo(source, 'b')
  await f.runIdle()
  assert.deepEqual(f.windows.map(window => window.profile), ['a', 'b', 'c'])
  await f.controller.switchTo(b.window, 'e')
  await f.runIdle()
  assert.deepEqual(f.windows.map(window => window.profile), ['a', 'b', 'c', 'e', 'd', 'cold-0'])
  assert(f.windows.every(window => !window.destroyed), 'restored/background work is not disposable')
})

test('a failed background preparation cannot block a foreground selection', async () => {
  const f = collectionFixture(true), source = f.windows[0]
  let fail!: (error: Error) => void
  f.waits.set('b', new Promise((_, reject) => { fail = reject }))
  await f.controller.prepareSurface(source)
  await f.runIdle()
  fail(new Error('fixture neighbour failure'))
  await nextTurn()
  assert.deepEqual(new Set(f.controller.readySpaceIds(source)), new Set(['a']))
  const target = await f.controller.switchTo(source, 'd')
  assert.equal(target.window.profile, 'd')
  f.waits.delete('b')
  assert.equal((await f.controller.switchTo(target.window, 'b')).created, false)
})

test('tab transfer retains a prewarmed Space without selecting it or stealing another surface', async () => {
  const f = fixture(true), source = f.windows[0]
  f.controller.schedulePrewarm(source)
  await f.runIdle()
  const target = await f.controller.prepareTransferTarget(source, 'b')
  assert.equal(f.controller.sharesSurface(source, target), true)
  assert.equal(f.controller.sharesSurface(source, source), true)
  assert.equal(target, f.windows[1])
  assert.equal(target.visible, false)
  assert.equal(f.controller.activeWindowFor(source), source)
  assert.deepEqual(f.presentations, [])
  assert.deepEqual(f.selected, [])
  assert.deepEqual(f.claimed, [target.id])
  assert.equal(f.controller.discardUnclaimedSpace('b'), false)
  const otherSource = new Window(100, 'a')
  const otherTarget = await f.controller.prepareTransferTarget(otherSource, 'b')
  assert.equal(f.controller.sharesSurface(source, otherTarget), false)
  assert.equal(f.controller.sharesSurface(otherSource, otherTarget), true)
  assert.notEqual(otherTarget, target)
  await assert.rejects(f.controller.prepareTransferTarget(source, 'a'))
  await assert.rejects(f.controller.prepareTransferTarget(source, 'deleted'))
})

test('deleting a Space while a transfer target becomes ready rejects the move', async () => {
  const f = fixture(), source = f.windows[0]
  let finish!: () => void
  f.waits.set('b', new Promise<void>(resolve => { finish = resolve }))
  const pending = f.controller.prepareTransferTarget(source, 'b')
  f.profiles.delete('b')
  finish()
  await assert.rejects(pending)
  assert.deepEqual(f.presentations, [])
  assert.deepEqual(f.selected, [])
  assert.equal(source.destroyed, false)
})


test('lifecycle diagnostics distinguish superseded switches, presentation failures and transfer readiness', async () => {
  const events: Array<{ operation: string; outcome: string; attributes?: SpaceOperationAttributes }> = []
  const begin: BeginSpaceOperation = operation => ({ finish: (outcome, attributes) => { events.push({ operation, outcome, attributes }) } })
  const f = fixture(false, ['a', 'b', 'c'], begin), source = f.windows[0]
  let release!: () => void
  f.waits.set('b', new Promise(resolve => { release = resolve }))
  const obsolete = f.controller.switchTo(source, 'b')
  const rejected = assert.rejects(obsolete, { name: 'ProfileSpaceSwitchCancelledError' })
  await f.controller.switchTo(source, 'c')
  release()
  await rejected
  assert.deepEqual(events.map(event => event.outcome), ['succeeded', 'cancelled'])
  const active = f.windows.find(window => window.profile === 'c')!
  f.fail()
  await assert.rejects(f.controller.switchTo(active, 'a'), /presentation failed/)
  assert.equal(events.at(-1)?.outcome, 'failed')
  const destination = await f.controller.prepareTransferTarget(active, 'a')
  assert.equal(events.at(-1)?.operation, 'prepare-transfer')
  assert.equal(events.at(-1)?.outcome, 'succeeded')
  assert.equal(events.at(-1)?.attributes?.targetWindowId, destination.id)
})


test('coalesced collection preparation emits one timed operation and reports native readiness failures', async () => {
  const events: Array<{ operation: string; outcome: string; attributes?: SpaceOperationAttributes }> = []
  let starts = 0
  const begin: BeginSpaceOperation = operation => {
    starts++
    return { finish: (outcome, attributes) => { events.push({ operation, outcome, attributes }) } }
  }
  const f = collectionFixture(false, begin), source = f.windows[0]
  await Promise.all([f.controller.prepareAllSpaces(source), f.controller.prepareAllSpaces(source)])
  assert.equal(starts, 1)
  assert.equal(events[0].attributes?.spaceCount, 5)
  f.controller.invalidatePage(f.windows.find(window => window.profile === 'b')!)
  f.waits.set('b', Promise.reject(new Error('native readiness failed')))
  await assert.rejects(f.controller.prepareAllSpaces(source), (error: AggregateError) => error.errors[0].message === 'native readiness failed')
  assert.deepEqual(events.map(event => event.outcome), ['succeeded', 'failed'])
})

for (const operation of ['switch', 'prepare-transfer', 'prepare-collection'] as const) {
  test(`${operation} reports a target closed during readiness as cancellation`, async () => {
    const events: Array<{ operation: string; outcome: string }> = []
    const begin: BeginSpaceOperation = operation => ({ finish: outcome => { events.push({ operation, outcome }) } })
    const f = operation === 'prepare-collection' ? collectionFixture(false, begin) : fixture(false, ['a', 'b'], begin)
    let rejectReady!: (error: Error) => void
    f.waits.set('b', new Promise<void>((_resolve, reject) => { rejectReady = reject }))
    const source = f.windows[0]
    const pending = operation === 'switch' ? f.controller.switchTo(source, 'b')
      : operation === 'prepare-transfer' ? f.controller.prepareTransferTarget(source, 'b')
        : f.controller.prepareAllSpaces(source)
    const rejected = assert.rejects(pending, { name: 'ProfileSpaceSwitchCancelledError' })
    await new Promise(resolve => setImmediate(resolve))
    f.windows.find(window => window.profile === 'b')!.destroyed = true
    rejectReady(new Error('Space was closed before it was ready.'))
    await rejected
    assert.deepEqual(events, [{ operation, outcome: 'cancelled' }])
  })
}

test('readiness failures in a live target preserve the error and failed outcome', async () => {
  const outcomes: Array<{ outcome: string; failureReason?: string }> = []
  const f = fixture(false, ['a', 'b'], () => ({ finish: (outcome, attrs) => { outcomes.push({ outcome, failureReason: attrs?.failureReason }) } }))
  const failure = new Error('native attachment failed')
  f.waits.set('b', Promise.reject(failure))
  await assert.rejects(f.controller.switchTo(f.windows[0], 'b'), error => error === failure)
  assert.deepEqual(outcomes, [{ outcome: 'failed', failureReason: 'readiness-failed' }])
})

test('index switching prepares cold catalog entries and a destroyed source reports cancellation', async () => {
  const events: Array<{ operation: string; outcome: string; failureReason?: string }> = []
  const f = collectionFixture(false, (operation) => ({
    finish: (outcome, attrs) => { events.push({ operation, outcome, failureReason: attrs?.failureReason }) },
  }))
  const source = f.windows[0]

  await f.controller.switchToIndex(source, ['a', 'b'], 1)
  assert.equal(f.controller.activeWindowFor(source).profile, 'b')
  assert.deepEqual(events, [{ operation: 'switch', outcome: 'succeeded', failureReason: undefined }])

  // A destroyed source window reports cancellation rather than a Space failure.
  events.length = 0
  source.destroyed = true
  await assert.rejects(f.controller.switchTo(source, 'b'), ProfileSpaceSwitchCancelledError)
  assert.deepEqual(events, [{ operation: 'switch', outcome: 'cancelled', failureReason: undefined }])
})
