import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFile, mkdir, writeFile, rm, rename, lstat } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const repoRoot = resolve(packageRoot, '../..')
const require = createRequire(join(repoRoot, 'radius/package.json'))
const esbuild = createRequire(join(repoRoot, 'packages/radius-cli/package.json'))('esbuild')
const ts = require('typescript')
const sources = {
  'types/contract.d.ts': 'radius/src/shared/apps/contract.ts',
  'types/manifest.d.ts': 'radius/src/shared/apps/manifest.ts',
  'types/release-verification.d.ts': 'radius/src/main/features/apps/release-verification.ts',
  'types/revocation.d.ts': 'radius/src/main/features/apps/revocation.ts',
  'view.d.ts': 'packages/radius-app-sdk/src/view.ts',
  'index.d.ts': 'packages/radius-app-sdk/src/index.ts',
  'release.d.ts': 'packages/radius-app-sdk/src/release.ts',
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export async function exportAppSdk(outPath) {
  const out = resolve(outPath)
  try { await lstat(out); throw new Error('SDK output already exists') } catch (error) { if (error.code !== 'ENOENT') throw error }
  const inputs = Object.fromEntries(await Promise.all(Object.entries(sources).map(async ([output, source]) => [output, { text: await readFile(join(repoRoot, source), 'utf8'), fileName: source }])))
  const pkg = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
  const license = await readFile(join(packageRoot, 'LICENSE'))
  if (!license.toString('utf8').trim()) throw new Error('Public SDK requires its license text')
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim()
  const sourceTreeDirty = Boolean(execFileSync('git', ['status', '--porcelain', '--', ...Object.values(sources), 'packages/radius-app-sdk'], { cwd: repoRoot, encoding: 'utf8' }).trim())
  const generated = new Map()
  const build = await esbuild.build({
    absWorkingDir: repoRoot, entryPoints: { index: join(packageRoot, 'src/index.ts'), release: join(packageRoot, 'src/release.ts') },
    bundle: true, splitting: true, format: 'esm', platform: 'node', target: 'es2022',
    outdir: 'sdk-output', write: false, sourcemap: false, metafile: true,
    banner: { js: '// Generated public Radius Apps SDK. See SOURCE.json; update upstream, not this file.' },
  })
  for (const input of Object.keys(build.metafile.inputs)) if (!Object.values(sources).includes(input)) throw new Error(`Unexpected SDK dependency: ${input}`)
  for (const file of build.outputFiles) generated.set(relative(resolve(repoRoot, 'sdk-output'), file.path), file.contents)

  const bySource = new Map(Object.entries(sources).map(([output, input]) => [resolve(repoRoot, input), output]))
  const rootNames = [...bySource.keys()]
  const program = ts.createProgram(rootNames, {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, skipLibCheck: true,
    declaration: true, emitDeclarationOnly: true, outDir: join(repoRoot, '.sdk-types'),
    types: [], lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
  })
  const replaceImport = (from, imported) => {
    const resolved = resolve(dirname(from), imported + '.ts')
    const mapped = bySource.get(resolved)
    if (!mapped) throw new Error(`Unexpected declaration import ${imported}`)
    let rel = relative(dirname(bySource.get(from)), mapped).replace(/\.d\.ts$/, '.js').replaceAll('\\', '/')
    if (!rel.startsWith('.')) rel = './' + rel
    return rel
  }
  const result = program.emit(undefined, (_file, contents, _bom, _error, sourceFiles) => {
    if (!sourceFiles?.length) throw new Error('Missing declaration source')
    const from = resolve(sourceFiles[0].fileName)
    const output = bySource.get(from)
    if (!output) throw new Error('Unexpected declaration source')
    const rewritten = contents.replace(/(from\s+['"])([^'"]+)(['"])/g, (_match, before, path, after) => before + replaceImport(from, path) + after)
    generated.set(output, Buffer.from(rewritten))
  })
  if (result.emitSkipped) throw new Error('Could not emit public SDK declarations')
  // Node-only declarations refer to Buffer. Use Uint8Array/string instead of
  // forcing browser consumers to install Node types just to use the view API.
  for (const name of ['types/release-verification.d.ts', 'types/revocation.d.ts']) {
    generated.set(name, Buffer.from(Buffer.from(generated.get(name)).toString().replace(/:\s*Buffer\b/g, ': Uint8Array')))
  }
  generated.set('package.json', Buffer.from(JSON.stringify({
    name: pkg.name, version: pkg.version, type: 'module', license: pkg.license,
    description: pkg.description, engines: { node: '>=22' },
    exports: { '.': { types: './index.d.ts', default: './index.js' }, './release': { types: './release.d.ts', default: './release.js' }, './package.json': './package.json' },
    sideEffects: false,
  }, null, 2) + '\n'))
  generated.set('LICENSE', license)
  generated.set('README.md', Buffer.from(`Public Radius Apps authoring contract. The default entry is browser-safe; ./release is Node-only offline verification.\nGenerated from the host validator; provenance and all output hashes are in SOURCE.json.\nNo host runtime, grants, administrative bridge, signing key or agent loop is included.\nLicensed under ${pkg.license}; see LICENSE. This license covers the included SDK distribution, not the rest of the Radius browser source.\n`))
  const sourceHashes = Object.fromEntries(Object.values(inputs).map(({text,fileName}) => [fileName, digest(text)]))
  for (const path of ['packages/radius-app-sdk/scripts/export.mjs', 'packages/radius-app-sdk/package.json', 'packages/radius-app-sdk/LICENSE']) sourceHashes[path] = digest(await readFile(join(repoRoot, path)))
  generated.set('SOURCE.json', Buffer.from(JSON.stringify({
    schemaVersion: 1, upstream: 'sandbox-technologies/inspector', commit: sourceCommit, sourceTreeDirty,
    apiVersion: 'radius.apps/1', version: pkg.version,
    generator: 'packages/radius-app-sdk/scripts/export.mjs',
    compilers: { esbuild: esbuild.version, typescript: ts.version },
    sources: sourceHashes,
    outputs: Object.fromEntries([...generated].map(([name, bytes]) => [name, digest(bytes)])),
  }, null, 2) + '\n'))
  const parent = dirname(out)
  await mkdir(parent, { recursive: true })
  const staging = join(parent, `.sdk-export-${process.pid}-${Date.now()}`)
  await mkdir(staging)
  try {
    for (const [name, bytes] of generated) { await mkdir(dirname(join(staging, name)), { recursive: true }); await writeFile(join(staging, name), bytes, { flag: 'wx' }) }
    // Caller supplies a new destination; never overwrite an installed SDK.
    try { await lstat(out); throw new Error('SDK output already exists') } catch (error) { if (error.code !== 'ENOENT') throw error }
    await rename(staging, out)
  } finally { await rm(staging, { recursive: true, force: true }) }
  return { directory: out, version: pkg.version, sourceCommit, files: generated.size }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { out: { type: 'string' } }, strict: true })
    if (!values.out || process.argv.filter(v => v === '--out' || v.startsWith('--out=')).length !== 1) throw new Error('Usage: export.mjs --out /absolute/new/directory')
    process.stdout.write(JSON.stringify(await exportAppSdk(values.out)) + '\n')
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1 }
}
