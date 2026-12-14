import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const source = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
const functions = new Map<string, ts.FunctionDeclaration>()
const hooks = new Map<string, ts.Expression>()
ast.forEachChild(node => {
  if (ts.isFunctionDeclaration(node) && node.name) functions.set(node.name.text, node)
  const readHook = (expression: ts.Expression, key: string) => {
    assert(ts.isObjectLiteralExpression(expression))
    const property = expression.properties.find(property => property.name?.getText(ast) === key)
    assert(property && ts.isPropertyAssignment(property))
    hooks.set(key, property.initializer)
  }
  if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
    && node.expression.expression.getText(ast) === 'configureProfileSpacePresentation') {
    readHook(node.expression.arguments[0], 'present')
  }
  if (ts.isVariableStatement(node)) for (const declaration of node.declarationList.declarations) {
    if (declaration.name.getText(ast) === 'profileSpaces' && declaration.initializer
      && ts.isCallExpression(declaration.initializer)) readHook(declaration.initializer.arguments[0], 'prepareTransition')
  }
})

type Window = { id: number; webContents: { id: number }; destroyed: boolean; isDestroyed(): boolean }
function fixture(count: number) {
  const events: Array<string | number> = []
  const windows = Array.from({ length: count }, (_, index): Window => ({ id: index + 1,
    webContents: { id: index + 1 }, destroyed: false, isDestroyed() { return this.destroyed },
  }))
  const globals = {
    hooks: {} as Record<string, (source: Window, target: Window) => unknown>,
    refreshCatalog: () => {},
    browserWindowRuntimes: new Map(windows.map(window => [window.id, { refreshPresentation: () => events.push(window.id) }])),
    publishNativeProfileSpaces: () => events.push('catalog'),
    appQuitRequested: false,
    spaceRegistry: { list: () => windows.map(window => ({ id: String(window.id) })) },
    spaceForWindow: (window: Window) => ({ id: String(window.id) }),
    presentNativeBrowserShellSpace: (_source: unknown, _target: unknown, direction: number) => { events.push(`present:${direction}`); return true },
    transitionNativeBrowserShellSpace: (_source: unknown, _target: unknown, direction: number) => events.push(`transition:${direction}`),
    BrowserWindow: { getAllWindows: () => { throw Error('Transition must not enumerate unrelated windows') } },
  }
  const body = ['refreshNativeProfileSpaces', 'refreshNativeProfileSpaceTransition']
    .map(name => functions.get(name)?.getText(ast) ?? '').join('\n')
  const code = `${body}\nglobalThis.refreshCatalog = refreshNativeProfileSpaces;\n`
    + [...hooks].map(([name, expression]) => `globalThis.hooks.${name} = ${expression.getText(ast)};`).join('\n')
  vm.runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, globals)
  return { ...globals, windows, events, setQuitting: () => { globals.appQuitRequested = true } }
}

for (const count of [2, 30, 70, 500]) for (const hook of ['present', 'prepareTransition']) {
  test(`${hook} refreshes only the two participating Spaces with ${count} retained runtimes`, () => {
    const f = fixture(count)
    const kind = hook === 'present' ? 'present' : 'transition'
    f.hooks[hook](f.windows[0], f.windows[count - 1])
    assert.deepEqual(f.events, [1, count, 'catalog', `${kind}:1`])
    f.events.length = 0
    f.hooks[hook](f.windows[count - 1], f.windows[0])
    assert.deepEqual(f.events, [count, 1, 'catalog', `${kind}:-1`])
  })
}

test('catalog changes still refresh all retained presentations', () => {
  const f = fixture(30)
  f.setQuitting()
  f.refreshCatalog()
  assert.deepEqual(f.events, [...f.windows.map(window => window.id), 'catalog'])
})

test('transition refresh deduplicates a same-window request and skips destroyed participants', () => {
  const f = fixture(3)
  f.hooks.present(f.windows[0], f.windows[0])
  assert.deepEqual(f.events, [1, 'catalog', 'present:1'])
  f.events.length = 0
  f.windows[2].destroyed = true
  f.hooks.present(f.windows[0], f.windows[2])
  assert.deepEqual(f.events, [1, 'catalog', 'present:1'])
})
