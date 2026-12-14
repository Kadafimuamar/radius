import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import type { BeginSpaceOperation } from '../../src/main/lib/observability/space-lifecycle'

const source = readFileSync(new URL('../../src/main/features/profiles/window-manager/profile-spaces.ts', import.meta.url), 'utf8')
const executable = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

test('Space selection is immediately readable before deferred persistence and stays scoped to user data', () => {
  let root = '/isolated/work', reads = 0
  const scheduled: Array<{ path: string; value: { version: number; activeSpaceId: string } }> = []
  const selections: string[] = []
  const exports = {} as {
    readLastActiveSpace(): string | undefined
    createProfileSpaces(deps: { selected(id: string): void }): { selected(id: string): void }
  }
  vm.runInNewContext(executable, { exports, console, require: (name: string) => {
    if (name === 'electron') return { app: { getPath: () => root } }
    if (name === 'node:path') return { join }
    if (name === 'node:fs') return { readFileSync: () => { reads++; return '{"version":2,"activeSpaceId":"saved"}' } }
    if (name.endsWith('/deferred-json-file')) return {
      scheduleJsonWrite: (path: string, value: { version: number; activeSpaceId: string }) => scheduled.push({ path, value }),
    }
    if (name === './profile-spaces-controller') return { ProfileSpacesController: class { constructor(host: object) { return host } } }
    return {}
  } })
  const host = exports.createProfileSpaces({ selected: id => selections.push(id) })
  assert.equal(exports.readLastActiveSpace(), 'saved')
  host.selected('research'); host.selected('personal')
  assert.equal(exports.readLastActiveSpace(), 'personal')
  assert.equal(reads, 1, 'selection reads must not hit the old on-disk value')
  assert.deepEqual(selections, ['research', 'personal'])
  assert.deepEqual(scheduled.map(item => [item.path, item.value.version, item.value.activeSpaceId]), [
    ['/isolated/work/browser-shell-spaces.json', 2, 'research'],
    ['/isolated/work/browser-shell-spaces.json', 2, 'personal'],
  ])
  root = '/isolated/other'
  assert.equal(exports.readLastActiveSpace(), 'saved', 'a different data root must not inherit the in-memory selection')
})

class Window extends EventEmitter {
  id = 1
  closed = false
  visible = false
  full = false
  simple = false
  maximized = false
  minimized = false
  failShow = false
  boundsChanges = 0
  bounds = { x: 40, y: 50, width: 900, height: 700 }
  transitions: string[] = []
  loaded = true
  webContents = Object.assign(new EventEmitter(), {
    isDestroyed: () => this.closed,
    getURL: () => this.loaded ? 'file:///owned/index.html' : '',
    isLoadingMainFrame: () => !this.loaded,
  })
  isDestroyed() { return this.closed }
  isVisible() { return this.visible }
  isFullScreen() { return this.full }
  isSimpleFullScreen() { return this.simple }
  isMaximized() { return this.maximized }
  isMinimized() { return this.minimized }
  getNormalBounds() { return { ...this.bounds } }
  setBounds(bounds: typeof this.bounds) { this.boundsChanges++; this.bounds = bounds }
  restore() { this.minimized = false }
  unmaximize() { this.maximized = false }
  maximize() { this.maximized = true }
  setSimpleFullScreen(value: boolean) { this.simple = value }
  setFullScreen(value: boolean) {
    this.transitions.push(value ? 'enter' : 'leave')
    queueMicrotask(() => { this.full = value; this.emit(value ? 'enter-full-screen' : 'leave-full-screen') })
  }
  hide() { this.visible = false }
}

class NativeShellNotRequestedError extends Error {}
class NativeShellAttachTimeoutError extends Error {
  constructor(readonly attachRequests: number, readonly lastRefusal?: string) { super('The Space sidebar did not finish opening. Try again.') }
}
class ProfileSpaceReadinessDeferredError extends Error {
  constructor(options?: ErrorOptions) { super('The Space page has not started yet.', options) }
}

function adapter() {
  const exports = {} as {
    createProfileSpaces: (deps: { beginOperation: BeginSpaceOperation; ready(window: Window): Promise<void>; documentIndependent?(window: Window): boolean }) => { ready(window: Window): Promise<void> }
    waitForSpaceWindow: (window: Window) => Promise<void>
    presentSpaceWindow: (source: Window, target: Window, prepare?: (source: Window, target: Window) => void) => Promise<void>
  }
  vm.runInNewContext(executable, { exports, setTimeout, clearTimeout, console,
    require: (name: string) => {
      if (name === './profile-spaces-controller') return { ProfileSpaceReadinessDeferredError,
        ProfileSpacesController: class { constructor(host: object) { return host } } }
      if (name.endsWith('/native-shell-readiness')) return { NativeShellAttachTimeoutError, NativeShellNotRequestedError }
      if (name.endsWith('/agent-window-mode')) return {
        showWindowRespectingActivationMode: (window: Window) => { if (!window.failShow) window.visible = true },
        testWindowsMustRemainHidden: () => false,
      }
      return {}
    },
  })
  return exports
}

