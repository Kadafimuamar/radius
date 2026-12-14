import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { parse } from 'smol-toml'

type RegistryModule = typeof import('../../src/main/features/profiles/registry/profile-registry')
  & Pick<typeof import('../../src/main/lib/persistence/deferred-json-file'), 'flushDeferredJsonWrites'>
  & Pick<typeof import('../../src/main/features/profiles/registry/profile-store'), 'scheduleProfileRuntimeState'>

// Bundle the real registry, store and config modules; only Electron's app path is faked.
async function loadRegistry(userData: string): Promise<RegistryModule> {
  const root = resolve(import.meta.dirname, '../..')
  const esbuild = createRequire(import.meta.resolve('vite'))('esbuild')
  const bundle = await esbuild.build({
    stdin: { contents: `export * from './src/main/features/profiles/registry/profile-registry';
      export { scheduleProfileRuntimeState } from './src/main/features/profiles/registry/profile-store';
      export { flushDeferredJsonWrites } from './src/main/lib/persistence/deferred-json-file'`, resolveDir: root },
    bundle: true, write: false, platform: 'node', format: 'cjs', tsconfig: join(root, 'tsconfig.node.json'), logLevel: 'silent',
    plugins: [{ name: 'test-electron', setup(build: { onResolve: (options: { filter: RegExp }, callback: (args: { path: string }) => unknown) => void; onLoad: (options: { filter: RegExp; namespace: string }, callback: (args: { path: string }) => unknown) => void }) {
      build.onResolve({ filter: /^(electron|@sentry\/.*)$/ }, args => ({ path: args.path, namespace: 'fixture' }))
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: args.path === 'electron'
        ? `module.exports={app:{getPath:()=>${JSON.stringify(userData)}},shell:{},session:{}};`
        : 'module.exports = new Proxy({}, {get: () => () => undefined});' }))
    } }],
  })
  const module = { exports: {} }
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(join(root, 'package.json')), module, module.exports)
  return module.exports as RegistryModule
}

test('markOpened persists runtime metadata without synchronizing profile preferences', async t => {
  const home = mkdtempSync(join(tmpdir(), 'radius-profile-runtime-'))
  const userData = join(home, 'user-data'); mkdirSync(userData)
  const oldHome = process.env.RADIUS_HOME; process.env.RADIUS_HOME = home
  t.after(() => { if (oldHome === undefined) delete process.env.RADIUS_HOME; else process.env.RADIUS_HOME = oldHome; rmSync(home, { recursive: true, force: true }) })
  const configPath = join(home, 'config.toml')
  const storePath = join(userData, 'browser-shell-profiles.json')
  writeFileSync(configPath, '[browser]\ndefault_profile = "work"\n\n[profiles.work]\nname = "Current config name"\n\n[profiles.personal]\nname = "Personal"\n')
  writeFileSync(storePath, JSON.stringify({ version: 1, profiles: [
    { id: 'work', name: 'Old cached name', avatar: '', partition: 'persist:work', createdAtMs: 1 },
    { id: 'personal', name: 'Personal', avatar: '', partition: 'persist:personal', createdAtMs: 2 },
  ] }))
  const module = await loadRegistry(userData)
  const registry = module.createProfileRegistry()
  const config = readFileSync(configPath, 'utf8')
  const before = readFileSync(storePath, 'utf8')

  for (let i = 1; i < 123; i++) registry.markOpened('work', i)
  assert.equal(registry.markOpened('work', 123)?.name, 'Current config name')
  assert.equal(readFileSync(storePath, 'utf8'), before, 'selection performs no synchronous filesystem write')
  await module.flushDeferredJsonWrites()
  assert.equal(readFileSync(configPath, 'utf8'), config, 'opening a profile must not rewrite preferences')
  const stored = JSON.parse(readFileSync(storePath, 'utf8')) as { profiles: Array<Record<string, unknown>> }
  assert.equal(stored.profiles.find(profile => profile.id === 'work')?.lastOpenedAtMs, 123)
  assert.equal(stored.profiles.find(profile => profile.id === 'personal')?.lastOpenedAtMs, undefined)
  assert.equal(registry.markOpened('missing', 456), null)

  writeFileSync(storePath, 'sentinel')
  registry.markOpened('work', 123)
  assert.equal(readFileSync(storePath, 'utf8'), 'sentinel', 'unchanged metadata needs no write')

  registry.markOpened('work', 456)
  registry.renameProfile('work', 'New name')
  const renamed = readFileSync(storePath, 'utf8')
  await module.flushDeferredJsonWrites()
  assert.equal(readFileSync(storePath, 'utf8'), renamed, 'queued metadata must not undo a newer explicit edit')
  const profiles = parse(readFileSync(configPath, 'utf8')).profiles as Record<string, { name?: string }>
  assert.equal(profiles.work?.name, 'New name', 'actual preference edits retain the normal save path')

  let snapshots = 0
  for (let i = 0; i < 123; i++) module.scheduleProfileRuntimeState(() => {
    snapshots++
    return { version: 1, profiles: registry.listProfiles() }
  })
  assert.equal(snapshots, 0, 'profile projection itself stays off the input path')
  await module.flushDeferredJsonWrites()
  assert.equal(snapshots, 1, 'rapid changes materialize only the latest complete catalog')
  const final = JSON.parse(readFileSync(storePath, 'utf8')) as { profiles: Array<Record<string, unknown>> }
  assert.equal(final.profiles.find(profile => profile.id === 'work')?.lastOpenedAtMs, 456)
  assert.equal(final.profiles.find(profile => profile.id === 'work')?.name, undefined, 'preferences remain in config')
})
