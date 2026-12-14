import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { StableProfileSpacePresentation } from '../../src/main/features/profiles/window-manager/stable-profile-space-presentation'
import { retainWindowSessionsDuringClose } from '../../src/main/windows/window-close-session-retention'
import { registerWindowCloseDeferral } from '../../src/main/windows/window-close-deferral'

test('same-window profiles default on only for macOS and respect explicit opt-out', () => {
  const source = readFileSync(new URL('../../src/main/features/profiles/window-manager/profile-space-presentation.ts', import.meta.url), 'utf8')
  const executable = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  for (const [platform, flag, enabled] of [
    ['darwin', undefined, true], ['darwin', '1', true], ['darwin', '0', false],
    ['linux', undefined, false], ['win32', '1', false],
  ] as const) {
    const exports = {} as { stableProfileWindowEnabled: boolean }
    vm.runInNewContext(executable, { exports, require: () => ({}),
      process: { platform, env: flag === undefined ? {} : { RADIUS_SPACES_STABLE_HOST: flag } },
    })
    assert.equal(exports.stableProfileWindowEnabled, enabled, `${platform}/${flag}`)
  }
})

test('app quit/update restart bypass custom surface close coordination', async () => {
  const source = readFileSync(new URL('../../src/main/features/profiles/window-manager/profile-space-presentation.ts', import.meta.url), 'utf8')
  const executable = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const closed: number[] = []
  const dependencies = {
    '../../../lib/keybindings/split-pane-shortcut-scope': { refreshSplitPaneShortcutScope: () => {} },
    '../../../windows/window-close-session-retention': { retainWindowSessionsDuringClose },
    '../../../windows/window-close-deferral': { registerWindowCloseDeferral },
    './stable-profile-space-presentation': { StableProfileSpacePresentation },
    './request-profile-window-close': { requestProfileWindowClose: async (window: { id: number }) => {
      closed.push(window.id); return false
    } },
  }
  const exports = {} as typeof import('../../src/main/features/profiles/window-manager/profile-space-presentation')
  vm.runInNewContext(executable, { exports,
    process: { platform: 'darwin', env: { RADIUS_SPACES_STABLE_HOST: '1' } },
    require: (name: keyof typeof dependencies) => {
      assert(name in dependencies); return dependencies[name]
    },
  })
  const makeWindow = (id: number) => Object.assign(new EventEmitter(), {
    id, isDestroyed: () => false,
    setBrowserWindowPresentationHost: () => true,
    presentBrowserViewportSource: () => true,
  }) as unknown as Electron.BrowserWindow
  const host = makeWindow(1), member = makeWindow(2)
  exports.configureProfileSpacePresentation({ present: () => true, focus: () => {} }, {
    cancelSwitches: () => {}, ready: async () => {}, selected: () => {}, rehost: () => {},
    hide: () => {}, show: () => {},
    reportError: assert.fail,
  })
  exports.attachProfileSpacePresentation(host, member)
  let quitting = true
  exports.installProfileSurfaceCloseHandler(host, () => !quitting, () => quitting, assert.fail)
  const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
  host.emit('close', event)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(event.defaultPrevented, false)
  assert.deepEqual(closed, [])
  quitting = false
  host.emit('close', event)
  assert.equal(event.defaultPrevented, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(closed, [2])
})

test('live NUX handoff fixture passes ordinary-close intent without invoking its error callback', async () => {
  const source = readFileSync(new URL('../../src/main/features/profiles/window-manager/profile-space-presentation.ts', import.meta.url), 'utf8')
  const tree = ts.createSourceFile('presentation.ts', source, ts.ScriptTarget.Latest, true)
  const handler = tree.statements.find(node => ts.isFunctionDeclaration(node)
    && node.name?.text === 'installProfileSurfaceCloseHandler')
  assert(handler)
  const fixtureSource = readFileSync(new URL('./fixtures/nux-password-setup/browser-handoff.cjs', import.meta.url), 'utf8')
  const fixtureTree = ts.createSourceFile('fixture.cjs', fixtureSource, ts.ScriptTarget.Latest, true)
  const calls: ts.CallExpression[] = []
  function collect(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'installProfileSurfaceCloseHandler') calls.push(node)
    ts.forEachChild(node, collect)
  }
  collect(fixtureTree)
  assert.equal(calls.length, 1)
  let closes = 0
  const context = vm.createContext({
    presentation: { isUncoordinatedBackingClose: () => false, isNeutralHost: () => true, interceptClose: () => true, members: () => [],
      close: async () => { closes++; return false } },
    retainWindowSessionsDuringClose: () => assert.fail('The live fixture uses an ordinary close, not quit'),
    registerWindowCloseDeferral() {},
  })
  vm.runInContext(ts.transpileModule(handler.getText(tree).replace(/^export /, ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context)
  const host = new EventEmitter()
  vm.runInNewContext(calls[0].getText(fixtureTree), {
    host, presentation: { installProfileSurfaceCloseHandler: context.installProfileSurfaceCloseHandler },
  })
  const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
  assert.doesNotThrow(() => host.emit('close', event))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(event.defaultPrevented, true)
  assert.equal(closes, 1)
})

for (const active of [false, true]) {
  test(`closing an exposed backing window preserves its tabs (active=${active})`, async () => {
    const source = readFileSync(new URL('../../src/main/features/profiles/window-manager/profile-space-presentation.ts', import.meta.url), 'utf8')
    const executable = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
    const exports = {} as typeof import('../../src/main/features/profiles/window-manager/profile-space-presentation')
    const hidden: number[] = [], shown: number[] = [], closed: number[] = [], prepared: number[] = []
    let preparationsReleased = 0
    const closeEvent = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true } })
    const dependencies = {
      '../../../lib/keybindings/split-pane-shortcut-scope': { refreshSplitPaneShortcutScope: () => {} },
      '../../../windows/window-close-session-retention': { retainWindowSessionsDuringClose },
      '../../../windows/window-close-deferral': { registerWindowCloseDeferral },
      './stable-profile-space-presentation': { StableProfileSpacePresentation },
      './request-profile-window-close': { requestProfileWindowClose: async (window: Electron.BrowserWindow) => {
        const event = closeEvent()
        window.emit('close', event)
        if (event.defaultPrevented) return false
        closed.push(window.id)
        exports.forgetProfileSpacePresentation(window.id)
        return true
      } },
    }
    vm.runInNewContext(executable, { exports, process: { platform: 'darwin', env: {} },
      require: (name: keyof typeof dependencies) => dependencies[name],
    })
    let backingVisible = true
    const make = (id: number) => Object.assign(new EventEmitter(), {
      id, isDestroyed: () => false, setBrowserWindowPresentationHost: () => true,
      isVisible: () => backingVisible,
      presentBrowserViewportSource: () => true, getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
      prepareBrowserWindowPresentation: async (target: Electron.BrowserWindow) => { prepared.push(target.id); return true },
      cancelBrowserWindowPresentationPreparation: () => { preparationsReleased++ },
    }) as unknown as Electron.BrowserWindow
    const host = make(100), a = make(1), b = make(2)
    exports.configureProfileSpacePresentation({ present: () => true, focus: () => {} }, {
      cancelSwitches: () => {}, ready: async () => {}, selected: () => {}, rehost: () => {},
      hide: window => { hidden.push(window.id) }, show: window => { shown.push(window.id) }, reportError: assert.fail,
    })
    exports.createProfileSpaceSurface(host, a)
    exports.attachProfileSpacePresentation(a, b)
    if (active) exports.presentProfileSpace(a, b)
    let quitting = false
    exports.installProfileSurfaceCloseHandler(b, () => true, () => quitting, assert.fail)
    const event = closeEvent()
    b.emit('close', event)
    assert.equal(event.defaultPrevented, true, 'A backing-window X is not a request to delete a Space')
    assert.deepEqual(closed, [])
    assert.deepEqual(hidden, [b.id])
    assert.deepEqual(shown, [host.id])
    assert.equal(exports.activeProfileSpaceWindow(host), active ? b : a)
    backingVisible = false
    const hiddenClose = closeEvent()
    b.emit('close', hiddenClose)
    assert.equal(hiddenClose.defaultPrevented, false, 'Hidden internal cleanup must keep working')
    backingVisible = true
    // Quit and explicit Delete Space must still reach the native unload path.
    quitting = true
    const quit = closeEvent()
    b.emit('close', quit)
    assert.equal(quit.defaultPrevented, false)
    quitting = false
    assert.equal(await exports.closeProfileSpaceMember(b), true)
    assert.deepEqual(closed, [b.id])
    assert.deepEqual(prepared, active ? [a.id] : [], 'Only active-member deletion prepares a replacement')
    assert.equal(preparationsReleased, active ? 1 : 0)
  })
}

