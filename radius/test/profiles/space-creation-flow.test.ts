import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as channels from '../../src/shared/profiles/channels'
import * as spaceChannels from '../../src/shared/profiles/spaces'
import { dispatchNativeProfileMenuResponse } from '../../src/main/features/profiles/profile-menu-command'

test('checkpoint scope is returned only for its owning shell, and each request reads current main scope', () => {
  const source = readFileSync(new URL('../../src/main/features/profiles/ipc/register-profile-ipc.ts', import.meta.url), 'utf8')
  const executable = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  type Event = { sender: unknown; returnValue?: unknown }
  type Handler = (event: Event) => unknown
  const handlers = new Map<string, Handler>(), sender = {}, guest = {}, unknown = {}
  const window = { id: 17, webContents: sender }, profile = { id: 'work', partition: 'persist:work' }
  let scope: object | null = { windowId: 17, spaceId: 'first', profileId: 'work', partition: 'persist:work', private: false }
  let reads = 0
  const exports = {} as { registerProfileIpc: (options: Record<string, unknown>) => void }
  vm.runInNewContext(executable, { exports, process: { platform: 'darwin' }, require: (name: string) => {
    if (name === 'electron') return { BrowserWindow: { fromWebContents: (candidate: unknown) => candidate === unknown ? null : window },
      ipcMain: { handle: (key: string, value: Handler) => handlers.set(key, value), on: (key: string, value: Handler) => handlers.set(key, value) } }
    if (name.endsWith('/channels')) return channels
    if (name.endsWith('/spaces')) return spaceChannels
    if (name.endsWith('/register-profile-space-ipc')) return { registerProfileSpaceIpc() {} }
    if (name.endsWith('/profile-window-manager')) return { getProfileWindowManager: () => ({ getWindowProfileId: () => profile.id }) }
    if (name.endsWith('/profile-registry')) return { getProfileRegistry: () => ({ getProfile: () => profile }) }
    return {}
  } })
  exports.registerProfileIpc({ hostCheckpointScopeForWindow: (owner: unknown) => { assert.equal(owner, window); reads++; return scope } })
  const current = (candidate: unknown) => handlers.get(channels.PROFILE_CURRENT_CHANNEL)!({ sender: candidate }) as { profile: unknown; hostCheckpointScope: unknown }
  assert.equal(current(sender).hostCheckpointScope, scope)
  scope = { ...scope, spaceId: 'second' }
  assert.equal(current(sender).hostCheckpointScope, scope)
  assert.equal(current(guest).hostCheckpointScope, null)
  assert.equal(current(unknown).hostCheckpointScope, null)
  assert.equal(reads, 2)
  scope = null // Main revoked authorization, or the window became ineligible.
  const event: Event = { sender }
  handlers.get(channels.PROFILE_CURRENT_SYNC_CHANNEL)!(event)
  assert.deepEqual(JSON.parse(JSON.stringify(event.returnValue)), { profile, hostCheckpointScope: null })
  assert.equal(reads, 3)
})

