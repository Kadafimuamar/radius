import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { ProfileSpacesController, type ProfileSpacesHost } from '../../src/main/features/profiles/window-manager/profile-spaces-controller.ts'
import { resolveNativeBrowserShellMode } from '../../src/renderer/features/native-shell/native-browser-shell-mode.ts'

const source = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
let configuration: ts.Expression | undefined
ast.forEachChild(node => {
  if (!ts.isVariableStatement(node)) return
  for (const declaration of node.declarationList.declarations) {
    if (declaration.name.getText(ast) === 'profileSpaces' && declaration.initializer
      && ts.isCallExpression(declaration.initializer)) configuration = declaration.initializer.arguments[0]
  }
})
assert(configuration, 'Exercise the production Space controller configuration')
const executable = ts.transpileModule(`globalThis.host = ${configuration.getText(ast)}`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText

type Window = { id: number; space: string; mode: 'browser' | 'page-popup' | 'pwa'; webContents: object; isDestroyed(): boolean }
const turn = () => new Promise<void>(resolve => setImmediate(resolve))

function fixture(mode: Window['mode']) {
  const windows: Window[] = [{ id: 1, space: 'work', mode, webContents: {}, isDestroyed: () => false }]
  const waits: Array<() => void> = []
  let handoff = false, publications = 0
  const sandbox = {
    beginSpaceOperation: undefined,
    recordStartupReadiness() {},
    browserSurfaces: { snapshot() {} },
    setImmediate, clearImmediate,
    stableProfileWindowEnabled: true,
    prepareProfileSpacePresentation() { assert.fail('Collection preparation must not select a Space') },
    presentProfileSpace() {},
    spaceForWindow: (window: Window) => ({ id: window.space }),
    getWindowContext: (window: Window) => ({ mode: window.mode }),
    spaceRegistry: { get: (id: string) => ({ id }), list: () => [{ id: 'work' }, { id: 'personal' }] },
    waitForNativeBrowserSpace: () => new Promise<void>(resolve => waits.push(resolve)),
    hasPendingTabTearOut: () => handoff,
    deletingSpaceIds: new Set(),
    createSpaceRuntime: (space: string) => {
      const window: Window = { id: windows.length + 1, space, mode: 'browser', webContents: {}, isDestroyed: () => false }
      windows.push(window)
      return window
    },
    claimSpaceSession() {},
    publishNativeProfileSpaces: () => { publications++ },
    host: undefined as ProfileSpacesHost<Window> | undefined,
  }
  vm.runInNewContext(executable, sandbox)
  assert(sandbox.host)
  return { controller: new ProfileSpacesController(sandbox.host), windows, waits,
    setHandoff: (value: boolean) => { handoff = value }, publications: () => publications }
}

for (const mode of ['page-popup', 'pwa'] as const) {
  test(`${mode} readiness never waits for a native Space sidebar or creates sibling runtimes`, async () => {
    assert.equal(resolveNativeBrowserShellMode({ isStandaloneWindow: true, platform: 'darwin' }).mode, 'react')
    const f = fixture(mode), source = f.windows[0]
    let ready = false
    const pending = Promise.all([f.controller.prepareAllSpaces(source), f.controller.prepareAllSpaces(source)])
      .then(() => { ready = true })
    await turn()
    assert.equal(ready, true, 'The managed-window beforeShow gate must resolve without native attachment')
    await pending
    assert.equal(f.waits.length, 0)
    assert.equal(f.windows.length, 1)
    assert.equal(f.publications(), 0)
    assert.equal(f.controller.readySpaceIds(source).size, 0)
  })
}

test('ordinary browser startup still waits for every native Space sidebar', async () => {
  const f = fixture('browser'), source = f.windows[0]
  let ready = false
  const pending = f.controller.prepareAllSpaces(source).then(() => { ready = true })
  await turn()
  assert.equal(ready, false)
  assert.equal(f.windows.length, 2)
  assert.equal(f.waits.length, 2)
  f.waits[0]()
  await turn()
  assert.equal(ready, false, 'Never publish a partial collection')
  f.waits[1]()
  await pending
  assert.equal(ready, true)
  assert.equal(f.publications(), 1)
})

test('pending browser tab handoff still defers collection creation and can retry', async () => {
  const f = fixture('browser'), source = f.windows[0]
  f.setHandoff(true)
  await f.controller.prepareAllSpaces(source)
  assert.equal(f.windows.length, 1)
  assert.equal(f.waits.length, 0)
  f.setHandoff(false)
  const pending = f.controller.prepareAllSpaces(source)
  await turn()
  assert.equal(f.waits.length, 2)
  f.waits.forEach(finish => finish())
  await pending
  assert.equal(f.publications(), 1)
})
