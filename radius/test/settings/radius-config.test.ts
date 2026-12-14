import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'smol-toml'
import { RadiusConfigFile, validateRadiusConfiguration } from '../../src/main/features/settings/radius-config-file'
import { patchConfigToml } from '../../src/main/features/settings/config-toml-edit'
import { migrateRetiredTerminalConfig } from '../../src/main/features/settings/retired-terminal-config'

// TOML tables may have null prototypes; these assertions check their data,
// retaining strict scalar/array comparisons rather than JSON round-tripping.
const assertTomlEqual = (actual: unknown, expected: unknown) => assert.deepEqual(structuredClone(actual), expected)

test('editing settings preserves comments, multiline values, quoted IDs and unrelated tables', () => {
  const source = '# keep\n[appearance]\ntheme = "dark" # appearance\n[shortcuts]\n"tabs.close" = [\n "CommandOrControl+W", # key\n]\n[notes]\ntext = """[appearance]\ntheme = \\"unchanged\\"\n"""\n'
  const next = patchConfigToml(source, ['appearance', 'theme'], 'light')
  assert.equal(next, source.replace('theme = "dark"', 'theme = "light"'))
  const rebound = patchConfigToml(next, ['shortcuts', 'tabs.close'], [])
  assertTomlEqual(parse(rebound).shortcuts, { 'tabs.close': [] })
  assert.ok(rebound.includes('[notes]\ntext ='))
})

test('edits support dotted keys, inline tables, insertions, deletion and false values', () => {
  let source = 'appearance = { theme = "dark", other = true } # keep\n[actions]\ntab_to_activate = true\n'
  source = patchConfigToml(source, ['appearance', 'theme'], 'light')
  source = patchConfigToml(source, ['actions', 'tab_to_activate'], false)
  source = patchConfigToml(source, ['shortcuts', 'tabs.close'], [])
  source = patchConfigToml(source, ['actions', 'pinned'], ['tabs.close'])
  source = patchConfigToml(source, ['actions', 'tab_to_activate'], undefined)
  assertTomlEqual(parse(source).appearance, { theme: 'light', other: true })
  assertTomlEqual(parse(source).actions, { pinned: ['tabs.close'] })
  assert.ok(source.includes('# keep'))
  assert.equal(patchConfigToml('appearance.theme = "dark"\n', ['appearance', 'theme'], 'light'), 'appearance.theme = "light"\n')
})

test('one-time migration backs up original files and config wins thereafter', t => {
  const home = mkdtempSync(join(tmpdir(), 'radius-config-')); t.after(() => rmSync(home, { recursive: true, force: true }))
  const settings = join(home, 'settings.toml'), preferences = join(home, 'settings-preferences.json'), keys = join(home, 'keybindings.json')
  writeFileSync(settings, '# my chat\n[chat]\neffort = "high"\n')
  writeFileSync(preferences, JSON.stringify({ themePreference: 'dark', agentCompletionSound: true, hideOpenAIReasoningEvents: false, tabLayout: 'horizontal', agentHarnessModelCatalogs: { secret: 'runtime' } }))
  writeFileSync(keys, JSON.stringify({ platforms: { [process.platform]: { overrides: { 'tabs.close': null } } } }))
  const file = new RadiusConfigFile(join(home, 'config.toml'), [{ path: settings, kind: 'settings' }, { path: preferences, kind: 'preferences' }, { path: keys, kind: 'keybindings' }])
  const config = file.read()
  assert.equal(config.appearance?.theme, 'dark')
  assert.equal(config.preferences?.agent_completion_sound, true)
  assert.equal(config.preferences?.hide_reasoning_events, false)
  assert.equal(config.preferences?.tab_layout, 'sidebar')
  assert.equal(config.chat?.effort, 'high')
  assert.deepEqual(config.shortcuts?.['tabs.close'], [])
  assert.ok(!readFileSync(file.path, 'utf8').includes('runtime'))
  for (const path of [settings, preferences, keys]) assert.ok(existsSync(path + '.pre-config-toml.bak'))
  writeFileSync(settings, '[chat]\neffort = "low"')
  assert.equal(new RadiusConfigFile(file.path, [{ path: settings, kind: 'settings' }]).read().chat?.effort, 'high')
  rmSync(file.path)
  assert.equal(new RadiusConfigFile(file.path, [{ path: settings, kind: 'settings' }]).read().chat?.effort, undefined, 'a deliberate config reset must not reimport old stores')
})