test('profile import routes preserve payloads and reject foreign owners before demand loading', async () => {
  const source = readFileSync(new URL('../../src/main/features/profiles/ipc/register-profile-ipc.ts', import.meta.url), 'utf8')
  const executable = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  type Handler = (event: { sender: unknown; senderFrame?: unknown }, input: unknown) => Promise<unknown>
  const handlers = new Map<string, Handler>(), requests: unknown[] = [], sender = {}, senderFrame = {}
  const profile = { id: 'imported' }, result = { profiles: [{ profile }], warnings: [] }
  let changed = 0
  const exports = {} as { registerProfileIpc: (options: Record<string, unknown>) => void }
  vm.runInNewContext(executable, { exports, console, process: { platform: 'darwin' }, require: (name: string) => {
    if (name === 'electron') return { BrowserWindow: { fromWebContents: (candidate: unknown) => candidate === sender ? { webContents: sender } : null },
      ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler), on() {} } }
    if (name.endsWith('/channels')) return channels
    if (name.endsWith('/spaces')) return spaceChannels
    if (name.endsWith('/register-profile-space-ipc')) return { registerProfileSpaceIpc() {} }
    if (name.endsWith('/lazy-browser-import')) return { runBrowserImportForDocument: async (event: { sender: unknown; senderFrame: unknown }, input: unknown) => {
      assert.equal(event.sender, sender); assert.equal(event.senderFrame, senderFrame); requests.push(input); return result
    } }
    return {}
  } })
  exports.registerProfileIpc({ onProfilesChanged: () => { changed++ } })
  assert.equal(requests.length, 0, 'registration cannot initialize an import')
  const event = { sender, senderFrame }, browser = { sourceBrowser: 'chrome', sourceProfilePath: '/isolated/source' }
  assert.equal(await handlers.get(channels.PROFILE_IMPORT_BROWSER_CHANNEL)!(event, browser), profile)
  const batch = { profiles: [browser] }
  assert.equal(await handlers.get(channels.PROFILE_IMPORT_BROWSER_RUN_CHANNEL)!(event, batch), result)
  assert.equal(await handlers.get(channels.PROFILE_IMPORT_CHANNEL)!(event, { chromeProfilePath: '/isolated/source' }), profile)
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [batch, batch, batch])
  assert.equal(changed, 3)
  for (const channel of [channels.PROFILE_IMPORT_BROWSER_CHANNEL, channels.PROFILE_IMPORT_BROWSER_RUN_CHANNEL, channels.PROFILE_IMPORT_CHANNEL]) {
    await assert.rejects(handlers.get(channel)!({ sender: {}, senderFrame }, {}), /Only the browser shell/)
  }
  assert.equal(requests.length, 3); assert.equal(changed, 3)
})

test('the Space control begins an in-sidebar draft without creating a Profile or Space', async () => {
  const source = readFileSync(new URL('../../src/main/features/profiles/ipc/register-profile-ipc.ts', import.meta.url), 'utf8')
  const executable = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  type Handler = (event: { sender: unknown }, request: unknown) => Promise<unknown>
  const handlers = new Map<string, Handler>()
  const shown: unknown[] = []
  const sender = {}
  const window = { id: 17, webContents: sender }
  const exports = {} as { registerProfileIpc: (options: Record<string, unknown>) => void }
  const forbidden = () => { throw new Error('Creation must wait for confirmation') }
  vm.runInNewContext(executable, { exports, console, process: { platform: 'darwin', env: {} }, require: (name: string) => {
    if (name === 'electron') return { BrowserWindow: { fromWebContents: () => window }, ipcMain: {
      handle: (channel: string, handler: Handler) => handlers.set(channel, handler), on() {},
    } }
    if (name.endsWith('/channels')) return channels
    if (name.endsWith('/spaces')) return spaceChannels
    if (name.endsWith('/profile-menu-command')) return { dispatchNativeProfileMenuResponse }
    if (name.endsWith('/register-profile-space-ipc')) return { registerProfileSpaceIpc() {} }
    if (name.endsWith('/profile-registry')) return { getProfileRegistry: () => ({ listProfiles: () => [] }) }
    if (name.endsWith('/profile-window-manager')) return { getProfileWindowManager: () => ({ getWindowProfileId: () => 'work' }) }
    if (name.endsWith('/native-browser-shell')) return { getNativeBrowserShellIdForWebContents: () => 'shell' }
    if (name.endsWith('/native-browser-shell-bridge')) return { getNativeBrowserShellBridge: () => ({
      isProfileMenuAvailable: () => true, showProfileMenu: () => ({ action: 'create-space', profileId: null }),
    }) }
    if (name.endsWith('/create-or-import-profile')) return { createProfile: forbidden, prepareProfileBuiltIns: forbidden }
    return {}
  } })
  exports.registerProfileIpc({ openProfileWindow: forbidden, switchSpace: forbidden, createSpace: forbidden,
    openSettings: forbidden, beginSpaceCreation: (source: unknown) => shown.push(source) })
  await handlers.get(channels.PROFILE_SHOW_SWITCHER_MENU_CHANNEL)!({ sender }, { presentationTarget: 'native-shell-profile-control' })
  assert.deepEqual(shown, [window])
  await assert.rejects(handlers.get(channels.PROFILE_SHOW_SWITCHER_MENU_CHANNEL)!({ sender: {} },
    { presentationTarget: 'native-shell-profile-control' }), /Only the browser shell/)
})

