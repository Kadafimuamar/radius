import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import * as contracts from '../../src/shared/shortcuts/contracts.ts'
import * as actions from '../../src/shared/actions/contracts.ts'
import type { RadiusConfiguration } from '../../src/main/features/settings/radius-config-file.ts'

const executable = ts.transpileModule(readFileSync(new URL(
  '../../src/main/lib/keybindings/keybindings-store.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

for (const [platform, modifier] of [['darwin', 'Command'], ['win32', 'Control'], ['linux', 'Control']] as const) {
  test(`physical equals bindings survive comparison canonicalization on ${platform}`, () => {
    assert.equal(contracts.normalizeAcceleratorForElectron('CommandOrControl+=', platform), `${modifier}+=`)
    assert.equal(contracts.normalizeAcceleratorForElectron('CommandOrControl+Shift+=', platform), `Shift+${modifier}+=`.replace('Shift+Control', 'Control+Shift'))
    assert.equal(contracts.normalizeAcceleratorForCompare('CommandOrControl+=', platform),
      contracts.normalizeAcceleratorForCompare('CommandOrControl+Plus', platform))
    let config: RadiusConfiguration = {}
    const store = {} as typeof import('../../src/main/lib/keybindings/keybindings-store')
    new Function('require', 'exports', 'process', executable)((name: string) => {
      if (name === '@shared/actions/contracts') return actions
      if (name === '@main/features/settings/radius-config') return { getRadiusConfig: () => ({ read: () => config }) }
      assert.equal(name, '@shared/shortcuts/contracts')
      return contracts
    }, store, { platform })
    const entry = () => store.getEffectiveShortcutEntries(platform).find(e => e.id === 'page.zoom-in')!
    assert.ok(entry().registrationAccelerators?.includes(`${modifier}+=`))
    assert.ok(entry().registrationAccelerators?.includes(`${modifier}+Plus`))
    assert.deepEqual(entry().normalizedAlternateAccelerators, [], 'Comparison aliases may remain deduplicated')
    config = { shortcuts: { 'page.zoom-in': ['F8', 'CommandOrControl+='] } }
    assert.deepEqual(entry().registrationAccelerators, ['F8', `${modifier}+=`])
    config = { shortcuts: { 'page.zoom-in': ['CommandOrControl+='] } }
    assert.equal(entry().accelerator, `${modifier}+=`)
    assert.deepEqual(entry().registrationAccelerators, [`${modifier}+=`])
    config = { shortcuts: { 'page.zoom-in': ['F9'] } }
    assert.deepEqual(entry().registrationAccelerators, ['F9'], 'Remapping must remove default aliases')
    config = { shortcuts: { 'page.zoom-in': [] } }
    assert.deepEqual(entry().registrationAccelerators, [], 'Disabled means no native registrations')
  })
}

test('main registry uses physical zoom aliases through blur, refocus, remapping and disable', () => {
  let config: RadiusConfiguration = {}
  const store = {} as typeof import('../../src/main/lib/keybindings/keybindings-store')
  new Function('require', 'exports', 'process', executable)((name: string) => {
    if (name === '@shared/actions/contracts') return actions
    if (name === '@main/features/settings/radius-config') return { getRadiusConfig: () => ({ read: () => config, subscribe: () => () => {} }) }
    assert.equal(name, '@shared/shortcuts/contracts')
    return contracts
  }, store, { platform: 'darwin' })
  const registered = new Map<string, () => void>()
  const sent: string[] = []
  let focused = true
  const owner = { id: 7, isDestroyed: () => false, webContents: { id: 70,
    send: (_channel: string, payload: { id: string }) => sent.push(payload.id) } }
  const modules: Record<string, unknown> = {
    electron: { app: { isPackaged: true, on() {} }, BrowserWindow: { getFocusedWindow: () => focused ? owner : null },
      globalShortcut: { isRegistered: (key: string) => registered.has(key),
        register: (key: string, callback: () => void) => { registered.set(key, callback); return true },
        unregister: (key: string) => registered.delete(key) } },
    './keybindings/split-pane-shortcut-scope': { hasSplitPaneShortcutScope: () => false, onSplitPaneShortcutScopeChanged: () => () => {} },
    '@shared/shortcuts/contracts': contracts,
    '@main/lib/browser-shell-windows': { getFocusedBrowserShellWindow: () => focused ? owner : null, findHostBrowserShellWindow: () => owner },
    '@main/features/browser-surfaces/native-surface-coordinator': { getActiveNativeBrowserSurfaceForWindow: () => null,
      getActiveNativeBrowserSurfaceOwnerWindow: () => null, isNativeBrowserSurfaceKeyboardScopeActive: () => false },
    '@main/features/browser-surfaces/native-surface-shortcut-policy': { applyNativeSurfaceShortcutPolicy: () => true },
    '@main/lib/shortcut-debug': { logShortcutDebug() {}, shouldLogShortcutDebug: () => false },
    '@shared/tabs/sidebar-drag-debug': { SIDEBAR_DRAG_DEBUG_MARKER_CHANNEL: 'debug' },
    '@main/lib/keybindings/keybindings-store': { ...store,
      getEffectiveShortcutEntries: () => store.getEffectiveShortcutEntries('darwin').filter(e => e.id.startsWith('page.zoom-')) },
  }
  const main = {} as typeof import('../../src/main/lib/browser-shortcuts')
  const source = ts.transpileModule(readFileSync(new URL('../../src/main/lib/browser-shortcuts.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  new Function('require', 'exports', 'process', source)((name: string) => {
    assert.ok(name in modules, name)
    return modules[name]
  }, main, { platform: 'darwin', env: {} })
  main.registerBrowserShortcuts({ mainHandlers: {} })
  for (const key of ['Command+=', 'Command+Plus', 'Shift+Command+=']) {
    assert.ok(registered.has(key), key)
    registered.get(key)!()
    assert.equal(sent.at(-1), 'page.zoom-in')
  }
  focused = false; main.refreshBrowserShortcuts()
  assert.equal(registered.size, 0)
  focused = true; main.refreshBrowserShortcuts()
  assert.ok(registered.has('Command+='))
  config = { shortcut_conflicts: { 'page.zoom-in': 'website-first' } }; main.refreshBrowserShortcuts()
  assert.equal(registered.has('Command+='), false, 'Website-first must not intercept the page')
  config = { shortcuts: { 'page.zoom-in': ['F8'] } }; main.refreshBrowserShortcuts()
  assert.ok(registered.has('F8'))
  assert.equal(registered.has('Command+='), false)
  config = { shortcuts: { 'page.zoom-in': [] } }; main.refreshBrowserShortcuts()
  assert.equal(registered.has('F8'), false)
})
