import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { build as viteBuild } from 'vite'
import { createAppWorkerPlugin } from '../../build/app-worker-plugin.ts'
import type { QuickJsAppWorkerExecutor } from '../../src/main/features/apps/worker-executor.ts'

const radiusRoot = fileURLToPath(new URL('../..', import.meta.url))
const run = promisify(execFile)
const { buildAppWorker } = await import(new URL('../../scripts/build-app-worker.mjs', import.meta.url).href) as {
  buildAppWorker(options?: { rootDir?: string; outDir?: string }): Promise<{ outfile: string; inputs: string[]; bytes: number }>
}

async function fixture(t: TestContext, tools = true) {
  const directory = await mkdtemp(join(tmpdir(), 'radius-app-worker-build-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const rootDir = join(directory, 'repo/radius')
  for (const path of [
    'src/main/features/apps/worker-thread.ts', 'src/main/features/apps/worker-executor.ts',
    'src/shared/apps/contract.ts', 'scripts/build-app-worker.mjs',
  ]) {
    await mkdir(dirname(join(rootDir, path)), { recursive: true })
    await copyFile(join(radiusRoot, path), join(rootDir, path))
  }
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(join(radiusRoot, 'node_modules'), join(rootDir, 'node_modules'), linkType)
  if (tools) {
    await mkdir(join(directory, 'repo/packages'), { recursive: true })
    await symlink(join(radiusRoot, '../packages/radius-cli'), join(directory, 'repo/packages/radius-cli'), linkType)
  }
  return { directory, rootDir }
}

async function files(root: string, current = root): Promise<string[]> {
  const result: string[] = []
  for (const item of await readdir(current, { withFileTypes: true })) {
    const path = join(current, item.name)
    if (item.isDirectory()) result.push(...await files(root, path))
    else if (item.isFile()) result.push(relative(root, path))
    // Do not follow the fixture's dependency symlinks out of its isolated tree.
  }
  return result.sort()
}

test('build helper emits only one self-contained worker in the requested output directory', async (t) => {
  const { rootDir, directory } = await fixture(t)
  const previous = await files(directory)
  const outDir = join(directory, 'only-output')
  const result = await buildAppWorker({ rootDir, outDir })
  assert.equal(result.outfile, join(outDir, 'app-worker.cjs'))
  assert.ok(result.bytes > 0)
  assert.ok(result.inputs.some((path) => path.includes('quickjs-emscripten-core')))
  assert.ok(result.inputs.some((path) => path.includes('quickjs-singlefile-cjs-release-sync')))
  assert.deepEqual((await files(directory)).filter((path) => !previous.includes(path)), [join('only-output', 'app-worker.cjs')])
})

test('Vite final output.dir override wins and default executor resolution runs the built sibling worker', async (t) => {
  const { rootDir, directory } = await fixture(t)
  const previous = await files(directory)
  const outDir = join(directory, 'actual-output')
  await viteBuild({
    configFile: false, envFile: false, root: rootDir, logLevel: 'silent',
    plugins: [createAppWorkerPlugin()],
    build: {
      ssr: join(rootDir, 'src/main/features/apps/worker-executor.ts'),
      outDir: join(directory, 'unused-config-output'), emptyOutDir: false, minify: false,
      rollupOptions: { output: { dir: outDir, entryFileNames: 'main.mjs', format: 'es' } },
    },
  })
  assert.deepEqual((await files(directory)).filter((path) => !previous.includes(path)), [join('actual-output', 'app-worker.cjs'), join('actual-output', 'main.mjs')])
  const module = await import(pathToFileURL(join(outDir, 'main.mjs')).href) as {
    QuickJsAppWorkerExecutor: new () => QuickJsAppWorkerExecutor
  }
  const executor = new module.QuickJsAppWorkerExecutor()
  const result = await executor.execute({
    modules: { 'worker.js': `export async function run(input, context) { return await context.host.call('echo', input); }` },
    entry: 'worker.js', exportName: 'run', input: { answer: 42 },
    metadata: { runId: 'build-smoke', installationId: 'installation', configuration: {}, logicalTime: '2026-11-16T00:00:00Z' },
    deadlineMs: Date.now() + 10_000,
  }, async (_method, input) => input, new AbortController().signal)
  assert.deepEqual(result, { answer: 42 })
  assert.equal(executor.activeWorkerCount, 0)
})

test('CLI defaults to its own Radius root from another cwd and supports explicit out-dir', async (t) => {
  const { rootDir, directory } = await fixture(t)
  const script = join(rootDir, 'scripts/build-app-worker.mjs')
  const previous = await files(directory)
  const result = await run(process.execPath, [script], { cwd: directory })
  assert.match(result.stdout, /Built .*app-worker\.cjs/)
  assert.deepEqual((await files(directory)).filter((path) => !previous.includes(path)), [join('repo', 'radius', 'out', 'main', 'app-worker.cjs')])
  await run(process.execPath, [script, '--out-dir', 'custom-output'], { cwd: directory })
  assert.deepEqual(await readdir(join(rootDir, 'custom-output')), ['app-worker.cjs'])
})

test('missing declared esbuild devtool rejects loudly without output or auto-install', async (t) => {
  const { rootDir, directory } = await fixture(t, false)
  const previous = await files(directory)
  await assert.rejects(buildAppWorker({ rootDir, outDir: join(directory, 'output') }), /Required build tool esbuild is unavailable.*packages[/\\]radius-cli/)
  await assert.rejects(run(process.execPath, [join(rootDir, 'scripts/build-app-worker.mjs')], { cwd: directory }), (error: Error & { code?: number; stderr?: string }) => {
    assert.equal(error.code, 1)
    assert.match(error.stderr ?? '', /Required build tool esbuild is unavailable/)
    return true
  })
  assert.deepEqual(await files(directory), previous)
})

test('compile failure does not replace an earlier artifact and rejects the Vite build', async (t) => {
  const { rootDir, directory } = await fixture(t)
  const outDir = join(directory, 'output')
  await mkdir(outDir)
  await writeFile(join(outDir, 'app-worker.cjs'), 'old artifact')
  await writeFile(join(rootDir, 'src/main/features/apps/worker-thread.ts'), 'export const = broken syntax')
  await assert.rejects(buildAppWorker({ rootDir, outDir }), /Could not compile the isolated worker/)
  assert.equal(await readFile(join(outDir, 'app-worker.cjs'), 'utf8'), 'old artifact')
  assert.deepEqual(await readdir(outDir), ['app-worker.cjs'])
  await assert.rejects(viteBuild({
    configFile: false, envFile: false, root: rootDir, logLevel: 'silent',
    plugins: [createAppWorkerPlugin()],
    build: {
      ssr: join(rootDir, 'src/main/features/apps/worker-executor.ts'),
      outDir, emptyOutDir: false, minify: false,
      rollupOptions: { output: { entryFileNames: 'main.mjs' } },
    },
  }), /Could not compile the isolated worker/)
})
