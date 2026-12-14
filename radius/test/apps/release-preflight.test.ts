import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { assessAppsReleaseBuild } from '../../scripts/apps-release-preflight.mjs'

test('the main test entrypoint includes Apps after the Turbo CI migration', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.scripts.test, 'node scripts/run-test-suites.mjs')
  const runner = readFileSync(new URL('../../scripts/run-test-suites.mjs', import.meta.url), 'utf8')
  assert.match(runner, /export const SUITES = \[\s*'apps'/)
  assert.equal(pkg.scripts['apps:release-preflight'], 'node scripts/apps-release-preflight.mjs')
})

function fixture() {
  const sha = 'a'.repeat(40)
  return {
    expectedCommit: sha, sourceCommit: sha, sourceFingerprint: 'v2:fixture',
    worktreeRoot: '/lane', executable: '/lane/src/out/Release/Electron',
    binaryStat: { size: 100, mtimeMs: 1_000 }, argsGnFingerprint: 'sha256:fixture', now: 3_000,
    receipt: { schemaVersion: 2, worktreeRoot: '/lane', completedAt: new Date(2_000).toISOString(),
      source: { fullCommit: sha, fingerprint: 'v2:fixture' },
      build: { argsGnFingerprint: 'sha256:fixture' },
      binary: { path: '/lane/src/out/Release/Electron', size: 100, mtimeMs: 1_000 } },
    gnArgs: { is_official_build: 'true', is_debug: 'false', is_component_build: 'false',
      dcheck_always_on: 'false', chrome_pgo_phase: '2',
      v8_builtins_profiling_log_file: '"//electron/build/pgo_profiles/electron-v8-builtins.profile"' },
  }
}

test('Release admission never implies signing, package or production qualification', () => {
  assert.deepEqual(assessAppsReleaseBuild(fixture()), { readyForUnsignedPackaging: true,
    blockers: [], signingValidated: false, packageValidated: false, productionReady: false })
})

for (const [key, value] of Object.entries({ is_official_build: 'false', is_debug: 'true',
  is_component_build: 'true', dcheck_always_on: 'true', chrome_pgo_phase: '0',
  v8_builtins_profiling_log_file: '"default"' })) {
  test(`Release admission rejects effective ${key}=${value} regardless of output name`, () => {
    const f = fixture(); f.gnArgs[key as keyof typeof f.gnArgs] = value
    assert.equal(assessAppsReleaseBuild(f).readyForUnsignedPackaging, false)
  })
}

for (const [name, mutate] of [
  ['short source commit', (f: ReturnType<typeof fixture>) => { f.expectedCommit = 'aaaaaaa' }],
  ['another source commit', (f: ReturnType<typeof fixture>) => { f.receipt.source.fullCommit = 'b'.repeat(40) }],
  ['source drift', (f: ReturnType<typeof fixture>) => { f.sourceFingerprint = 'changed' }],
  ['foreign lane', (f: ReturnType<typeof fixture>) => { f.receipt.worktreeRoot = '/other' }],
  ['GN drift', (f: ReturnType<typeof fixture>) => { f.argsGnFingerprint = 'changed' }],
  ['binary replacement', (f: ReturnType<typeof fixture>) => { f.binaryStat.size++ }],
  ['binary rewrite', (f: ReturnType<typeof fixture>) => { f.binaryStat.mtimeMs++ }],
  ['future completion', (f: ReturnType<typeof fixture>) => { f.receipt.completedAt = new Date(4_000).toISOString() }],
] as const) {
  test(`Release admission rejects ${name}`, () => {
    const f = fixture(); mutate(f)
    assert.equal(assessAppsReleaseBuild(f).readyForUnsignedPackaging, false)
  })
}