test('Space presentation transfers bounds/maximization and retains both runtimes', async () => {
  const source = new Window(), target = new Window()
  source.visible = true; source.maximized = true; target.minimized = true
  await adapter().presentSpaceWindow(source, target)
  assert.equal(source.visible, false)
  assert.equal(target.visible, true)
  assert.equal(target.maximized, true)
  assert.equal(target.minimized, false)
  assert.deepEqual(target.bounds, source.bounds)
  assert.equal(source.closed || target.closed, false)
})

test('main-owned Space readiness waits for native chrome, never the blocked host document', async () => {
  const window = new Window(); window.loaded = false
  let release!: () => void, resolved = false
  const nativeReady = new Promise<void>(done => { release = done })
  const host = adapter().createProfileSpaces({
    beginOperation: () => ({ finish() {} }) as ReturnType<BeginSpaceOperation>,
    documentIndependent: owner => owner === window,
    ready: () => nativeReady,
  })
  const ready = host.ready(window).then(() => { resolved = true })
  await Promise.resolve()
  assert.equal(resolved, false, 'Native readiness must still gate presentation')
  assert.equal(window.webContents.listenerCount('did-finish-load'), 0)
  release(); await ready
  assert.equal(resolved, true)
  assert.equal(window.loaded, false)
})

test('Space animation is prepared at final bounds before visibility/focus handoff', async () => {
  const source = new Window(), target = new Window()
  source.visible = true
  source.bounds.width = 1200
  let prepared = false
  await adapter().presentSpaceWindow(source, target, (from, to) => {
    assert.equal(from, source); assert.equal(to, target)
    assert.equal(source.visible, true); assert.equal(target.visible, false)
    assert.deepEqual(target.bounds, source.bounds)
    prepared = true
  })
  assert.equal(prepared, true)
  assert.equal(target.visible, true)
  assert.equal(target.boundsChanges, 1)
})

test('warm Space handoff does not resize a window already at the destination bounds', async () => {
  const source = new Window(), target = new Window()
  source.visible = true
  await adapter().presentSpaceWindow(source, target)
  assert.equal(target.boundsChanges, 0)
  assert.equal(target.visible, true)
  assert.equal(source.visible, false)
})

test('legacy presentation releases deferred native tabs only at the visibility handoff', async () => {
  const source = new Window(), target = new Window()
  source.visible = true
  let activations = 0
  Object.assign(target, { activateBrowserTabSession() {
    assert.equal(this, target)
    assert.equal(source.visible, true)
    assert.equal(target.visible, false)
    activations++
    return true
  } })
  await adapter().waitForSpaceWindow(target)
  assert.equal(activations, 0, 'Readiness must not load an inactive Space')
  await adapter().presentSpaceWindow(source, target)
  assert.equal(activations, 1)
  assert(target.visible && !source.visible)
})

test('native activation failure retains the visible source instead of showing a blank target', async () => {
  const source = new Window(), target = new Window()
  source.visible = true
  Object.assign(target, { activateBrowserTabSession: () => false })
  await assert.rejects(adapter().presentSpaceWindow(source, target), /could not activate/)
  assert(source.visible && !target.visible)
  assert(!source.closed && !target.closed)
})

test('an unavailable animation never blocks the Space switch', async () => {
  const source = new Window(), target = new Window()
  source.visible = true
  await adapter().presentSpaceWindow(source, target, () => { throw new Error('Owned animation failure') })
  assert.equal(target.visible, true)
  assert.equal(source.visible, false)
})

test('fullscreen awaits both OS transitions and removes its listeners', async () => {
  const source = new Window(), target = new Window()
  source.visible = true; source.full = true
  await adapter().presentSpaceWindow(source, target)
  assert.deepEqual(source.transitions, ['leave'])
  assert.deepEqual(target.transitions, ['enter'])
  assert.equal(target.full && target.visible, true)
  for (const window of [source, target]) {
    for (const event of ['enter-full-screen', 'leave-full-screen', 'closed']) assert.equal(window.listenerCount(event), 0)
  }
})

test('presentation failure restores the source and fullscreen without closing either Space', async () => {
  const source = new Window(), target = new Window()
  source.visible = true; source.full = true; target.failShow = true
  await assert.rejects(adapter().presentSpaceWindow(source, target), /could not be shown/)
  assert.equal(source.full && source.visible, true)
  assert.equal(target.visible, false)
  assert.equal(source.closed || target.closed, false)
})

