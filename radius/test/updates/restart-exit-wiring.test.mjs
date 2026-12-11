import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const source = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
const tree = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
const callbacks = {}
function visit(node) {
  if (ts.isNewExpression(node) && node.expression.getText(tree) === 'UpdateRestartExitGuard') {
    for (const property of node.arguments[0].properties) {
      if (property.name?.getText(tree) === 'verificationFailed') callbacks.verificationFailed = property.initializer
    }
  }
  if (ts.isCallExpression(node)) {
    const name = node.expression.getText(tree)
    if (name === 'setupBrowserShellAutoUpdater') {
      for (const property of node.arguments[0].properties) {
        if (property.name?.getText(tree) === 'beforeInstall') callbacks.prepare = property.initializer
        if (property.name?.getText(tree) === 'cancelInstall') callbacks.cancel = property.initializer
        if (property.name?.getText(tree) === 'closeWindowsBeforeInstall') callbacks.closeWindows = property.initializer
      }
    }
    if (name === 'app.on' && node.arguments[0]?.text === 'before-quit'
      && node.arguments[1]?.getText(tree).includes('updateRestartExitGuard')) callbacks.beforeQuit = node.arguments[1]
    if (name === 'nativeAutoUpdater.on' && node.arguments[0]?.text === 'before-quit-for-update') callbacks.handoff = node.arguments[1]
  }
  ts.forEachChild(node, visit)
}
visit(tree)