test('a Space window shown while its host presents it is hidden again and reported', () => {
  const source = readFileSync(new URL('../../src/main/features/profiles/window-manager/profile-space-presentation.ts', import.meta.url), 'utf8')
  const executable = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const exports = {} as typeof import('../../src/main/features/profiles/window-manager/profile-space-presentation')
  const dependencies = {
    '../../../windows/window-close-session-retention': { retainWindowSessionsDuringClose },
    '../../../windows/window-close-deferral': { registerWindowCloseDeferral },
    './stable-profile-space-presentation': { StableProfileSpacePresentation },
    './request-profile-window-close': { requestProfileWindowClose: async () => true },
    '../../../lib/keybindings/split-pane-shortcut-scope': { refreshSplitPaneShortcutScope: () => {} },
  }
  vm.runInNewContext(executable, { exports, process: { pid: 123, platform: 'darwin', env: {} },
    require: (name: keyof typeof dependencies) => { assert(name in dependencies); return dependencies[name] },
  })
  const calls: string[] = []
  const make = (id: number, state: { visible?: boolean; focused?: boolean } = {}) => Object.assign(new EventEmitter(), {
    id, isDestroyed: () => false, setBrowserWindowPresentationHost: () => true, presentBrowserViewportSource: () => true,
    webContents: { id: id + 1000, isDestroyed: () => false, getOSProcessId: () => id + 2000 },
    isVisible: () => Boolean(state.visible), isFocused: () => Boolean(state.focused),
    hide() { calls.push(`hide:${id}`) }, focus() { calls.push(`focus:${id}`) }, show() { calls.push(`show:${id}`) },
    state,
  }) as unknown as Electron.BrowserWindow & { state: { visible?: boolean; focused?: boolean } }
  const host = make(100, { visible: true }), a = make(1), b = make(2), loose = make(3)
  exports.configureProfileSpacePresentation({ present: () => true, focus: () => {} }, {
    cancelSwitches: () => {}, ready: async () => {}, selected: () => {}, rehost: () => {},
    hide: () => assert.fail('the host is never hidden'), show: () => assert.fail('the app is never activated'),
    reportError: assert.fail,
  })
  exports.createProfileSpaceSurface(host, a)
  exports.attachProfileSpacePresentation(a, b)
  const exposures: Array<Record<string, unknown>> = []
  for (const window of [host, a, b, loose]) {
    exports.installBackingWindowExposureGuard(window, exposure => { exposures.push({ ...exposure }) },
      error => assert.fail(String(error)))
  }

  // The host and a window with no surface are what the user is meant to see.
  host.emit('show')
  loose.emit('show')
  assert.deepEqual(calls, [])
  assert.equal(exposures.length, 0)

  // A background Space's empty window appears without taking the keyboard.
  b.emit('show')
  assert.deepEqual(calls, ['hide:2'], 'hidden again; the host keeps whatever focus it had')
  assert.deepEqual(exposures[0], { windowId: 2, hostWindowId: 100, activeSource: false, focused: false,
    visible: false, webContentsId: 1002, rendererPid: 2002, mainPid: 123,
    hostVisible: true, hostFocused: false, closing: false, msSincePresented: null })

  // The visible Space's own window appears and takes the keyboard with it.
  calls.length = 0
  a.state.focused = true
  a.emit('show')
  assert.deepEqual(calls, ['hide:1', 'focus:100'], 'the keyboard goes back to the window the user is using')
  assert.equal(exposures[1].activeSource, true)
  assert.equal(exposures[1].focused, true)
  assert.equal(exports.activeProfileSpaceWindow(host), a, 'the selected Space is never changed')

  // With the host itself hidden (a close in progress), nothing is brought forward.
  calls.length = 0
  host.state.visible = false
  a.emit('show')
  assert.deepEqual(calls, ['hide:1'])

  // Once the host is gone the Space window is an ordinary window again.
  calls.length = 0
  exports.forgetProfileSpacePresentation(host.id)
  a.emit('show')
  assert.deepEqual(calls, [])
  assert.equal(exposures.length, 3)
})