test('creating a Profile prepares its sign-ins without creating or selecting a Space', async () => {
  const source = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
  const start = source.indexOf('async function createProfileFromPrompt(')
  const end = source.indexOf('\nasync function renameProfileFromSettings', start)
  assert(start >= 0 && end > start)
  const code = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const events: string[] = []
  const origin = { id: 17 }, current = { id: 18, isDestroyed: () => false }
  const context = vm.createContext({
    BrowserWindow: { fromId: (id: number) => { assert.equal(id, 17); return origin } },
    focusedBrowserShellWindowForShortcut: () => { throw new Error('Must not target a different surface') },
    createProfile: ({ name }: { name: string }) => { events.push(`create:${name}`); return { id: 'new' } },
    prepareProfileBuiltIns: async () => { events.push('prepare') },
    broadcastProfilesUpdated: () => events.push('publish'),
    profileSpaces: { activeWindowFor: (window: unknown) => { assert.equal(window, origin); return current },
      prepareSurface: async (window: unknown) => { assert.equal(window, current); events.push('prepare-surface') },
      switchTo: async (window: unknown, id: string) => { assert.equal(window, current); events.push(`switch:${id}`) } },
    profileWindowManager: { getWindowProfileId: () => 'work' }, profileRegistry: { getProfile: () => ({ id: 'work' }) },
    openProfileWindow: () => { throw new Error('Must not open a separate surface') },
    refreshApplicationMenu() {}, refreshSettingsWindow() {},
  })
  vm.runInContext(code, context)
  assert.equal(await vm.runInContext('createProfileFromPrompt("Work")', context), 'new')
  assert.deepEqual(events, ['create:Work', 'publish', 'prepare', 'publish'])
})

test('unused profiles remain in the profile API but not the browser switcher menu', async () => {
  const source = readFileSync(new URL('../../src/main/features/profiles/ipc/register-profile-ipc.ts', import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  const profiles = [{ id: 'used', name: 'Used' }, { id: 'unused', name: 'Unused' }]
  type Handler = (...args: unknown[]) => unknown
  const handlers = new Map<string, Handler>(), menus: Array<{ profiles: Array<{ id: string }> }> = []
  const exports = {} as { registerProfileIpc: (options: Record<string, unknown>) => void }
  vm.runInNewContext(code, { exports, process: { platform: 'darwin' }, require: (name: string) => {
    if (name === 'electron') return { BrowserWindow: { fromWebContents: () => ({ id: 1 }) },
      ipcMain: { handle: (id: string, handler: Handler) => handlers.set(id, handler), on() {} } }
    if (name.endsWith('/channels')) return channels
    if (name.endsWith('/spaces')) return spaceChannels
    if (name.endsWith('/profile-registry')) return { getProfileRegistry: () => ({ listProfiles: () => profiles }) }
    if (name.endsWith('/profile-window-manager')) return { getProfileWindowManager: () => ({ getWindowProfileId: () => 'used' }) }
    if (name.endsWith('/register-profile-space-ipc')) return { registerProfileSpaceIpc() {} }
    if (name.endsWith('/native-settings-bridge')) return { createMacNativeSettingsBridge: () => ({
      isAvailable: () => true, showProfileMenu: (menu: typeof menus[number]) => { menus.push(menu); return {} },
    }) }
    if (name.endsWith('/palette')) return { resolveProfileColor: () => ({ hex: '#123456' }) }
    return {}
  } })
  exports.registerProfileIpc({ listSpaces: () => [{ profileId: 'used' }] })
  assert.deepEqual(Array.from(handlers.get(channels.PROFILE_LIST_CHANNEL)!() as typeof profiles), profiles)
  await handlers.get(channels.PROFILE_SHOW_SWITCHER_MENU_CHANNEL)!({ sender: {} }, {})
  assert.deepEqual(Array.from(menus[0].profiles, profile => profile.id), ['used'])
})

