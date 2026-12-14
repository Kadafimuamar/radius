import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const require = createRequire(import.meta.url)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const { build } = createRequire(require.resolve('electron-vite'))('esbuild')

test('imported account Spaces preserve native sessions and account isolation across restart', {
  skip: process.env.RADIUS_IMPORT_FIDELITY_E2E !== '1', timeout: 120_000,
}, async () => {
  const electron = process.env.RADIUS_ELECTRON_EXEC_PATH
  assert.ok(electron && electron.startsWith('/'), 'Pass the exact lane from make radius-electron-env')
  const dir = mkdtempSync(join(tmpdir(), 'radius-import-fidelity-'))
  const outfile = join(dir, 'fixture.cjs')
  await build({ entryPoints: [join(root, 'test/profiles/fixtures/browser-import-fidelity-electron.ts')], outfile,
    bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'], tsconfig: join(root, 'tsconfig.test.json'),
    plugins: [{ name: 'isolated-import-registry', setup(builder) {
      builder.onResolve({ filter: /(?:^|\/)profile-registry$/ }, () => ({ path: 'profiles', namespace: 'fixture' }))
      builder.onResolve({ filter: /(?:^|\/)space-store$/ }, () => ({ path: 'spaces', namespace: 'fixture' }))
      builder.onResolve({ filter: /(?:^|\/)tab-session-monitor$/ }, () => ({ path: 'monitor', namespace: 'fixture' }))
      builder.onResolve({ filter: /^@main\/lib\/observability\/operation$/ }, () => ({ path: 'operation', namespace: 'fixture' }))
      builder.onLoad({ filter: /^operation$/, namespace: 'fixture' }, () => ({
        loader: 'js', contents: 'export const observeSyncOperation = (_name, run) => run()',
      }))
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ loader: 'js', contents: args.path === 'profiles'
        ? 'export const getProfileRegistry = () => globalThis.__importFixtureProfiles'
        : args.path === 'spaces' ? 'export const getSpaceRegistry = () => globalThis.__importFixtureSpaces'
          : 'export const reportTabSessionSuccess = () => {}; export const reportTabSessionFailure = (...args) => { console.error("Native session failure:", ...args) }',
      }))
    } }],
  })
  for (const phase of ['seed', 'restart']) {
    const env = { ...process.env, RADIUS_IMPORT_FIDELITY_DIR: dir, RADIUS_IMPORT_FIDELITY_PHASE: phase,
      ELECTRON_EARLY_REGISTER_SCHEMES: JSON.stringify([{ scheme: 'radius', privileges: { standard: true, secure: true } }]) }
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(electron, [outfile, '--use-mock-keychain', '--disable-background-networking'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', data => { output += data })
    child.stderr.on('data', data => { output += data })
    const timeout = setTimeout(() => child.kill('SIGKILL'), 50_000)
    let code
    try { code = await new Promise((done, reject) => { child.once('error', reject); child.once('exit', done) }) }
    finally { clearTimeout(timeout) }
    writeFileSync(join(dir, `${phase}.log`), output)
    assert.ok(existsSync(join(dir, `${phase}.json`)), `${dir}: fixture exited without a report (${code}): ${output}`)
    const report = JSON.parse(readFileSync(join(dir, `${phase}.json`), 'utf8'))
    assert.equal(code, 0, `${dir}: ${report.error || output}`)
    assert.equal(report.passed, true)
    assert.deepEqual(report.accountATabs, [40, 40])
    assert.deepEqual(report.accountBTabs, [3])
    if (phase === 'restart') assert.equal(report.reusedSpaces, 3)
    console.log(JSON.stringify({ evidence: dir, ...report }))
  }
})
