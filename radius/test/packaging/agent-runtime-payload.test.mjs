import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import YAML from 'yaml'

const radiusRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(path.join(radiusRoot, 'package.json'))
const read = (relative) => readFileSync(path.join(radiusRoot, relative), 'utf8')
const builder = YAML.parse(read('electron-builder.yml'))
const manifest = YAML.parse(read('resources/agent-binaries.yaml'))
const claudeExclusion = '!**/node_modules/@anthropic-ai/claude-agent-sdk-darwin-{arm64,x64}/claude'

// Source-contract CI intentionally installs only YAML. Exercise the actual
// builder matcher and mocked TypeScript modules too when the workspace exists.
function optionalResolve(name, resolver = require) {
  try { return resolver.resolve(name) } catch { return null }
}
const builderEntry = optionalResolve('electron-builder')
const matcherEntry = builderEntry && optionalResolve('app-builder-lib/out/fileMatcher', createRequire(builderEntry))
const typescriptEntry = optionalResolve('typescript')
const installedOnly = (entry) => ({ skip: entry ? false : 'requires installed workspace; source contracts still run' })

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name)
    return entry.isDirectory() ? sourceFiles(file) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [file] : []
  })
}

test('only macOS Claude native CLI files are excluded; pinned downloads replace both targets', () => {
  assert.deepEqual(builder.files.filter((entry) => /claude-agent-sdk/.test(entry)), [claudeExclusion])
  assert.ok(builder.extraResources.some((entry) => entry.from === 'resources/agent-binaries.yaml'
    && entry.to === 'agent-runtimes/manifest.yaml'))
  assert.ok(!builder.extraResources.some((entry) => /resources\/(claude-code|codex)(?:\/|$)/.test(entry.from)))
  const claude = manifest.agents['claude-code']
  for (const arch of ['arm64', 'x64']) {
    const platform = claude.platforms[`darwin-${arch}`]
    assert.equal(platform.package, `@anthropic-ai/claude-agent-sdk-darwin-${arch}`)
    assert.equal(platform.download.executablePath, 'package/claude')
    assert.equal(new URL(platform.download.url).origin, 'https://registry.npmjs.org')
    assert.ok(platform.download.url.endsWith(`-${claude.version}.tgz`))
    assert.match(platform.download.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/)
    assert.match(platform.download.fileIntegrities['package/claude'], /^sha512-[A-Za-z0-9+/]{86}==$/)
    assert.equal(platform.download.teamIdentifier, 'Q6L2SF6YDW')
  }
})

