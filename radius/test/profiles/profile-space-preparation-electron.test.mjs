import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { join, resolve } from 'node:path'
import test from 'node:test'

test('native preparation composes with the production Space controller and presentation owner', {
  skip: process.platform !== 'darwin' || !process.env.RADIUS_ELECTRON_EXEC_PATH,
  timeout: 90_000,
}, async () => {
  const radius = resolve(import.meta.dirname, '../..')
  const require = createRequire(import.meta.url)
  const { build } = createRequire(require.resolve('vite/package.json'))('esbuild')
  const dir = await mkdtemp(join(tmpdir(), 'radius-space-preparation-'))
  try {
    await build({ stdin: { contents: `
      export { ProfileSpacesController } from './src/main/features/profiles/window-manager/profile-spaces-controller';
      export { StableProfileSpacePresentation } from './src/main/features/profiles/window-manager/stable-profile-space-presentation';
      export { BrowserSurfaceRegistry } from './src/main/features/profiles/window-manager/browser-surface-registry';`,
    resolveDir: radius, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs',
    external: ['electron'], tsconfig: join(radius, 'tsconfig.test.json'), outfile: join(dir, 'space-preparation-runtime.cjs') })
    await copyFile(join(import.meta.dirname, 'fixtures/profile-space-preparation-electron.cjs'), join(dir, 'fixture.cjs'))
    const env = { ...process.env, PERF_PROFILE: join(dir, 'profile'), PERF_OUTPUT: dir }
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawnSync(resolve(process.env.RADIUS_ELECTRON_EXEC_PATH), [join(dir, 'fixture.cjs'),
      '--use-mock-keychain', '--disable-background-networking'], { env, encoding: 'utf8', timeout: 75_000 })
    assert.equal(child.status, 0, `${child.error ?? ''}\n${child.stdout}\n${child.stderr}`)
    const report = JSON.parse(await readFile(join(dir, 'space-preparation-consumer.json'), 'utf8'))
    assert.equal(report.passed, true)
    assert.equal(report.warmSwitches, 36)
    assert.equal(report.distinctRetainedDocuments, 3)
    assert.equal(report.rollbackPassed && report.closeVetoPassed && report.replacementPassed, true)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
