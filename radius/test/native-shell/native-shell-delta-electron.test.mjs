import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import test from 'node:test'

test('revisioned native shell updates cross the real addon and recover after a missed cursor', {
  skip: process.platform !== 'darwin' || !process.env.RADIUS_ELECTRON_EXEC_PATH,
  timeout: 90_000,
}, async () => {
  assert.match(execFileSync('/usr/sbin/sysctl', ['-n', 'hw.model'], { encoding: 'utf8' }), /^VirtualMac/,
    'Run this native integration in a dedicated Tart guest')
  const root = resolve(import.meta.dirname, '../..')
  const run = await mkdtemp(join(tmpdir(), 'radius-shell-delta-'))
  const require = createRequire(join(root, 'package.json'))
  const { build } = createRequire(require.resolve('vite/package.json'))('esbuild')
  const runtime = join(run, 'runtime.cjs')
  await build({ stdin: { contents: `
    export { nativeShellStateDelta, writeNativeShellState } from './src/main/features/native-shell/native-shell-state-update';
    export { sanitizeNativeBrowserShellState } from './src/shared/native-shell/sanitize';
  `, resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs',
  tsconfig: join(root, 'tsconfig.test.json'), outfile: runtime })
  const env = { ...process.env, RADIUS_SHELL_DELTA_RUNTIME: runtime, RADIUS_SHELL_DELTA_OUTPUT: run,
    RADIUS_NATIVE_SIDEBAR_PREFERENCES_SUITE: `RadiusShellDelta.${process.pid}` }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawnSync(env.RADIUS_ELECTRON_EXEC_PATH,
    [join(import.meta.dirname, 'fixtures/native-shell-delta-electron.cjs'), '--use-mock-keychain'],
    { env, encoding: 'utf8', timeout: 60_000 })
  assert.equal(child.status, 0, child.stderr || child.error?.message)
  const report = JSON.parse(await readFile(join(run, 'shell-delta.json'), 'utf8'))
  assert.equal(report.passed, true)
  assert.deepEqual(report.updateKinds, ['tab-delta-v1', 'tab-delta-v1', 'tab-delta-v1',
    'tab-delta-v1', 'full', 'tab-delta-v1'])
})