test('production Claude query callers supply an ensured executable before SDK startup', () => {
  const files = sourceFiles(path.join(radiusRoot, 'src')).map((file) => ({
    file: path.relative(radiusRoot, file).split(path.sep).join('/'), source: readFileSync(file, 'utf8'),
  }))
  const containing = (pattern) => files.filter(({ source }) => pattern.test(source)).map(({ file }) => file).sort()
  assert.deepEqual(containing(/new ClaudeCodeSdkClient\s*\(/), [
    'src/main/lib/claude-code/model-catalog.ts',
    'src/main/lib/claude-code/session-manager.ts',
  ])
  assert.deepEqual(containing(/new ClaudeCodeSessionManager\s*\(/), ['src/main/lib/claude-code/session-manager.ts'])
  assert.deepEqual(containing(/import\s*\{[^}]*\bquery\b[^}]*\}\s*from\s*['"]@anthropic-ai\/claude-agent-sdk['"]/),
    ['src/main/lib/claude-code/sdk-client.ts'])
  const session = read('src/main/lib/claude-code/session-manager.ts')
  assert.match(session, /const executablePath = this\.hooks\.createClient\s*\? undefined\s*: await ensureClaudeCodeExecutable\(\)/)
  assert.match(session, /const client = createClient\(\{\s*cwd: args\.cwd,\s*env: args\.env,\s*executablePath,/)
  assert.match(session, /new ClaudeCodeSessionManager\(\)/)
  const models = read('src/main/lib/claude-code/model-catalog.ts')
  assert.match(models, /const executablePath = await \(dependencies\.ensureExecutable\?\.\(\) \?\? ensureClaudeCodeExecutable\(\)\)/)
  assert.match(models, /const clientOptions: ClaudeCodeSdkClientOptions = \{[^}]*\}[\s\S]*?env,\s*executablePath,/)
  assert.match(models, /new ClaudeCodeSdkClient\(clientOptions\)/)
  const client = read('src/main/lib/claude-code/sdk-client.ts')
  assert.match(client, /this\.options\.executablePath \?\? resolveBundledClaudeCodePath\(\)/)
  assert.match(client, /pathToClaudeCodeExecutable: executablePath/)
  assert.match(client, /this\.query = query\(\{ prompt: this\.input, options:/)
  const login = read('src/main/extensions/agent-harnesses/claude-code/index.ts')
  assert.match(login, /const claudePath = await ensureClaudeCodeExecutable\(\)[\s\S]*?runHiddenCliLogin\(\{\s*command: claudePath,/)
  const consolidation = read('src/main/features/browser-harness/consolidation/consolidator.ts')
  assert.match(consolidation, /const claudePath = await ensureClaudeCodeExecutable\(\)[\s\S]*?execFileAsync\(claudePath,/)
  const auth = read('src/main/lib/claude-code/user-config.ts')
  assert.match(auth, /const binary = await resolveAvailableClaudeCodePath\(\)\s*if \(!binary\) return null[\s\S]*?execFileAsync\(binary,/)
  const resolver = read('src/main/lib/claude-code/binary.ts')
  assert.match(resolver, /return await resolveInstalledAgentRuntimeExecutable\(\{\s*agentId: 'claude-code'/)
  assert.match(resolver, /return await ensureAgentRuntimeExecutable\(\{\s*agentId: 'claude-code'/)
})

test('installed SDK keeps all runtime modules and only uses its CLI fallback without an explicit path', installedOnly(matcherEntry), () => {
  const sdkEntry = require.resolve('@anthropic-ai/claude-agent-sdk')
  const sdkRoot = path.dirname(sdkEntry)
  const sdk = readFileSync(sdkEntry, 'utf8')
  assert.equal(JSON.parse(readFileSync(path.join(sdkRoot, 'package.json'), 'utf8')).version,
    manifest.agents['claude-code'].version)
  // Inspect the distributed implementation without importing it, reading user
  // configuration, spawning its query transport, or emitting SDK telemetry.
  assert.match(sdk, /(?:let |,)(\w+)=\w+\.pathToClaudeCodeExecutable;if\(!\1\)\{[\s\S]*?Native CLI binary/)
  const { getNodeModuleFileMatcher } = require(matcherEntry)
  const matcher = getNodeModuleFileMatcher(radiusRoot, path.join(radiusRoot, 'unused-output'), (value) => value,
    builder.mac, { config: builder, debugLogger: { isEnabled: false } })
  const filter = matcher.createFilter()
  for (const [name, root] of [
    ['@anthropic-ai/claude-agent-sdk', sdkRoot],
    ['@cursor/sdk', path.resolve(path.dirname(require.resolve('@cursor/sdk')), '../..')],
  ]) {
    const visit = (directory) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name)
        if (entry.isDirectory()) visit(file)
        else if (entry.isFile() && /\.(?:mjs|cjs|js|json|wasm|node)$/.test(entry.name)) {
          const stat = statSync(file)
          stat.moduleFullFilePath = `node_modules/${name}/${path.relative(root, file).split(path.sep).join('/')}`
          assert.equal(filter(file, stat), true, stat.moduleFullFilePath)
        }
      }
    }
    visit(root)
  }
})

for (const arch of ['arm64', 'x64']) {
  test(`builder excludes only redundant Claude executables from file fixtures (${arch})`, installedOnly(matcherEntry), (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'radius-agent-payload-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const { getNodeModuleFileMatcher } = require(matcherEntry)
    const matcher = getNodeModuleFileMatcher(root, path.join(root, 'output'), (value) => value,
      builder.mac, { config: builder, debugLogger: { isEnabled: false } })
    const filter = matcher.createFilter()
    const preserved = [
      '@anthropic-ai/claude-agent-sdk/sdk.mjs',
      '@anthropic-ai/claude-agent-sdk/core.mjs',
      '@anthropic-ai/claude-agent-sdk/core-future-chunk.mjs',
      '@anthropic-ai/claude-agent-sdk/extractFromBunfs.js',
      '@anthropic-ai/claude-agent-sdk/manifest.zst.json',
      '@anthropic-ai/claude-agent-sdk/runtime.wasm',
      '@anthropic-ai/claude-agent-sdk-darwin-arm64/package.json',
      '@anthropic-ai/claude-agent-sdk-darwin-x64/LICENSE.md',
      '@anthropic-ai/claude-agent-sdk-darwin-arm64/needed-helper.node',
      '@anthropic-ai/claude-agent-sdk-linux-arm64/claude',
      '@anthropic-ai/claude-agent-sdk-linux-x64/claude',
      '@anthropic-ai/claude-agent-sdk-win32-arm64/claude.exe',
      '@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe',
      '@cursor/sdk/dist/esm/index.js',
      '@cursor/sdk/dist/cjs/index.js',
      '@cursor/sdk/dist/esm/357.js',
      '@cursor/sdk/dist/esm/runtime.wasm',
      `@cursor/sdk-darwin-${arch}/bin/rg`,
      `@cursor/sdk-darwin-${arch}/bin/cursorsandbox`,
      '@earendil-works/pi-coding-agent/dist/cli.js',
      '@mariozechner/clipboard/clipboard.darwin-arm64.node',
      'tesseract.js-core/tesseract-core.wasm',
    ]
    for (const prefix of ['node_modules', 'node_modules/parent/node_modules']) {
      for (const [relative, expected] of [
        ...preserved.map((file) => [`${prefix}/${file}`, true]),
        ...['arm64', 'x64'].map((target) => [`${prefix}/@anthropic-ai/claude-agent-sdk-darwin-${target}/claude`, false]),
      ]) {
        const file = path.join(root, relative)
        mkdirSync(path.dirname(file), { recursive: true })
        writeFileSync(file, 'payload fixture')
        assert.equal(filter(file, statSync(file)), expected, relative)
        // electron-builder supplies this virtual path when copying pnpm files.
        const stat = statSync(file)
        stat.moduleFullFilePath = relative
        assert.equal(filter(path.join(root, '.pnpm', 'physical-file'), stat), expected, `pnpm: ${relative}`)
      }
    }
  })
}

function loadMockedTypeScript(relative, stubs, moduleUrl) {
  const ts = require(typescriptEntry)
  const source = read(relative).replaceAll('import.meta.url', JSON.stringify(moduleUrl))
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  })
  const exports = {}
  runInNewContext(outputText, {
    exports,
    require: (id) => {
      assert.ok(Object.hasOwn(stubs, id), `unexpected runtime import: ${id}`)
      return stubs[id]
    },
    process: { platform: 'darwin', arch: 'arm64', env: {}, cwd: () => '/unused' },
  }, { filename: relative })
  return exports
}

for (const arch of ['arm64', 'x64']) {
  test(`absent packaged Claude CLI resolves via verified cache or first-use installer (${arch})`, installedOnly(typescriptEntry), async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'radius-agent-resolution-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const resourcesPath = path.join(root, 'Radius.app', 'Contents', 'Resources')
    const moduleUrl = pathToFileURL(path.join(resourcesPath, 'app.asar', 'out', 'main', 'index.js')).href
    const executable = path.join(root, 'cache', 'claude-code', manifest.agents['claude-code'].version, `darwin-${arch}`, 'package', 'claude')
    let cached = null
    let installError = null
    const installs = []
    const runtime = { resourcesPath, cwd: root, moduleUrl, platform: 'darwin', arch }
    const binary = loadMockedTypeScript('src/main/lib/claude-code/binary.ts', {
      'node:fs': { existsSync },
      'node:module': { createRequire },
      'node:path': path,
      'node:url': { fileURLToPath },
      '@main/lib/agent-runtime/binary-installer.ts': {
        resolveInstalledAgentRuntimeExecutable: async (options) => {
          assert.equal(options.agentId, 'claude-code')
          assert.equal(options.arch, arch)
          return cached
        },
        ensureAgentRuntimeExecutable: async (options) => {
          installs.push(options)
          if (installError) throw installError
          return executable
        },
      },
    }, moduleUrl)
    assert.equal(binary.resolveBundledClaudeCodePath(runtime), null)
    assert.equal(await binary.ensureClaudeCodeExecutable(runtime), executable)
    assert.equal(installs.length, 1)
    assert.equal(installs[0].agentId, 'claude-code')
    assert.equal(installs[0].resourcesPath, resourcesPath)
    assert.equal(installs[0].arch, arch)
    cached = executable
    assert.equal(await binary.ensureClaudeCodeExecutable(runtime), executable)
    assert.equal(installs.length, 1, 'reuse the verified cache without reinstalling')
    cached = null
    installError = new Error('fixture integrity validation failed')
    await assert.rejects(binary.ensureClaudeCodeExecutable(runtime), /integrity validation failed/)

    let options
    const sdk = loadMockedTypeScript('src/main/lib/claude-code/sdk-client.ts', {
      'node:crypto': { randomUUID: () => 'fixture-uuid' },
      '@anthropic-ai/claude-agent-sdk': { query: (input) => { options = input.options; return {} } },
      './binary.ts': { resolveBundledClaudeCodePath: () => assert.fail('must use the ensured path') },
      './remote-spawn.ts': { createRemoteClaudeSpawner: () => assert.fail('local packaged resolution must not spawn remotely') },
      '@main/lib/agent-runtime/harness-debug-log.ts': { redactHarnessLogText: (value) => value },
      './turn-diagnostics': { withClaudeTurnDiagnostics: (value) => value },
    }, moduleUrl)
    new sdk.ClaudeCodeSdkClient({
      executablePath: executable,
      sdkOptions: { pathToClaudeCodeExecutable: '/must-not-override-the-ensured-path' },
    }).start()
    assert.equal(options.pathToClaudeCodeExecutable, executable)
    assert.equal(options.spawnClaudeCodeProcess, undefined, 'local packaged runtime must not acquire remote authority')
  })
}