function fixture({ platform = 'darwin', packaged = true, restartPending = false, guarded = true, quitting = false, phase = 'idle' } = {}) {
  const calls = []
  const context = vm.createContext({
    saveWorkspaceBeforeUpdateRestart: async version => { calls.push(['save', version]) },
    answerOpenUnloadPrompts: () => { calls.push(['answer-open-prompts']); return 0 },
    isBrowserShellUpdateRestartPending: () => restartPending,
    updateRestartWindowCloseGuarded: guarded,
    appQuitRequested: quitting,
    process: { platform }, app: { isPackaged: packaged },
    console: { warn: () => calls.push(['verification-error']) },
    cancelBrowserShellUpdateRestart: () => calls.push(['cancel-sdk-attempt']),
    updateRestartExitGuard: { arm: async version => { calls.push(['arm', version]) },
      disarm: () => calls.push(['disarm']), beforeQuit: event => { event.preventDefault(); return true },
      noteNativeHandoff: () => calls.push(['handoff-intent']) },
    recordUpdateRestartReadiness: () => {}, clearUpdateRestartRestoreIntent: () => calls.push(['clear-intent']),
    appQuitLifecycle: { phase, beforeQuit: () => calls.push(['ordinary-quit']) },
    quitDiagnostics: { begin: () => {}, record: () => {} }, startupDebug: () => {},
    startupWindowLifecycleSnapshot: () => ({}),
    flushSessionsStorage: () => calls.push(['flush']), liveWindowSessions: () => [],
    updateRestartWindowClose: { closeAll: options => { calls.push(['close-all', options]); return Promise.resolve(true) } },
  })
  const functions = Object.fromEntries(Object.entries(callbacks).map(([key, callback]) => {
    const executable = ts.transpileModule(`(${callback.getText(tree)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText
    return [key, vm.runInContext(executable, context)]
  }))
  assert.deepEqual(Object.keys(functions).sort(), ['beforeQuit', 'cancel', 'closeWindows', 'handoff', 'prepare', 'verificationFailed'])
  return { ...functions, context, calls }
}

test('Restart to Update saves, then arms the exit proof, with no warning of its own', async () => {
  const f = fixture()
  assert.equal(await f.prepare('v2'), undefined, 'no explicit true: automatic restarts keep their activity recheck')
  assert.deepEqual(f.calls, [['save', 'v2'], ['arm', 'v2']], 'open questions stay open until the restart is final')
  f.handoff()
  assert.deepEqual(f.calls.at(-1), ['handoff-intent'])
  let prevented = false
  f.beforeQuit({ preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  f.cancel()
  assert.deepEqual(f.calls.slice(-2), [['disarm'], ['clear-intent']])
})

test('once the restart is final, open leave questions are answered before every window is destroyed', async () => {
  const f = fixture()
  assert.equal(await f.closeWindows(), true)
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls)), [['answer-open-prompts'], ['flush'], ['close-all', { force: true }]])
})

test('Restart to Update refuses while a Quit already owns the windows', async () => {
  const f = fixture({ quitting: true })
  assert.equal(await f.prepare('v2'), false)
  assert.deepEqual(f.calls, [], 'no save, no exit proof, no second close transaction')
})

test('a Quit already under way is never swallowed by a restart that started during its save', () => {
  const f = fixture({ restartPending: true, guarded: false, phase: 'voting' })
  f.context.updateRestartExitGuard.beforeQuit = () => false // not armed: the restart is still saving
  let prevented = false
  f.beforeQuit({ preventDefault() { prevented = true }, defaultPrevented: false })
  assert.equal(prevented, false)
  assert.deepEqual(f.calls.at(-1), ['ordinary-quit'])
})

test('a second quit while the restart is still saving is held, not run as an ordinary Quit', () => {
  const f = fixture({ restartPending: true, guarded: false })
  let prevented = false
  f.beforeQuit({ preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  assert.deepEqual(f.calls, [])
})

test('production verification timeout reports and cancels through SDK, without requesting quit', () => {
  const f = fixture()
  f.verificationFailed()
  assert.deepEqual(f.calls, [['verification-error'], ['cancel-sdk-attempt']])
})

for (const options of [{ platform: 'linux' }, { packaged: false }]) test(`ShipIt proof is packaged-macOS only: ${JSON.stringify(options)}`, async () => {
  const f = fixture(options)
  assert.equal(await f.prepare('v2'), undefined)
  assert.deepEqual(f.calls, [['save', 'v2']])
})

function sourceCallArgument(callee) {
  let found
  const find = node => {
    if (!found && ts.isCallExpression(node) && node.expression.getText(tree) === callee) found = node.arguments[0]
    ts.forEachChild(node, find)
  }
  find(tree)
  assert.ok(found, `${callee} is called in index.ts`)
  return ts.transpileModule(`(${found.getText(tree)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
}

test('page unload prompts are waived only once Quit is accepted or a restart is closing windows', () => {
  const waiver = sourceCallArgument('setUnloadPromptWaiver')
  const waived = state => vm.runInContext(waiver, vm.createContext({
    updateRestartWindowCloseGuarded: state.restart ?? false,
    appQuitRequested: state.quit ?? false,
    appQuitLifecycle: { phase: state.phase ?? 'idle' },
  }))()
  assert.equal(waived({}), false, 'ordinary tab close and navigation keep their prompt')
  assert.equal(waived({ quit: true, phase: 'preparing' }), false, 'the Quit warning is still open')
  for (const phase of ['voting', 'cleaning', 'ready']) assert.equal(waived({ quit: true, phase }), true, phase)
  assert.equal(waived({ quit: false, phase: 'voting' }), false, 'a cancelled quit restores prompts')
  assert.equal(waived({ restart: true }), true)
})

test('the Quit warning is skipped while Restart to Update is in progress', () => {
  let confirm
  const find = node => {
    if (!confirm && ts.isNewExpression(node) && node.expression.getText(tree) === 'AppQuitLifecycle') {
      confirm = node.arguments[0].properties.find(property => property.name?.getText(tree) === 'confirm')
    }
    ts.forEachChild(node, find)
  }
  find(tree)
  const executable = ts.transpileModule(`(${confirm.initializer.getText(tree)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  return (async () => {
    for (const pending of [true, false]) {
      let shown = 0
      const run = vm.runInContext(executable, vm.createContext({
        updateRestartWindowCloseGuarded: false, isBrowserShellUpdateRestartPending: () => pending,
        quitConfirmationSkipped: () => false, getNativeSettingsPreferences: () => ({ warnBeforeQuitting: true }),
        quitDiagnostics: { record: () => {} },
        duringNativeModal: async () => { shown++; return { response: 1 } }, dialog: {},
      }))
      assert.equal(await run(), true)
      assert.equal(shown, pending ? 0 : 1)
    }
  })()
})
