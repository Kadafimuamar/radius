import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { builtinModules, createRequire, isBuiltin } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Build the trusted Node supervisor, not an app package. rootDir is the Radius
 * package directory (not the monorepo root). Relative outDir is rooted there.
 *
 * Build machines need packages/radius-cli's declared esbuild dev dependency,
 * plus Radius's pinned QuickJS dependencies. Missing tools/dependencies fail the
 * build: this helper never installs packages or leaves runtime externals behind.
 *
 * @param {{ rootDir?: string, outDir?: string }} [options]
 * @returns {Promise<{ outfile: string, inputs: string[], bytes: number }>}
 */
export async function buildAppWorker({ rootDir = defaultRoot, outDir = 'out/main' } = {}) {
  if (typeof rootDir !== 'string' || !rootDir.trim() || typeof outDir !== 'string' || !outDir.trim()) {
    throw new Error('[app-worker] rootDir and outDir must be non-empty directory paths')
  }
  const root = resolve(rootDir)
  const destination = resolve(root, outDir)
  const outfile = resolve(destination, 'app-worker.cjs')
  const toolManifest = resolve(root, '../packages/radius-cli/package.json')
  let build
  try {
    const manifest = JSON.parse(await readFile(toolManifest, 'utf8'))
    if (!manifest.devDependencies?.esbuild) throw new Error('esbuild is not declared')
    build = createRequire(toolManifest)('esbuild').build
    if (typeof build !== 'function') throw new Error('esbuild.build is unavailable')
  } catch (cause) {
    throw new Error(
      `[app-worker] Required build tool esbuild is unavailable from ${toolManifest}. ` +
      'Install workspace development dependencies, including packages/radius-cli devDependencies, before building Radius.',
      { cause },
    )
  }

  let result
  try {
    result = await build({
      absWorkingDir: root,
      entryPoints: [resolve(root, 'src/main/features/apps/worker-thread.ts')],
      outfile,
      bundle: true,
      packages: 'bundle',
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      splitting: false,
      sourcemap: false,
      // Node built-ins alone are runtime dependencies. In particular neither
      // QuickJS, its FFI, nor its singlefile WASM variant may be externalized.
      external: builtinModules.flatMap((name) => name.startsWith('node:') ? [name] : [name, `node:${name}`]),
      metafile: true,
      write: false,
      logLevel: 'silent',
    })
  } catch (cause) {
    throw new Error(`[app-worker] Could not compile the isolated worker: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
  }

  // Audit before writing anything, including when an esbuild/package upgrade
  // changes bundling behavior. The result must be one self-contained CJS file.
  const outputs = Object.values(result.metafile.outputs)
  if (result.outputFiles.length !== 1 || result.outputFiles[0].path !== outfile || outputs.length !== 1) {
    throw new Error('[app-worker] Expected exactly one app-worker.cjs output, with inline WASM and no auxiliary assets')
  }
  for (const output of outputs) {
    for (const dependency of output.imports) {
      if (!dependency.external || !isBuiltin(dependency.path)) {
        throw new Error(`[app-worker] Non-builtin runtime dependency is forbidden: ${dependency.path}`)
      }
    }
  }
  const inputs = Object.keys(result.metafile.inputs).map((name) => resolve(root, name))
  for (const name of ['quickjs-emscripten-core', '@jitl/quickjs-singlefile-cjs-release-sync']) {
    if (!inputs.some((path) => path.replaceAll('\\', '/').includes(`/node_modules/${name}/`))) {
      throw new Error(`[app-worker] Required QuickJS implementation was not bundled: ${name}`)
    }
  }

  // Publish atomically: a running dev app must never read half a rebuilt worker.
  // Even temporary outputs live exclusively inside the selected output dir.
  const temporary = resolve(destination, `.app-worker.${randomUUID()}.tmp`)
  await mkdir(destination, { recursive: true })
  try {
    await writeFile(temporary, result.outputFiles[0].contents, { flag: 'wx', mode: 0o644 })
    await rename(temporary, outfile)
  } finally {
    await rm(temporary, { force: true })
  }
  return { outfile, inputs, bytes: result.outputFiles[0].contents.byteLength }
}

function invokedDirectly() {
  try {
    // Node canonicalizes import.meta.url, while argv can retain a symlink (for
    // example macOS /var -> /private/var). Importing this helper remains inert.
    return Boolean(process.argv[1]) && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch { return false }
}

if (invokedDirectly()) {
  try {
    const { values } = parseArgs({
      options: { 'root-dir': { type: 'string' }, 'out-dir': { type: 'string' }, help: { type: 'boolean' } },
      strict: true,
      allowPositionals: false,
    })
    if (values.help) {
      console.log('Usage: node scripts/build-app-worker.mjs [--root-dir <radius-directory>] [--out-dir <output-directory>]')
      console.log('Default: this Radius checkout\'s out/main/app-worker.cjs; esbuild must be installed for packages/radius-cli.')
    } else {
      const result = await buildAppWorker({ rootDir: values['root-dir'], outDir: values['out-dir'] })
      console.log(`[app-worker] Built ${result.outfile} (${result.bytes} bytes)`)
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