test('first-run migration accepts plain empty and populated preference tables', t => {
  const home = mkdtempSync(join(tmpdir(), 'radius-first-run-config-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  for (const [index, lanes] of [{}, { codex: 'native', 'claude-code': 'local' }].entries()) {
    const preferences = join(home, `preferences-${index}.json`)
    const original = JSON.stringify({ agentHarnessActiveSetupLanes: lanes, themePreference: 'dark' })
    writeFileSync(preferences, original)
    const file = new RadiusConfigFile(join(home, `profile-${index}`, 'config.toml'), [{ path: preferences, kind: 'preferences' }])
    const config = file.read()
    assert.equal(file.diagnostic, null)
    assertTomlEqual(config.preferences?.agent_harness_active_setup_lanes, lanes)
    assert.equal(config.appearance?.theme, 'dark')
    assert.equal(readFileSync(preferences, 'utf8'), original)
    assert.equal(readFileSync(preferences + '.pre-config-toml.bak', 'utf8'), original)
    assertTomlEqual(new RadiusConfigFile(file.path).read().preferences?.agent_harness_active_setup_lanes, lanes)
  }
})

test('TOML table equality supports nested records and arrays without rewriting equivalent source', () => {
  const empty = patchConfigToml('', ['preferences', 'agent_harness_active_setup_lanes'], {})
  assertTomlEqual(parse(empty).preferences, { agent_harness_active_setup_lanes: {} })
  const source = '# untouched\n[preferences]\nlanes = [{ name = "native", enabled = false }, { name = "other", enabled = true }] # preserve\n'
  const lanes = [{ name: 'native', enabled: false }, Object.assign(Object.create(null), { name: 'other', enabled: true })]
  assert.equal(patchConfigToml(source, ['preferences', 'lanes'], lanes), source)
  const nested = { empty: {}, records: lanes, enabled: false, count: 0 }
  const inserted = patchConfigToml(source, ['preferences', 'nested'], nested)
  assertTomlEqual((parse(inserted).preferences as Record<string, unknown>).nested, structuredClone(nested))
  assert.ok(inserted.includes(source.slice(source.indexOf('lanes ='))))
  assert.equal(patchConfigToml(inserted, ['preferences', 'nested'], nested), inserted)
})

test('TOML table equality retains exact keys, scalar types and array order', () => {
  let source = '[preferences]\nvalue = { enabled = false, count = 0, labels = ["a", "b"], removed = "old" } # keep\n'
  const value = { enabled: 'false', count: '0', labels: ['b', 'a'], added: 'new' }
  source = patchConfigToml(source, ['preferences', 'value'], value)
  assertTomlEqual((parse(source).preferences as Record<string, unknown>).value, value)
  assert.ok(source.includes('# keep'))
  assert.throws(() => patchConfigToml('', ['preferences', 'value'], { count: -0 }), /Could not safely update/)
  assert.throws(() => patchConfigToml('', ['preferences', 'value'], { [Symbol('unrepresentable')]: true }), /Could not safely update/)
  assert.throws(() => patchConfigToml('', ['preferences', 'value'], new Map()), /Could not safely update/)
})

test('TOML semantic comparisons retain blocked configuration paths and fail closed', () => {
  for (const key of ['__proto__', 'prototype', 'constructor']) {
    assert.throws(() => patchConfigToml('', ['preferences', key], {}), /Invalid configuration path/)
    assert.throws(() => patchConfigToml('[preferences]\nvalue = { safe = true }\n', ['preferences', 'value'], { [key]: 'blocked' }), /Invalid configuration path/)
  }
  assert.throws(() => patchConfigToml('[preferences]\nvalue = "scalar"\n', ['preferences', 'value', 'child'], {}), /parent is not a table/)
  assert.throws(() => patchConfigToml('', ['preferences', 'value'], { absent: undefined }), /Unsupported TOML value/)
})

test('GUI object settings update and reset hand-written tables without touching siblings', () => {
  const source = '[profiles.default]\nname = "Work"\n[profiles.default.search_provider]\nid = "google" # engine\nname = "Google"\nsearchUrlTemplate = "https://example.com?q={searchTerms}"\n[notes]\ntext = "keep"\n'
  const provider = { id: 'example', name: 'Example', searchUrlTemplate: 'https://example.com/search?q={searchTerms}' }
  const next = patchConfigToml(source, ['profiles', 'default', 'search_provider'], provider)
  assertTomlEqual((parse(next).profiles as Record<string, Record<string, unknown>>).default.search_provider, provider)
  assert.ok(next.includes('# engine'))
  const cleared = patchConfigToml(next, ['profiles', 'default', 'search_provider'], undefined)
  assertTomlEqual(parse(cleared), { profiles: { default: { name: 'Work' } }, notes: { text: 'keep' } })
})

test('legacy retired conflict policies cannot block unrelated settings and profile migration', t => {
  const home = mkdtempSync(join(tmpdir(), 'radius-legacy-shortcuts-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const preferences = join(home, 'settings-preferences.json')
  const profiles = join(home, 'profiles.json')
  const keys = join(home, 'keybindings.json')
  writeFileSync(preferences, JSON.stringify({ themePreference: 'dark', agentCompletionSound: true }))
  writeFileSync(profiles, JSON.stringify({ profiles: [{ id: 'work', name: 'Work' }], defaultProfileId: 'work' }))
  const legacyKeys = JSON.stringify({ platforms: { [process.platform]: {
    overrides: { 'chat.toggle-side-panel': 'Command+Alt+C', 'tabs.close': null },
    conflictPolicies: {
      'chat.toggle-side-panel': 'website-first',
      'terminal.toggle': 'website-first',
      'tabs.close': 'prompt-after-website',
    },
  } } })
  writeFileSync(keys, legacyKeys)
  const file = new RadiusConfigFile(join(home, 'config.toml'), [
    { path: preferences, kind: 'preferences' },
    { path: keys, kind: 'keybindings' },
    { path: profiles, kind: 'profiles' },
  ])
  const config = file.read()
  assert.equal(file.diagnostic, null)
  assert.equal(config.appearance?.theme, 'dark')
  assert.equal(config.preferences?.agent_completion_sound, true)
  assertTomlEqual(config.profiles, { work: { name: 'Work' } })
  assertTomlEqual(config.browser, { default_profile: 'work' })
  assertTomlEqual(config.shortcuts, { 'tabs.close': [] })
  assertTomlEqual(config.shortcut_conflicts, {
    'terminal.split-down': 'website-first', 'tabs.close': 'prompt-after-website',
  })
  assert.equal(readFileSync(keys, 'utf8'), legacyKeys)
  assert.equal(readFileSync(keys + '.pre-config-toml.bak', 'utf8'), legacyKeys)
  file.update([{ path: ['appearance', 'theme'], value: 'light' }])
  assert.equal(new RadiusConfigFile(file.path).read().appearance?.theme, 'light')
  assert.throws(() => validateRadiusConfiguration({ shortcut_conflicts: {
    'chat.toggle-side-panel': 'website-first',
  } }), /Invalid shortcut conflict policy/, 'manual unknown IDs must still be rejected')
})

test('malformed manual edits retain last good config and cannot be overwritten by Settings', t => {
  const home = mkdtempSync(join(tmpdir(), 'radius-config-')); t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = new RadiusConfigFile(join(home, 'config.toml'))
  file.update([{ path: ['appearance', 'theme'], value: 'dark' }])
  writeFileSync(file.path, '[appearance]\ntheme = "unfinished')
  assert.equal(file.read(true).appearance?.theme, 'dark')
  assert.match(file.diagnostic!, /config.toml/)
  assert.throws(() => file.update([{ path: ['appearance', 'theme'], value: 'light' }]))
  assert.equal(readFileSync(file.path, 'utf8'), '[appearance]\ntheme = "unfinished')
  writeFileSync(file.path, '[appearance]\ntheme = "light"')
  assert.equal(file.read(true).appearance?.theme, 'light')
  assert.equal(file.diagnostic, null)
})

test('config validates action identities, URL safety, duplicates and shortcut ownership', () => {
  assert.throws(() => validateRadiusConfiguration({ shortcuts: { missing: ['Command+K'] } }), /Unknown shortcut/)
  assert.throws(() => validateRadiusConfiguration({ shortcuts: { 'tabs.close': ['X'] } }), /modifier/)
  assert.throws(() => validateRadiusConfiguration({ shortcuts: { 'tabs.close': ['Command+K'], 'tabs.next': ['Command+K'] } }), /conflict/)
  assert.throws(() => validateRadiusConfiguration({ shortcuts: { 'tabs.close': ['CommandOrControl+Shift+-'] } }), /page.zoom-out/)
  assert.throws(() => validateRadiusConfiguration({ actions: { custom: [{ id: 'custom.bad', label: 'Bad', command: 'browser.open-url', args: { url: 'javascript:alert(1)', target: 'new-tab' } }] } }), /HTTP/)
  assert.throws(() => validateRadiusConfiguration({ actions: { overrides: { 'tabs.close': { shortcuts: [] } } } }), /\[shortcuts\]/)
  assert.throws(() => validateRadiusConfiguration({ preferences: { enter_during_turn: 'interrupt' } }), /Invalid preferences.enter_during_turn/)
  assert.doesNotThrow(() => validateRadiusConfiguration({ preferences: { enter_during_turn: 'steer' } }))
  assert.doesNotThrow(() => validateRadiusConfiguration({ actions: { custom: [{ id: 'custom.dashboard', label: 'Dashboard', command: 'browser.open-url', args: { url: 'https://example.com', target: 'new-tab' } }] }, shortcuts: { 'custom.dashboard': ['Command+Alt+J'] } }))
})

test('config rejects Equals and Plus aliases assigned to different actions', () => {
  for (const policy of ['radius-first', 'website-first', 'prompt-after-website']) {
    for (const alias of ['Alt+=', 'Alt+Shift+=']) {
      assert.throws(() => validateRadiusConfiguration({
        shortcuts: { 'page.zoom-in': [alias], 'page.zoom-out': ['Alt+Plus'] },
        shortcut_conflicts: { 'page.zoom-in': policy, 'page.zoom-out': policy },
      }), /Shortcut conflict/)
    }
  }
})

test('config checks Equals and Plus aliases against default shortcut ownership', () => {
  for (const key of ['CommandOrControl+=', 'CommandOrControl+Shift+=', 'CommandOrControl+Plus']) {
    assert.throws(() => validateRadiusConfiguration({ shortcuts: { 'tabs.close': [key] } }), /page.zoom-in/)
  }
})

test('config permits physical Equals and Plus aliases for the same action without rewriting them', () => {
  const config = { shortcuts: { 'page.zoom-in': ['Alt+=', 'Alt+Shift+=', 'Alt+Plus'] } }
  const original = structuredClone(config)
  assert.doesNotThrow(() => validateRadiusConfiguration(config))
  assert.deepEqual(config, original)
})

test('retired terminal config becomes split bindings without invalidating settings or rewriting reads', t => {
  const home = mkdtempSync(join(tmpdir(), 'radius-terminal-config-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const source = '# keep my settings\nversion = 1\n[appearance]\ntheme = "dark"\n[shortcuts]\n"terminal.toggle" = ["Control+Alt+T"]\n[shortcut_conflicts]\n"terminal.toggle" = "website-first"\n[actions]\npinned = ["terminal.toggle", "terminal.split-down"]\n[actions.overrides."terminal.toggle"]\nlabel = "Toggle Terminal"\n'
  const migrated = migrateRetiredTerminalConfig(source, 'darwin')
  const parsed = parse(migrated)
  assertTomlEqual(parsed.shortcuts, { 'terminal.split-down': ['Command+J', 'Control+Alt+T'] })
  assertTomlEqual(parsed.shortcut_conflicts, { 'terminal.split-down': 'website-first' })
  assert.deepEqual((parsed.actions as { pinned: string[] }).pinned, ['terminal.split-down'])
  assert.ok(!migrated.includes('terminal.toggle'))
  assert.ok(!migrated.includes('Toggle Terminal'))
  assert.ok(migrated.includes('# keep my settings'))
  assert.equal(migrateRetiredTerminalConfig(migrated, 'darwin'), migrated)
  const file = new RadiusConfigFile(join(home, 'config.toml'))
  writeFileSync(file.path, source)
  assert.equal(file.read().appearance?.theme, 'dark')
  assert.equal(file.diagnostic, null)
  assert.equal(readFileSync(file.path, 'utf8'), source, 'Reading alone never rewrites user settings')
  file.update([{ path: ['appearance', 'theme'], value: 'light' }])
  assert.ok(!readFileSync(file.path, 'utf8').includes('terminal.toggle'))
  assert.ok(readFileSync(file.path, 'utf8').includes('# keep my settings'))
})

test('explicit split bindings or disabling take precedence over a retired terminal override', () => {
  for (const value of ['[]', '["Command+Alt+J"]']) {
    const source = `[shortcuts]\n"terminal.toggle" = ["Control+Alt+T"]\n"terminal.split-down" = ${value}\n`
    assertTomlEqual(parse(migrateRetiredTerminalConfig(source, 'darwin')).shortcuts,
      { 'terminal.split-down': value === '[]' ? [] : ['Command+Alt+J'] })
  }
  assertTomlEqual(parse(migrateRetiredTerminalConfig('[shortcuts]\n"terminal.toggle" = []\n', 'darwin')).shortcuts,
    { 'terminal.split-down': ['Command+J'] })
  assertTomlEqual(parse(migrateRetiredTerminalConfig('[shortcuts]\n"terminal.toggle" = []\n', 'linux')).shortcuts,
    { 'terminal.split-down': [] })
})

test('invalid legacy TOML preserves files, reports a diagnostic and can be repaired', t => {
  const home = mkdtempSync(join(tmpdir(), 'radius-config-')); t.after(() => rmSync(home, { recursive: true, force: true }))
  const legacy = join(home, 'settings.toml')
  writeFileSync(legacy, '[chat]\neffort = "unfinished')
  const file = new RadiusConfigFile(join(home, 'config.toml'), [{ path: legacy, kind: 'settings' }])
  assert.deepEqual(file.read(), {})
  assert.match(file.diagnostic!, /migrate/)
  assert.equal(existsSync(file.path), false)
  writeFileSync(legacy, '[chat]\neffort = "high"')
  assert.equal(file.read().chat?.effort, 'high')
})

test('watcher publishes manual edits and diagnostics without publishing invalid values', async t => {
  const home = mkdtempSync(join(tmpdir(), 'radius-config-')); t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = new RadiusConfigFile(join(home, 'config.toml'))
  const stop = file.startWatching(); t.after(stop)
  const event = () => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { unsubscribe(); reject(new Error('no config change event')) }, 3000)
    const unsubscribe = file.subscribe(() => { clearTimeout(timer); unsubscribe(); resolve() })
  })
  let changed = event()
  writeFileSync(file.path, '[appearance]\ntheme = "dark"\n')
  await changed
  assert.equal(file.read().appearance?.theme, 'dark')
  changed = event()
  writeFileSync(file.path, '[appearance]\ntheme = "invalid"\n')
  await changed
  assert.equal(file.read().appearance?.theme, 'dark')
  assert.match(file.diagnostic!, /appearance.theme/)
})

test('model favorites persist quoted identities and merge concurrent entry patches', async t => {
  const { mergeModelFavorites } = await import('../../src/shared/chat/model-favorites')
  const folder = mkdtempSync(join(tmpdir(), 'radius-favorites-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const file = new RadiusConfigFile(join(folder, 'config.toml'))
  const codex = JSON.stringify(['codex-bridge', 'codex-bridge/gpt-6', 'native'])
  const claude = JSON.stringify(['claude-code', 'claude-code/opus', null])
  const save = (patch: unknown) => {
    const current = file.read().preferences?.chat_model_favorites
    file.update([{ path: ['preferences', 'chat_model_favorites'], value: mergeModelFavorites(current, patch) }])
  }
  save({ [codex]: true })
  save({ [claude]: true })
  save({ [codex]: false })
  const stored = new RadiusConfigFile(file.path).read().preferences?.chat_model_favorites
  assertTomlEqual(stored, { [codex]: false, [claude]: true })
  assert.throws(() => validateRadiusConfiguration({ preferences: { chat_model_favorites: { bad: 'yes' } } }), /booleans/)
})
