import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { URL } from 'node:url'
import ts from 'typescript'

const text = readFileSync(new URL('../../src/main/features/settings/settings-router.ts', import.meta.url), 'utf8')
const source = ts.createSourceFile('router.ts', text, ts.ScriptTarget.Latest, true)
const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'refreshSettingsWindow')
assert.ok(declaration)
const code = ts.transpileModule(declaration.getText(source).replace('export ', ''), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText

function harness(initial = { section: 'privacy', profileId: 'personal', sourceWindowId: 41 }) {
  const refreshes = []
  const macPresenter = { refresh: options => { refreshes.push(options); return null } }
  const context = {
    process: { platform: 'darwin' }, latestMacOptions: initial,
    macPresenter,
    createMacNativeSettingsBridge: () => ({ isAvailable: () => true }),
    getMacPresenter: () => macPresenter,
    notifyNoElectronSettingsWindow() {},
    startProviderConfigRefreshWatcher() {},
  }
  vm.createContext(context)
  vm.runInContext(code, context)
  return { refresh: context.refreshSettingsWindow, last: () => refreshes.at(-1) }
}

test('config refresh with no focused browser preserves the displayed profile', () => {
  const h = harness()
  h.refresh({ profileId: undefined })
  assert.equal(h.last().profileId, 'personal')
  assert.equal(h.last().section, 'privacy')
  assert.equal(h.last().sourceWindowId, 41)
})

test('repeated config acknowledgements cannot redirect profile-scoped writes', () => {
  const h = harness()
  const writes = new Map([['personal', true], ['default', true], ['work', false]])
  for (const value of [false, true, false, true]) {
    h.refresh({ profileId: undefined })
    writes.set(h.last().profileId ?? 'default', value)
    assert.equal(writes.get('personal'), value)
    assert.equal(writes.get('default'), true)
    assert.equal(writes.get('work'), false)
  }
})

test('explicit profile changes and section navigation still work', () => {
  const h = harness()
  h.refresh({ profileId: 'work', section: 'profiles' })
  assert.equal(h.last().profileId, 'work')
  h.refresh({ section: 'privacy', profileId: undefined })
  assert.equal(h.last().profileId, 'work')
  assert.equal(h.last().section, 'privacy')
})

test('omitted refresh options retain the current route', () => {
  const h = harness()
  h.refresh()
  assert.equal(h.last().profileId, 'personal')
  h.refresh({})
  assert.equal(h.last().profileId, 'personal')
})

test('unscoped initial refresh remains unscoped until explicitly selected', () => {
  const h = harness({ section: 'general' })
  h.refresh({ profileId: undefined })
  assert.equal(h.last().profileId, undefined)
  h.refresh({ profileId: 'work' })
  assert.equal(h.last().profileId, 'work')
})