test('a failing reporter or hide does not escape the show event', () => {
  const source = readFileSync(new URL('../../src/main/features/profiles/window-manager/profile-space-presentation.ts', import.meta.url), 'utf8')
  const executable = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const exports = {} as typeof import('../../src/main/features/profiles/window-manager/profile-space-presentation')
  vm.runInNewContext(executable, { exports, process: { platform: 'darwin', env: {} },
    require: (name: string) => name === './stable-profile-space-presentation' ? { StableProfileSpacePresentation }
      : { requestProfileWindowClose: async () => true, retainWindowSessionsDuringClose, registerWindowCloseDeferral,
        refreshSplitPaneShortcutScope: () => {} },
  })
  const make = (id: number, hide: () => void) => Object.assign(new EventEmitter(), {
    id, isDestroyed: () => false, setBrowserWindowPresentationHost: () => true, presentBrowserViewportSource: () => true,
    webContents: { id: id + 1000, isDestroyed: () => false, getOSProcessId: () => id + 2000 },
    isVisible: () => true, isFocused: () => false, hide, focus() {},
  }) as unknown as Electron.BrowserWindow
  const host = make(100, () => {}), member = make(1, () => { throw new Error('hide failed') })
  exports.configureProfileSpacePresentation({ present: () => true, focus: () => {} }, {
    cancelSwitches: () => {}, ready: async () => {}, selected: () => {}, rehost: () => {},
    hide: () => {}, show: () => {}, reportError: assert.fail,
  })
  exports.createProfileSpaceSurface(host, member)
  const errors: unknown[] = []
  exports.installBackingWindowExposureGuard(member, () => { throw new Error('reporter failed') }, error => { errors.push(error) })
  assert.doesNotThrow(() => member.emit('show'))
  assert.equal(errors.length, 2)
})
