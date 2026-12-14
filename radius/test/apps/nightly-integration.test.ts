import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const radius = fileURLToPath(new URL('../../', import.meta.url))

test('nightly suite runner retains Apps exactly once across all CI shards', () => {
  const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { SUITES, shard } from './scripts/run-test-suites.mjs';
    console.log(JSON.stringify({ suites: SUITES, shards: [1,2,3,4].map(i => shard(SUITES, i + '/4')) }));
  `], { cwd: radius, encoding: 'utf8' })) as { suites: string[]; shards: string[][] }
  assert.equal(result.suites.filter(name => name === 'apps').length, 1)
  assert.equal(result.shards.flat().filter(name => name === 'apps').length, 1)
  assert.deepEqual(result.shards.flat().sort(), [...result.suites].sort())
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.scripts.test, 'node scripts/run-test-suites.mjs')
  assert.match(pkg.scripts['test:apps'], /test\/apps\/\*\.test\.ts/)
})

test('Apps teardown participates in nightly quit diagnostics and disables admission before closing', () => {
  const source = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
  const cleanup = source.slice(source.indexOf('async function runAppQuitCleanup()'))
  assert.match(cleanup, /quitDiagnostics\.step\('radius-apps', \(\) => Promise\.resolve\(\)\.then\(async \(\) => \{\s*setRadiusAppsAutomationHandler\(undefined\)\s*await radiusAppsService\?\.close\(\)/)
  assert.match(cleanup, /quitDiagnostics\.step\('automation-server'/)
  assert.match(cleanup, /quitDiagnostics\.step\('browser-harness'/)
})
