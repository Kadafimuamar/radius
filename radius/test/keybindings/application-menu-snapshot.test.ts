import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as i18n from '../../src/shared/i18n'
import { getNativeUpdatePresentation } from '../../src/shared/updates/native-update-presentation'

test('Space selection changes existing application/Dock radios and future actions without rebuilding menus', () => {
  type Item = { id?: string; checked?: boolean; label?: string; submenu?: NativeMenu; click?: () => void }
  type NativeMenu = { items: Item[] }
  type Template = Array<Omit<Item, 'submenu'> & { submenu?: Template }>
  let applicationMenu: NativeMenu | null = null, dockMenu: NativeMenu | null = null
  let reads = 0, builds = 0, traversals = 0
  const build = (template: Template): NativeMenu => {
    const items = template.map(item => ({ ...item, submenu: item.submenu ? build(item.submenu) : undefined }))
    return { get items() { traversals++; return items } }
  }
  const source = readFileSync(new URL('../../src/main/lib/application-menu.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {} as { installApplicationMenu(deps: object): void; syncApplicationProfileSelection(id: string): void }
  vm.runInNewContext(code, { exports, process: { platform: 'darwin', env: {} }, require: (name: string) => {
    if (name === 'electron') return { app: { getName: () => 'Radius', dock: { setMenu: (menu: NativeMenu) => { dockMenu = menu } } },
      Menu: { buildFromTemplate: (template: Parameters<typeof build>[0]) => { builds++; return build(template) },
        setApplicationMenu: (menu: NativeMenu) => { applicationMenu = menu }, getApplicationMenu: () => applicationMenu } }
    if (name.endsWith('/keybindings-store')) return { getEffectiveShortcutEntries: () => { reads++; return [] } }
    if (name === '@shared/i18n') return i18n
    if (name.endsWith('/native-update-presentation')) return { getNativeUpdatePresentation }
    return {}
  } })
  let settingsProfile: string | undefined
  exports.installApplicationMenu({ getFocusedProfileId: () => 'work', isDefaultBrowser: () => true,
    listProfiles: () => [{ id: 'work', name: 'Work' }, { id: 'personal', name: 'Personal' }],
    getUpdateState: () => ({ status: 'idle', updateChecksEnabled: true, channel: 'nightly', requestedChannel: 'nightly' }),
    openSettings: (options: { profileId?: string }) => { settingsProfile = options.profileId },
  })
  const flatten = (menu: NativeMenu | null): Item[] => (menu?.items ?? []).flatMap(item => [item, ...flatten(item.submenu ?? null)])
  for (const id of ['personal', 'personal', 'work', 'personal']) {
    const before = traversals
    exports.syncApplicationProfileSelection(id)
    assert.equal(traversals, before, 'selection must use the profile index, not walk either native menu')
    for (const menu of [applicationMenu, dockMenu]) {
      const radios = flatten(menu).filter(item => item.id?.startsWith('radius-profile:'))
      assert.deepEqual(Array.from(radios.filter(item => item.checked), item => item.id), [`radius-profile:${id}`])
    }
  }
  flatten(applicationMenu).find(item => item.label === 'Manage Profiles...')!.click!()
  assert.equal(settingsProfile, 'personal', 'menu actions must not retain the pre-switch profile')
  assert.equal(reads, 1)
  assert.equal(builds, 2, 'only initial application and Dock menu builds')
})

test('all application submenus use one coherent shortcut snapshot per rebuild', () => {
  const source = readFileSync(new URL('../../src/main/lib/application-menu.ts', import.meta.url), 'utf8')
  const executable = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  let reads = 0
  const menus: unknown[] = []
  type NativeItem = { id?: string; submenu?: NativeItem[] }
  const nativeMenu = (items: NativeItem[]): object => ({ items: items.map(item => ({
    ...item, id: item.id ?? '', submenu: item.submenu ? nativeMenu(item.submenu) : undefined,
  })) })
  const dispatched: string[] = []
  const exports = {} as { installApplicationMenu: (deps: object) => void }
  vm.runInNewContext(executable, { exports, process: { platform: 'darwin', env: {} }, require: (name: string) => {
    if (name === 'electron') return {
      app: { getName: () => 'Radius', dock: { setMenu: () => {} } },
      Menu: { buildFromTemplate: (template: NativeItem[]) => { menus.push(template); return nativeMenu(template) }, setApplicationMenu: () => {} },
    }
    if (name.endsWith('/browser-shortcuts')) return { runBrowserShortcut: (id: string) => dispatched.push(id) }
    if (name.endsWith('/keybindings-store')) return { getEffectiveShortcutEntries: () => {
      reads++
      return [...['app', 'file', 'edit', 'view', 'history', 'developer'].map(menuId => ({
        id: menuId, label: `${menuId}-${reads}`, accelerator: null, menu: { menuId, order: 1 },
      })), { id: 'help.shortcuts', label: 'Keyboard Shortcuts', accelerator: reads === 1 ? 'Command+Shift+/' : 'F8',
        menu: { menuId: 'help', order: 10 } }, { id: 'pane', label: 'Focus Next Split Pane', accelerator: 'Control+Alt+Right',
        scope: 'split-pane', menu: { menuId: 'view', order: 34 } }]
    } }
    if (name === '@shared/i18n') return i18n
    if (name.endsWith('/native-update-presentation')) return { getNativeUpdatePresentation }
    return {}
  } })
  const deps = {
    getFocusedProfileId: () => 'work', isDefaultBrowser: () => true, listProfiles: () => [],
    getUpdateState: () => ({ status: 'idle', updateChecksEnabled: true, channel: 'nightly', requestedChannel: 'nightly' }),
  }
  exports.installApplicationMenu(deps)
  assert.equal(reads, 1)
  for (const name of ['app', 'file', 'edit', 'view', 'history', 'developer']) assert(JSON.stringify(menus[0]).includes(`${name}-1`))
  assert.equal(menus.length, 2, 'application and Dock menus are still installed')
  const edit = (menus[0] as Array<{ role?: string; submenu?: Array<{ role?: string; label?: string; click?: () => void }> }>)
    .find(item => item.role === 'editMenu')!.submenu!
  assert.deepEqual(Array.from(edit.flatMap(item => item.role ? [item.role] : [])),
    ['undo', 'redo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'delete', 'selectAll'])
  assert.ok(edit.some(item => item.label === 'Substitutions'))
  assert.ok(edit.some(item => item.label === 'Speech'))
  edit.find(item => item.label === 'edit-1')!.click!()
  assert.deepEqual(dispatched.splice(0), ['edit'])
  const view = (menus[0] as Array<{ submenu?: Array<{ label: string; accelerator?: string }> }>)
    .flatMap(item => item.submenu ?? []).find(item => item.label === 'Focus Next Split Pane')
  assert.ok(view)
  assert.equal(view.accelerator, undefined, 'Cocoa must not claim scoped keys on single tabs')
  const help = (menus[0] as Array<{ role?: string; submenu?: Array<{ accelerator: string; click: () => void }> }>)
    .find(item => item.role === 'help')!.submenu![0]
  assert.equal(help.accelerator, 'Command+Shift+/')
  help.click()
  assert.deepEqual(dispatched, ['help.shortcuts'])
  exports.installApplicationMenu(deps)
  assert.equal(reads, 2, 'subsequent builds see fresh shortcut configuration')
  const updatedHelp = (menus[2] as Array<{ role?: string; submenu?: Array<{ accelerator: string }> }>)
    .find(item => item.role === 'help')!.submenu![0]
  assert.equal(updatedHelp.accelerator, 'F8', 'Help follows remapping, not a hardcoded Cmd+?')
})
