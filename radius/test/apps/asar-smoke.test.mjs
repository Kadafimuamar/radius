import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { closeSync, openSync, writeFileSync, writeSync } from 'node:fs'
import { copyFile, cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import console from 'node:console'
import { setTimeout, clearTimeout } from 'node:timers'
import { finished } from 'node:stream/promises'

const require = createRequire(import.meta.url)
const options = { skip: process.platform !== 'darwin' || process.env.RADIUS_RUN_APPS_ASAR_SMOKE !== '1', timeout: 60_000 }
async function runFixture(workerOnly) {
  const root = resolve(import.meta.dirname, '../..')
  assert.ok(process.env.RADIUS_APPS_REPOSITORY)
  const electron = process.env.RADIUS_ELECTRON_EXEC_PATH || require('electron')
  const dir = await mkdtemp(join(tmpdir(), 'radius-apps-asar-'))
  const source = join(dir, 'source'); await mkdir(source)
  const { build } = createRequire(join(root, '../packages/radius-cli/package.json'))('esbuild')
  const builder = createRequire(require.resolve('electron-builder/package.json'))
  const { createPackage } = createRequire(builder.resolve('app-builder-lib/package.json'))('@electron/asar')
  await build({ absWorkingDir: root, bundle: true, platform: 'node', format: 'esm',
    tsconfig: 'tsconfig.test.json', outfile: join(source, 'services.mjs'), external: ['electron'],
    stdin: { resolveDir: root, contents: `
      export { RadiusAppRuntime } from './src/main/features/apps/runtime.ts';
      export { QuickJsAppWorkerExecutor } from './src/main/features/apps/worker-executor.ts';
      export { RadiusAppViewHost } from './src/main/features/apps/app-view-host.ts';
    ` } })
  for (const [from, to] of [['out/main/app-worker.cjs', 'app-worker.cjs'], ['out/preload/apps.js', 'apps.js'], ['out/preload/apps-admin.js', 'apps-admin.js']]) {
    await copyFile(join(root, from), join(source, to))
  }
  await copyFile(join(import.meta.dirname, 'fixtures/asar/main.mjs'), join(source, 'main.mjs'))
  await writeFile(join(source, 'package.json'), JSON.stringify({ type: 'module', main: 'main.mjs' }))
  for (const slug of ['reading-queue', 'scheduled-report-lab']) {
    await cp(join(process.env.RADIUS_APPS_REPOSITORY, 'apps', slug, 'bundle'), join(dir, slug), { recursive: true })
  }
  const archive = join(dir, 'app.asar')
  // This ASAR version returns the writer before all member bytes are flushed.
  await finished(await createPackage(source, archive), { cleanup: true })
  const logPath = join(dir, 'electron.log')
  const log = openSync(logPath, 'w')
  const identity = { parentPid: process.pid, executable: electron, archive, cwd: dir,
    mode: workerOnly ? 'worker' : 'view', logPath, phasesPath: join(dir, 'phases.jsonl'), timeoutMs: 40_000 }
  console.log(`Apps ASAR evidence (launching): ${dir}`)
  // A dedicated holder-backed archive fixture, not Radius authentication or a
  // signed product. No inherited credentials, user settings, or visible windows.
  let child, timer, result, output = ''
  const capture = data => {
    writeSync(log, data)
    output = (output + data).slice(-64_000)
  }
  try {
    child = spawn(electron, [archive, '--use-mock-keychain', '--disable-background-networking'], {
      cwd: dir, env: { PATH: process.env.PATH, HOME: dir, CFFIXED_USER_HOME: dir,
        TMPDIR: process.env.TMPDIR || tmpdir(), RADIUS_APPS_ASAR_DIR: dir,
        RADIUS_APPS_ASAR_WORKER_ONLY: workerOnly ? '1' : '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', capture)
    child.stderr.on('data', capture)
    result = await new Promise((done, fail) => {
      child.once('spawn', () => {
        Object.assign(identity, { pid: child.pid, spawnedAt: new Date().toISOString() })
        writeFileSync(join(dir, 'process.json'), JSON.stringify(identity, null, 2))
        console.log(`Apps ASAR process: ${JSON.stringify(identity)}`)
      })
      child.once('exit', (exitCode, exitSignal) => {
        Object.assign(identity, { exitCode, exitSignal, exitedAt: new Date().toISOString() })
        writeFileSync(join(dir, 'process.json'), JSON.stringify(identity, null, 2))
      })
      // Wait for captured pipe output, but never past the original 40s deadline.
      child.once('close', (code, signal) => done({ code, signal }))
      child.once('error', fail)
      timer = setTimeout(() => {
        identity.timedOut = true
        writeFileSync(join(dir, 'process.json'), JSON.stringify(identity, null, 2))
        capture(`[apps-asar] parent timeout: ${JSON.stringify(identity)}\n`)
        child.kill('SIGKILL')
        fail(new Error(`ASAR ${identity.mode} fixture exceeded 40000ms; evidence: ${dir}\n${output}`))
      }, 40_000)
    })
  } finally {
    clearTimeout(timer)
    // Only this child handle is signalled. Close our pipe ends even if an
    // unhealthy descendant holds them open; cleanup cannot await them forever.
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    child?.stdout.removeListener('data', capture); child?.stderr.removeListener('data', capture)
    child?.stdout.destroy(); child?.stderr.destroy()
    closeSync(log)
  }
  assert.equal(result.code, 0, `signal=${result.signal}; evidence=${dir}\n${output}`)
  const report = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8'))
  assert.equal(report.passed, true, JSON.stringify(report))
  assert.equal(report.hiddenOnly, true)
  assert.equal(report.archiveWorker, true)
  if (!workerOnly) { assert.equal(report.archivePreload, true); assert.equal(report.nativeTabs, true) }
}
test('actual ASAR QuickJS worker persists state in the production runtime', options, () => runFixture(true))
test('actual ASAR preloads and admission work in hidden native app tabs', options, () => runFixture(false))
