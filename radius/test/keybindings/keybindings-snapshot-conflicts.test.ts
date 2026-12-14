import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import * as contracts from '../../src/shared/shortcuts/contracts.ts'
import * as actions from '../../src/shared/actions/contracts.ts'
import type { RadiusConfiguration } from '../../src/main/features/settings/radius-config-file.ts'

test('real main snapshots preserve live config, custom actions, disabled bindings and registration status', () => {
  const source = readFileSync(new URL('../../src/main/lib/keybindings/keybindings-store.ts', import.meta.url), 'utf8')
  const executable = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  let config: RadiusConfiguration = {}
  let builds = 0
  const load = (individual: boolean) => {
    const exports = {} as typeof import('../../src/main/lib/keybindings/keybindings-store')
    new Function('require', 'exports', 'process', executable)((name: string) => {
      if (name === '@shared/actions/contracts') return actions
      if (name === '@main/features/settings/radius-config') return { getRadiusConfig: () => ({ read: () => config }) }
      assert.equal(name, '@shared/shortcuts/contracts')
      return { ...contracts, createShortcutConflictResolver: (effective: Parameters<typeof contracts.createShortcutConflictResolver>[0], platform: NodeJS.Platform) => {
        if (individual) return (id: contracts.BrowserShortcutId, accelerator: string | null) => contracts.buildConflictList(id, accelerator, effective, platform)
        builds++
        return contracts.createShortcutConflictResolver(effective, platform)
      } }
    }, exports, { platform: 'darwin' })
    return exports
  }
  const indexed = load(false), reference = load(true)
  const cases: RadiusConfiguration[] = [
    {},
    { shortcuts: { 'tabs.new': ['F8', 'Shift+F8'], 'tabs.close': [], 'custom.example': ['F8'] },
      shortcut_conflicts: { 'tabs.new': 'website-first' },
      actions: { overrides: { 'tabs.new': { label: 'Custom label' } },
        custom: [{ id: 'custom.example', label: 'Example', command: 'browser.open-url', args: { url: 'https://example.test', target: 'new-tab' } }] } },
    { shortcuts: { 'tabs.new': ['F9'] } },
    {},
  ]
  for (const next of cases) {
    config = next
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const before = builds
      assert.deepEqual(indexed.getBrowserKeybindingsSnapshot(platform), reference.getBrowserKeybindingsSnapshot(platform))
      assert.equal(builds, before + 1, 'Exactly one conflict index for this snapshot')
    }
  }
  for (const store of [indexed, reference]) store.setShortcutRegistrationStatus('tabs.new', { registered: false, error: 'test registration failure' })
  assert.deepEqual(indexed.getBrowserKeybindingsSnapshot(), reference.getBrowserKeybindingsSnapshot())
  for (const store of [indexed, reference]) store.clearShortcutRegistrationStatuses()
  assert.deepEqual(indexed.getBrowserKeybindingsSnapshot(), reference.getBrowserKeybindingsSnapshot())
})

test('a user binding on another action\'s default keeps the whole config and takes that key from the default', async () => {
  const { validateRadiusConfiguration } = await import('../../src/main/features/settings/radius-config-file.ts')
  const source = readFileSync(new URL('../../src/main/lib/keybindings/keybindings-store.ts', import.meta.url), 'utf8')
  const executable = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  // tabs.reopen-closed defaults to CommandOrControl+Shift+T; this user put that key on tabs.new.
  const config: RadiusConfiguration = { appearance: { theme: 'dark' }, shortcuts: { 'tabs.new': ['Command+T', 'Command+Shift+T'] } }
  assert.doesNotThrow(() => validateRadiusConfiguration(config))
  const store = {} as typeof import('../../src/main/lib/keybindings/keybindings-store')
  new Function('require', 'exports', 'process', executable)((name: string) => {
    if (name === '@shared/actions/contracts') return actions
    if (name === '@main/features/settings/radius-config') return { getRadiusConfig: () => ({ read: () => config }) }
    return contracts
  }, store, { platform: 'darwin' })
  const byId = new Map(store.getBrowserKeybindingsSnapshot('darwin').commands.map(entry => [entry.id, entry]))
  assert.equal(byId.get('tabs.reopen-closed')?.accelerator, null, 'the colliding default yields to the user')
  assert.equal(byId.get('tabs.new')?.accelerator, 'Command+T')
  assert.deepEqual(byId.get('tabs.new')?.normalizedAlternateAccelerators, ['shift+command+t'])
  assert.ok(!byId.get('tabs.new')?.conflicts?.some(conflict => conflict.id === 'tabs.reopen-closed'))
  // Without the user's binding the default is untouched.
  config.shortcuts = {}
  const fresh = new Map(store.getBrowserKeybindingsSnapshot('darwin').commands.map(entry => [entry.id, entry]))
  assert.equal(fresh.get('tabs.reopen-closed')?.accelerator, 'CommandOrControl+Shift+T')
  // Losing the main default keeps the remaining default keys working.
  config.shortcuts = { 'tabs.close': ['CommandOrControl+-'] }
  for (const platform of ['darwin', 'linux'] as const) {
    const zoomOut = store.getBrowserKeybindingsSnapshot(platform).commands.find(entry => entry.id === 'page.zoom-out')
    assert.equal(zoomOut?.accelerator, 'CommandOrControl+Shift+-', platform)
    assert.deepEqual(zoomOut?.normalizedAlternateAccelerators, [], platform)
  }
  // Equals/Plus aliases of a default are claimed by their logical key.
  for (const key of ['CommandOrControl+=', 'CommandOrControl+Shift+=', 'CommandOrControl+Plus']) {
    config.shortcuts = { 'tabs.close': [key] }
    const zoomIn = store.getBrowserKeybindingsSnapshot('darwin').commands.find(entry => entry.id === 'page.zoom-in')
    assert.equal(zoomIn?.accelerator, null, key)
    assert.deepEqual(zoomIn?.normalizedAlternateAccelerators, [], key)
  }
  // A binding for an action this platform does not offer claims no key.
  config.shortcuts = { 'history.open': ['Control+T'] }
  const linux = new Map(store.getBrowserKeybindingsSnapshot('linux').commands.map(entry => [entry.id, entry]))
  assert.equal(linux.get('tabs.new')?.accelerator, 'CommandOrControl+T')
  assert.equal(linux.has('history.open'), false)
})
