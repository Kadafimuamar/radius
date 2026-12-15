import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const source = ts.createSourceFile('index.ts', readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true)
let property: ts.PropertyAssignment | undefined
function visit(node: ts.Node) {
  if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'hostCheckpointScopeForWindow') property = node
  ts.forEachChild(node, visit)
}
visit(source)
assert(property)
const compiled = ts.transpileModule(`exports.scope = ${property.initializer.getText(source)}`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

for (const condition of ['authorized', 'private', 'missing-space', 'missing-profile', 'destroyed', 'other-mode', 'unauthorized', 'no-runtime'] as const) {
  test(`native retirement registration follows product scope authorization: ${condition}`, () => {
    const calls: number[] = []
    const window = { id: 8, isDestroyed: () => condition === 'destroyed',
      webContents: { registerRestorableHost(maximum: number) { calls.push(maximum); return true } } }
    const exports = {} as { scope(window: unknown): unknown }
    vm.runInNewContext(compiled, {
      exports,
      spaceForWindow: () => condition === 'missing-space' ? null : { id: 'space', profileId: 'profile' },
      profileRegistry: { getProfile: () => condition === 'missing-profile' ? null : {
        id: 'profile', partition: 'persist:profile', offTheRecord: condition === 'private',
      } },
      getWindowContext: () => ({ mode: condition === 'other-mode' ? 'settings' : 'browser' }),
      browserWindowRuntimes: new Map(condition === 'no-runtime' ? [] : [[8, { isAuthorized: () => condition !== 'unauthorized' }]]),
    })
    const scope = exports.scope(window)
    if (condition === 'authorized') {
      assert.equal(JSON.stringify(scope), JSON.stringify({ windowId: 8, spaceId: 'space', profileId: 'profile', partition: 'persist:profile', private: false }))
      assert.deepEqual(calls, [4 * 1024 * 1024])
    } else {
      assert.equal(scope, null)
      assert.deepEqual(calls, [])
    }
  })
}