test('Space readiness resolves on document load and cleans listeners on load failure and closure', async () => {
  for (const finish of ['ready', 'load-failed', 'closed']) {
    const window = new Window(); window.loaded = false
    const ready = adapter().waitForSpaceWindow(window)
    const expected = finish === 'ready' ? ready : assert.rejects(ready)
    if (finish === 'ready') window.webContents.emit('did-finish-load')
    else if (finish === 'closed') window.emit('closed')
    else window.webContents.emit('did-fail-load', {}, -105, 'Owned load failure', '', true)
    await expected
    assert.equal(window.webContents.listenerCount('did-finish-load'), 0)
    assert.equal(window.listenerCount('closed'), 0)
    assert.equal(window.webContents.listenerCount('did-fail-load'), 0)
  }
})

test('a hidden retained Space becomes document-ready without receiving first paint', async () => {
  const window = new Window(); window.loaded = false
  let resolved = false
  const ready = adapter().waitForSpaceWindow(window)
  void ready.then(() => { resolved = true }, () => {})
  try {
    window.loaded = true
    window.webContents.emit('did-finish-load')
    await Promise.resolve()
    assert.equal(resolved, true, 'Hidden leased renderers do not emit ready-to-show before presentation')
    assert.equal(window.webContents.listenerCount('did-finish-load'), 0)
    assert.equal(window.webContents.listenerCount('did-fail-load'), 0)
    assert.equal(window.listenerCount('closed'), 0)
  } finally {
    window.emit('closed')
    await ready.catch(() => {})
  }
})


test('a page that never asked for its sidebar defers runtime readiness instead of failing it', async () => {
  const events: Array<{ outcome: string; stage?: string }> = []
  const beginOperation: BeginSpaceOperation = () => ({
    finish: (outcome, attributes) => { events.push({ outcome, stage: attributes?.stage }) },
  })
  // The sign-in screen comes before the browser shell mounts.
  const notRequested = new NativeShellNotRequestedError()
  const host = adapter().createProfileSpaces({ beginOperation, ready: async () => { throw notRequested } })
  await assert.rejects(host.ready(new Window()), error =>
    error instanceof ProfileSpaceReadinessDeferredError && error.cause === notRequested)
  assert.deepEqual(events, [{ outcome: 'deferred', stage: 'native-shell' }])
  // A window closed while waiting is still a cancellation.
  const closing = new Window()
  const closed = adapter().createProfileSpaces({ beginOperation,
    ready: async () => { closing.closed = true; throw notRequested } })
  await assert.rejects(closed.ready(closing), error => error === notRequested)
  assert.deepEqual(events.at(-1), { outcome: 'cancelled', stage: 'native-shell' })
})

test('a sidebar attach that never completed reports how often it was asked and the last refusal', async () => {
  const events: Array<Record<string, unknown>> = []
  const beginOperation: BeginSpaceOperation = () => ({
    finish: (outcome, attributes) => { events.push({ outcome, ...attributes }) },
  })
  const refused = new NativeShellAttachTimeoutError(3, 'initial-geometry-pending')
  await assert.rejects(adapter().createProfileSpaces({ beginOperation, ready: async () => { throw refused } }).ready(new Window()),
    error => error === refused)
  assert.deepEqual(events, [{ outcome: 'failed', stage: 'native-shell', attachRequests: 3, attachRefusal: 'initial-geometry-pending' }])
  // Asked, never refused and never attached: say so instead of leaving it blank.
  const silent = new NativeShellAttachTimeoutError(1)
  await assert.rejects(adapter().createProfileSpaces({ beginOperation, ready: async () => { throw silent } }).ready(new Window()))
  assert.deepEqual(events.at(-1), { outcome: 'failed', stage: 'native-shell', attachRequests: 1, attachRefusal: 'none' })
})

for (const stage of ['document', 'native-shell', 'complete', 'closed'] as const) {
  test(`runtime readiness diagnostics identify ${stage} without changing the rejection`, async () => {
    const events: Array<{ outcome: string; stage?: string }> = []
    const window = new Window()
    window.loaded = stage !== 'document'
    window.closed = stage === 'closed'
    const failure = new Error('native shell failed')
    const host = adapter().createProfileSpaces({
      beginOperation: operation => {
        assert.equal(operation, 'runtime-ready')
        return { finish: (outcome, attributes) => { events.push({ outcome, stage: attributes?.stage }) } }
      },
      ready: async () => { if (stage === 'native-shell') throw failure },
    })
    const pending = host.ready(window)
    if (stage === 'document') window.webContents.emit('did-fail-load', {}, -2, 'failed', 'https://private.test', true)
    if (stage === 'complete') await pending
    else if (stage === 'native-shell') await assert.rejects(pending, error => error === failure)
    else await assert.rejects(pending)
    assert.deepEqual(events, [{ outcome: stage === 'complete' ? 'succeeded' : stage === 'closed' ? 'cancelled' : 'failed',
      stage: stage === 'document' || stage === 'closed' ? 'document' : 'native-shell' }])
  })
}
