import assert from 'node:assert/strict'
import test from 'node:test'
import { BrowserSurfaceRegistry } from '../../src/main/features/profiles/window-manager/browser-surface-registry'
import { ProfileSpacesController } from '../../src/main/features/profiles/window-manager/profile-spaces-controller'
import { StableProfileSpacePresentation } from '../../src/main/features/profiles/window-manager/stable-profile-space-presentation'

class Window {
  destroyed = false
  presentations: number[] = []
  preparationCancels = 0
  prepare: (target: Window) => Promise<boolean> = async () => true
  constructor(readonly id: number, readonly space: string) {}
  isDestroyed() { return this.destroyed }
  setBrowserWindowPresentationHost() { return true }
  presentBrowserViewportSource(target: Window) { this.presentations.push(target.id); return !target.destroyed }
  prepareBrowserWindowPresentation(target: Window) { return this.prepare(target) }
  cancelBrowserWindowPresentationPreparation() { this.preparationCancels++ }
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

async function fixture() {
  const host = new Window(100, 'physical'), a = new Window(1, 'a')
  const windows = [a], selected: string[] = [], rehosted: number[] = [], focused: number[] = [], errors: unknown[] = []
  const registry = new BrowserSurfaceRegistry<Window>()
  let ready: (window: Window) => Promise<void> = async () => {}, rejectChrome = false
  let rehost: (window: Window) => void = () => {}
  const stable = new StableProfileSpacePresentation<Window>({
    present: () => true, focus: window => focused.push(window.id),
  }, {
    cancelSwitches: window => controller.cancelPending(window.id),
    ready: window => ready(window), requestClose: async () => false,
    hide() {}, show() {}, selected: (window, persistSelection) => { controller.activate(window, { persistSelection }) },
    rehost: window => {
      assert.equal(stable.active(host), window, 'native chrome reads the committed identity')
      if (rejectChrome) throw new Error('chrome unavailable')
      rehosted.push(window.id)
      rehost(window)
    },
    reportError: error => errors.push(error),
  }, registry)
  stable.createSurface(host, a)
  const controller = new ProfileSpacesController<Window>({
    spaceId: window => window.space, hasSpace: id => ['a', 'b', 'c'].includes(id),
    create: (id, source) => {
      const window = new Window(windows.length + 1, id)
      windows.push(window); stable.attach(source, window); return window
    },
    ready: async () => {}, preparePresentation: (from, to) => stable.prepare(from, to),
    present: async (from, to) => stable.present(from, to), selected: id => selected.push(id),
  }, registry)
  const b = (await controller.switchTo(a, 'b')).window
  const c = (await controller.switchTo(b, 'c')).window
  await controller.switchTo(c, 'a')
  host.presentations.length = 0; selected.length = 0; focused.length = 0
  host.preparationCancels = 0
  const close = (window: Window) => {
    window.destroyed = true
    const result = stable.closed(window.id)
    controller.forget(window.id, { activeWindow: result?.active, dissolve: result?.hostClosed,
      preserveSurface: result?.preserveSurface })
    return result
  }
  return { host, a, b, c, windows, stable, controller, selected, rehosted, focused, errors, close,
    setReady: (value: typeof ready) => { ready = value }, setRejectChrome: (value: boolean) => { rejectChrome = value },
    setRehost: (value: typeof rehost) => { rehost = value } }
}

test('unexpected active close waits for native preparation and retains all surviving mappings', async () => {
  const f = await fixture()
  let release!: (value: boolean) => void
  f.host.prepare = () => new Promise(resolve => { release = resolve })
  f.close(f.a); await tick()
  assert.deepEqual(f.host.presentations, [], 'never directly select an unprepared survivor')
  assert.deepEqual(f.selected, [])
  assert.equal(f.controller.retainedWindow(f.b, 'c'), f.c)
  release(true); await tick()
  assert.equal(f.stable.active(f.host), f.b)
  assert.equal(f.controller.activeWindowFor(f.c), f.b)
  assert.deepEqual(f.host.presentations, [f.b.id])
  assert.deepEqual(f.rehosted, [f.b.id])
  assert.deepEqual(f.focused, [f.b.id])
  assert.deepEqual(f.selected, ['b'])
  assert.equal(f.host.preparationCancels, 1)
  f.host.prepare = async () => true
  assert.equal((await f.controller.switchTo(f.b, 'c')).window, f.c)
  assert.equal(f.windows.length, 3, 'recovery must not recreate the surviving documents')
})

test('failed native recovery keeps the collection and can retry on explicit focus', async () => {
  const f = await fixture()
  f.host.prepare = async () => false
  f.close(f.a); await tick()
  assert.deepEqual(f.host.presentations, [])
  assert.deepEqual(f.selected, [])
  assert.equal(f.errors.length, 1)
  assert.equal(f.controller.retainedWindow(f.c, 'b'), f.b)
  f.host.prepare = async () => true
  f.stable.focusActive(f.host); await tick()
  assert.equal(f.stable.active(f.host), f.b)
  assert.deepEqual(f.selected, ['b'])
})

test('destroying a prepared survivor fences the old result and recovers another survivor', async () => {
  const f = await fixture()
  let releaseOld!: (value: boolean) => void
  f.host.prepare = target => target === f.b ? new Promise(resolve => { releaseOld = resolve }) : Promise.resolve(true)
  f.close(f.a); await tick()
  f.close(f.b); await tick()
  releaseOld(true); await tick()
  assert.equal(f.stable.active(f.host), f.c)
  assert.deepEqual(f.host.presentations, [f.c.id])
  assert.deepEqual(f.focused, [f.c.id])
  assert.deepEqual(f.selected, ['c'])
})

test('host teardown cancels recovery and a late readiness result cannot present or focus', async () => {
  const f = await fixture()
  let release!: () => void
  f.setReady(() => new Promise(resolve => { release = resolve }))
  f.close(f.a); await tick()
  f.host.destroyed = true; f.stable.closed(f.host.id)
  release(); await tick()
  assert.deepEqual(f.host.presentations, [])
  assert.deepEqual(f.selected, [])
  assert.deepEqual(f.focused, [])
  assert.equal(f.b.destroyed || f.c.destroyed, false)
})

test('post-commit chrome failure keeps native selection authoritative and explicit focus retries chrome', async () => {
  const f = await fixture()
  f.setRejectChrome(true)
  f.close(f.a); await tick()
  assert.equal(f.stable.active(f.host), f.b)
  assert.equal(f.controller.activeWindowFor(f.c), f.b)
  assert.deepEqual(f.selected, ['b'])
  assert.deepEqual(f.focused, [])
  assert.equal(f.errors.length, 1)
  f.setRejectChrome(false)
  f.stable.focusActive(f.host); await tick()
  assert.deepEqual(f.rehosted, [f.b.id])
  assert.deepEqual(f.focused, [f.b.id])
  assert.deepEqual(f.host.presentations, [f.b.id], 'chrome retry does not reselect native content')
  assert.deepEqual(f.selected, ['b'], 'chrome retry does not repeat persistence')
})

test('a newer reentrant committed selection cannot be overwritten by recovery persistence or focus', async () => {
  const f = await fixture()
  f.setRehost(window => {
    if (window !== f.b) return
    f.stable.present(f.b, f.c)
    f.controller.activate(f.c, { persistSelection: true })
  })
  f.close(f.a); await tick()
  assert.equal(f.stable.active(f.host), f.c)
  assert.deepEqual(f.selected, ['c'])
  assert.deepEqual(f.focused, [f.c.id])
  assert.deepEqual(f.host.presentations, [f.b.id, f.c.id])
  assert.equal(f.host.preparationCancels, 1)
})

test('surface close cancels recovery, and a veto starts a fresh request immune to the old result', async () => {
  const f = await fixture(), requests: Array<(value: boolean) => void> = []
  f.host.prepare = () => new Promise(resolve => { requests.push(resolve) })
  f.close(f.a); await tick()
  assert.equal(requests.length, 1)
  assert.equal(await f.stable.close(f.host), false)
  await tick()
  assert.equal(requests.length, 2)
  assert.equal(f.host.preparationCancels, 1)
  requests[0](true); await tick()
  assert.deepEqual(f.host.presentations, [])
  assert.equal(f.host.preparationCancels, 1, 'late old result cannot cancel replacement')
  requests[1](true); await tick()
  assert.deepEqual(f.host.presentations, [f.b.id])
  assert.deepEqual(f.selected, ['b'])
  assert.equal(f.host.preparationCancels, 2)
})

test('repeated focus coalesces recovery and failed product readiness can retry without losing peers', async () => {
  const f = await fixture()
  let reads = 0
  f.setReady(async () => { reads++; throw new Error('product not ready') })
  f.close(f.a)
  for (let i = 0; i < 100; i++) f.stable.focusActive(f.host)
  await tick()
  assert.equal(reads, 1)
  assert.equal(f.errors.length, 1)
  assert.equal(f.host.preparationCancels, 0, 'no native preparation was acquired')
  assert.equal(f.controller.retainedWindow(f.b, 'c'), f.c)
  f.setReady(async () => { reads++ })
  for (let i = 0; i < 100; i++) f.stable.focusActive(f.host)
  await tick()
  assert.equal(reads, 2)
  assert.deepEqual(f.selected, ['b'])
  assert.deepEqual(f.focused, [f.b.id])
})
