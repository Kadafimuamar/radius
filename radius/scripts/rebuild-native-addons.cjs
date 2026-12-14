#!/usr/bin/env node

const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} = require('node:fs')
const { spawn, spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { homedir, tmpdir } = require('node:os')
const { performance } = require('node:perf_hooks')
const path = require('node:path')
const { localElectronHeaders, headerIdentity } = require('./lib/local-electron-headers.cjs')
const { downloadText, downloadFile } = require('./lib/native-header-download.cjs')
const { buildConcurrency, mapLimited } = require('./lib/build-concurrency.cjs')
const { withDevBuildLock } = require('./lib/dev-build-lock.cjs')

// Bump when the build args/flags or stamp shape change so all callers
// invalidate their caches on next run.
const STAMP_VERSION = 5
const STAMP_FILENAME = '.radius-stamp.json'

const appRoot = path.join(__dirname, '..')
const nativeRoot = path.join(appRoot, 'native')

if (process.platform !== 'darwin') {
  console.log('[native] skipping Radius native addons (not on macOS)')
  process.exit(0)
}

const electronPackageJson = path.join(appRoot, 'node_modules', 'electron', 'package.json')
const nodeGypBin = path.join(appRoot, 'node_modules', '.bin', 'node-gyp')

if (!existsSync(electronPackageJson)) {
  console.error('[native] electron is not installed in radius/node_modules. Run `make setup-radius` first.')
  process.exit(1)
}

if (!existsSync(nodeGypBin)) {
  console.error('[native] node-gyp is not installed in radius/node_modules. Run `cd radius && pnpm install` first.')
  process.exit(1)
}

const electronPackage = require(electronPackageJson)
const electronPackageVersion = electronPackage.version
const explicitHeaders = process.env.RADIUS_ELECTRON_HEADERS_VERSION ||
  process.env.RADIUS_ELECTRON_HEADERS_TARBALL || process.env.npm_config_target ||
  process.env.RADIUS_ELECTRON_HEADERS_DIST_URL || process.env.RADIUS_ELECTRON_HEADERS_ARTIFACT_VERSION ||
  process.env.npm_config_disturl || process.env.npm_config_dist_url ||
  process.env.npm_config_electron_mirror || process.env.npm_config_nodedir
const localHeaders = explicitHeaders ? null : localElectronHeaders(process.env.RADIUS_ELECTRON_EXEC_PATH)
const electronHeadersVersion =
  process.env.RADIUS_ELECTRON_HEADERS_VERSION ||
  process.env.npm_config_target ||
  localHeaders?.version ||
  electronPackage.electronUpstream ||
  electronPackageVersion
const electronHeadersArtifactVersion =
  process.env.RADIUS_ELECTRON_HEADERS_ARTIFACT_VERSION ||
  electronPackageVersion
const electronHeadersDistUrl =
  process.env.RADIUS_ELECTRON_HEADERS_DIST_URL ||
  process.env.npm_config_disturl ||
  process.env.npm_config_dist_url ||
  process.env.npm_config_electron_mirror ||
  electronPackage.releaseKitElectronMirror
if (!electronHeadersDistUrl) {
  console.error('[native] Electron package does not declare a releaseKitElectronMirror.')
  process.exit(1)
}
let electronHeadersTarball = process.env.RADIUS_ELECTRON_HEADERS_TARBALL || localHeaders?.tarball || ''
let headersIdentity
const configuredHeadersDir = process.env.npm_config_nodedir || ''

function normalizeTargetArch(value) {
  if (value === 'arm64' || value === 'aarch64') return 'arm64'
  if (value === 'x64' || value === 'x86_64' || value === 'amd64') return 'x64'
  return ''
}

const targetArch = normalizeTargetArch(process.env.npm_config_arch || process.env.RELEASE_KIT_ARCH || process.arch) || process.arch
const forceRebuild = process.env.RADIUS_FORCE_REBUILD_NATIVE === '1'
const concurrency = buildConcurrency(process.env.RADIUS_NATIVE_BUILD_CONCURRENCY)
const buildEnvironment = Object.fromEntries([
  'CC', 'CXX', 'CFLAGS', 'CXXFLAGS', 'CPPFLAGS', 'LDFLAGS', 'SDKROOT',
  'DEVELOPER_DIR', 'MACOSX_DEPLOYMENT_TARGET', 'RELEASE_KIT_ARCH', 'npm_config_arch', 'npm_config_debug',
].map((key) => [key, process.env[key] || '']))
const toolchain = ['clang', 'swift'].map((compiler) => {
  const result = spawnSync('xcrun', [compiler, '--version'], { encoding: 'utf8' })
  if (result.error || result.status !== 0) throw new Error(`Cannot identify ${compiler} toolchain`)
  return result.stdout.trim()
})

const radiusNativeAddonDirs = existsSync(nativeRoot)
  ? readdirSync(nativeRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(nativeRoot, entry.name))
      .filter((addonDir) => existsSync(path.join(addonDir, 'binding.gyp')))
      .sort()
  : []
const externalNativeAddonDirs = [
  path.join(appRoot, 'node_modules', 'node-pty'),
  path.join(appRoot, 'node_modules', '@sentry-internal', 'node-cpu-profiler'),
].filter((addonDir) => existsSync(path.join(addonDir, 'binding.gyp')))
const addonDirs = [...radiusNativeAddonDirs, ...externalNativeAddonDirs].sort()

if (addonDirs.length === 0) {
  console.log('[native] no Radius native addons found')
  process.exit(0)
}

// --- helpers ---

function walkSync(rootDir) {
  if (!existsSync(rootDir)) return []
  const out = []
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (['.build', '.git', 'node_modules'].includes(entry.name)) continue
        if (path.relative(rootDir, full) === path.join('swift', 'Tests')) continue
        stack.push(full)
      } else if (entry.isFile()) {
        out.push(full)
      }
    }
  }
  return out
}

// `binding.gyp` is JSON-superset (Python-style dict, can have trailing
// commas), so a regex is more reliable than JSON.parse for extracting the
// product name. Every Radius binding.gyp declares exactly one target.
function getTargetName(bindingGypPath) {
  try {
    const raw = readFileSync(bindingGypPath, 'utf8')
    const addonName = path.basename(path.dirname(bindingGypPath))
    if (addonName === 'node-pty' && process.platform !== 'win32') {
      return 'pty'
    }
    const match = /["']target_name["']\s*:\s*["']([^"']+)["']/.exec(raw)
    return match ? match[1] : null
  } catch {
    return null
  }
}

// Every file an addon's build reads, sorted: what its stamp fingerprints.
function inputFilesFor(addonDir) {
  const bindingGyp = path.join(addonDir, 'binding.gyp')
  const srcDir = path.join(addonDir, 'src')
  // Shared native dialog tokens live above the addon roots. Include them in
  // cache invalidation so a palette/metric change cannot leave stale addons.
  const usesSharedDialogStyle = ['macos-worktree-delete-dialog', 'macos-password-save-prompt', 'macos-chooser-dialog'].includes(path.basename(addonDir))
  const sharedDialogInputs = ['dialog-style.h', 'dialog-button.inc.h'].map((file) => path.join(nativeRoot, file)).filter(existsSync)
  return [bindingGyp, ...walkSync(srcDir),
    // NUX embeds the existing Spaces prototype and production browser chrome.
    // They live outside src/ and must invalidate the addon's cached build too.
    ...(path.basename(addonDir) === 'macos-settings' ? [
      ...walkSync(path.join(addonDir, 'import-prototype')),
      ...walkSync(path.join(nativeRoot, 'macos-native-browser-shell', 'src', 'swift', 'Sources', 'RadiusNativeTabs')),
      ...['passive-nux-terminal.ts', 'terminal-presentation.ts', 'terminal-engine.ts', 'terminal-constants.ts'].map((file) =>
        path.resolve(nativeRoot, '../src/renderer/features/terminal', file)),
      ...walkSync(path.resolve(nativeRoot, '../../packages/ghostty-terminal')),
      ...walkSync(path.resolve(nativeRoot, '../src/renderer/features/chat/preview')),
      ...walkSync(path.resolve(nativeRoot, '../../packages/chat-ui/src')),
      ...walkSync(path.resolve(nativeRoot, '../../packages/ui/src')),
      path.resolve(nativeRoot, '../src/renderer/shared/styles/browser-shell.css'),
      path.resolve(nativeRoot, '../build/radius-vite-aliases.ts'),
      ...walkSync(path.resolve(nativeRoot, '../../packages/brand/src/css')),
      ...walkSync(path.resolve(nativeRoot, '../../packages/chat-core/src')),
      ...['project-folder-picker-light.png', 'project-folder-picker-dark.png'].map((file) =>
        path.resolve(nativeRoot, '../assets/settings/nux', file)),
      // Artwork and sources the NUX preview build copies or evaluates
      // (build-nux-preview.sh, prepare-resources.py). A restored release cache
      // would otherwise ship stale images after an artwork-only change.
      ...walkSync(path.resolve(nativeRoot, '../assets/settings/browser-import')),
      path.resolve(nativeRoot, '../assets/app-icons/default.png'),
      path.resolve(nativeRoot, '../../packages/brand/src/assets/logos/logomark-solid.png'),
      path.resolve(nativeRoot, '../src/renderer/features/tabs/lib/chat-page-favicon.ts'),
      path.resolve(nativeRoot, '../tsconfig.web.json'),
      path.resolve(nativeRoot, '../src/renderer/features/navigation/services/renderer-omnibox-default-actions.ts'),
      path.resolve(nativeRoot, '../src/shared/navigation/omnibox/default-actions.ts'),
      path.resolve(nativeRoot, '../src/shared/shortcuts/contracts.ts'),
    ] : []),
    ...(path.basename(addonDir) === 'macos-native-browser-shell'
      ? ['preview_chrome.h', 'preview_image_layout.h', 'preview_path_geometry.h']
        .map(file => path.join(nativeRoot, 'macos-tab-tearout-preview/src', file)) : []),
    ...(['macos-native-browser-shell', 'macos-settings'].includes(path.basename(addonDir))
      ? [path.join(nativeRoot, 'pane-kit/Package.swift'),
        ...walkSync(path.join(nativeRoot, 'pane-kit/Sources/RadiusPaneKit'))] : []),
    // Sentry's native implementation lives in bindings/, not src/.
    ...(path.basename(addonDir) === 'node-cpu-profiler' ? walkSync(path.join(addonDir, 'bindings')) : []),
    ...(usesSharedDialogStyle ? sharedDialogInputs : []),
  ].sort()
}

function computeFingerprint(addonDir) {
  const bindingGyp = path.join(addonDir, 'binding.gyp')
  const targetName = getTargetName(bindingGyp)
  const inputs = {}
  for (const file of inputFilesFor(addonDir)) {
    const stat = statSync(file)
    inputs[path.relative(addonDir, file)] = stat.mtimeMs
  }
  return {
    stampVersion: STAMP_VERSION,
    electronPackageVersion,
    electronHeadersVersion,
    headersIdentity,
    buildEnvironment: path.basename(addonDir) === 'macos-native-browser-shell'
      ? { ...buildEnvironment, RADIUS_SWIFT_INCREMENTAL: process.env.RADIUS_SWIFT_INCREMENTAL === '1' ? '1' : '0' }
      : buildEnvironment,
    toolchain,
    bindingSha256: fileSha256(bindingGyp),
    targetName,
    inputs,
  }
}

function stampPath(addonDir) {
  return path.join(addonDir, 'build', STAMP_FILENAME)
}

function readStamp(addonDir) {
  const p = stampPath(addonDir)
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

// Content hashes of the inputs a build read, so a fresh checkout or a
// restored CI cache (same files, new mtimes) still counts as up to date. Only
// files whose mtime is unchanged since the build started get a hash: one
// edited mid-build keeps no hash and rebuilds next time.
function inputHashes(addonDir, inputs) {
  const hashes = {}
  for (const [file, mtimeMs] of Object.entries(inputs)) {
    const full = path.join(addonDir, file)
    try {
      if (statSync(full).mtimeMs !== mtimeMs) continue
      const content = readFileSync(full)
      // Saved again while being read: the hash may not match the build.
      if (statSync(full).mtimeMs !== mtimeMs) continue
      hashes[file] = createHash('sha256').update(content).digest('hex')
    } catch {}
  }
  return hashes
}

function writeStamp(addonDir, fingerprint, hashes = inputHashes(addonDir, fingerprint.inputs)) {
  const p = stampPath(addonDir)
  mkdirSync(path.dirname(p), { recursive: true })
  const tmp = `${p}.tmp`
  writeFileSync(tmp, JSON.stringify({ ...fingerprint, inputHashes: hashes }, null, 2))
  renameSync(tmp, p)
}

// Inputs whose mtime moved but whose content matches the stamp's hash are
// unchanged. Returns the stamp's hashes when every moved file matches.
function unchangedByContent(addonDir, stamp, fingerprint) {
  const stampFiles = Object.keys(stamp.inputs)
  const files = Object.keys(fingerprint.inputs)
  if (!stamp.inputHashes || stampFiles.length !== files.length || files.some((file) => !(file in stamp.inputs))) return null
  for (const file of files) {
    if (stamp.inputs[file] === fingerprint.inputs[file]) continue
    if (!stamp.inputHashes[file]) return null
    let hash
    try {
      hash = createHash('sha256').update(readFileSync(path.join(addonDir, file))).digest('hex')
    } catch {
      return null
    }
    if (hash !== stamp.inputHashes[file]) return null
  }
  return stamp.inputHashes
}

function fingerprintsEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function buildConfiguration(fingerprint) {
  if (!fingerprint) return null
  const configuration = { ...fingerprint }
  delete configuration.inputs
  delete configuration.inputHashes
  return configuration
}

function staleReason(addonDir, fingerprint) {
  if (forceRebuild) return 'forced rebuild'
  if (!fingerprint.targetName) return 'missing target name'
  const stamp = readStamp(addonDir)
  if (!stamp) return 'no successful build stamp'
  if (!fingerprintsEqual(buildConfiguration(stamp), buildConfiguration(fingerprint))) {
    return 'build configuration or Electron headers changed'
  }
  if (!fingerprintsEqual(stamp.inputs, fingerprint.inputs)) {
    const hashes = unchangedByContent(addonDir, stamp, fingerprint)
    // Same content under new mtimes: keep the build and record the new mtimes.
    if (hashes) {
      const missing = staleOutputReason(addonDir, fingerprint)
      if (missing) return missing
      writeStamp(addonDir, fingerprint, hashes)
      return null
    }
  }
  if (!fingerprintsEqual(stamp.inputs, fingerprint.inputs)) {
    const changed = [...new Set([...Object.keys(stamp.inputs), ...Object.keys(fingerprint.inputs)])]
      .filter((file) => stamp.inputs[file] !== fingerprint.inputs[file])
    return `inputs changed: ${changed[0]}${changed.length > 1 ? ` (+${changed.length - 1})` : ''}`
  }
  return staleOutputReason(addonDir, fingerprint)
}

function staleOutputReason(addonDir, fingerprint) {
  const productPath = path.join(addonDir, 'build', 'Release', `${fingerprint.targetName}.node`)
  if (!existsSync(productPath)) return 'native binary missing'
  if (path.basename(addonDir) === 'macos-settings' && [
    'libradius-nux-preview.dylib', 'RadiusNuxPreviewResources.bundle/Contents/Info.plist',
    'RadiusNuxPreviewResources.bundle/Contents/Resources/TerminalPreview.html',
    'RadiusNuxPreviewResources.bundle/Contents/Resources/ChatPreview.html',
  ].some(file => !existsSync(path.join(addonDir, 'build', 'Release', file)))) {
    return 'NUX browser preview or resources missing'
  }
  if (path.basename(addonDir) === 'macos-native-browser-shell'
    && !existsSync(path.join(addonDir, 'build', 'Release', 'libRadiusNativeTabs.dylib'))) {
    return 'Swift library missing'
  }
  return null
}

function isMachOBinary(filePath) {
  try {
    const header = readFileSync(filePath).subarray(0, 4)
    if (header.length < 4) return false
    const magic = header.readUInt32BE(0)
    return magic === 0xcffaedfe || magic === 0xfeedfacf || magic === 0xcafebabe || magic === 0xcafebabf
  } catch {
    return false
  }
}

function verifyBuiltAddonOutputs(addonDir, targetName) {
  const releaseDir = path.join(addonDir, 'build', 'Release')
  const productPath = path.join(releaseDir, `${targetName}.node`)
  if (!existsSync(productPath) || !isMachOBinary(productPath)) return null

  const expectedMachoArch = targetArch === 'x64' ? 'x86_64' : targetArch
  const addonName = path.basename(addonDir)
  const requiredDylibByAddon = {
    'macos-native-browser-shell': 'libRadiusNativeTabs.dylib',
    'macos-settings': 'libradius-nux-preview.dylib',
  }
  // macos-settings loads libradius-nux-preview.dylib dynamically via dlopen/dlsym
  // rather than linking it at build time, so only macos-native-browser-shell must
  // carry an LC_LOAD_DYLIB entry.
  const requiredLinkedDylibByAddon = {
    'macos-native-browser-shell': 'libRadiusNativeTabs.dylib',
  }
  const binariesToCheck = [productPath]
  const requiredDylib = requiredDylibByAddon[addonName]
  if (requiredDylib) {
    binariesToCheck.push(path.join(releaseDir, requiredDylib))
  }

  for (const binaryPath of binariesToCheck) {
    if (!existsSync(binaryPath)) {
      return `expected native binary missing after build: ${binaryPath}`
    }
    const lipo = spawnSync('/usr/bin/lipo', ['-archs', binaryPath], { encoding: 'utf8' })
    if (lipo.error || lipo.status !== 0) {
      return `failed to inspect Mach-O architecture of ${binaryPath}: ${lipo.stderr || lipo.error?.message || ''}`.trim()
    }
    const arches = lipo.stdout.trim().split(/\s+/).filter(Boolean)
    if (!arches.includes(expectedMachoArch)) {
      return `${binaryPath} built for [${arches.join(', ')}], expected ${expectedMachoArch}`
    }
  }

  const requiredLinkedDylib = requiredLinkedDylibByAddon[addonName]
  if (requiredLinkedDylib) {
    const otool = spawnSync('/usr/bin/otool', ['-L', productPath], { encoding: 'utf8' })
    if (otool.error || otool.status !== 0) {
      return `failed to inspect linked dylibs of ${productPath}: ${otool.stderr || otool.error?.message || ''}`.trim()
    }
    if (!otool.stdout.includes(`@rpath/${requiredLinkedDylib}`)) {
      return `${productPath} does not link @rpath/${requiredLinkedDylib} (likely architecture mismatch ignored by -undefined dynamic_lookup)`
    }
  }

  return null
}

function runOne(addonDir, relativeAddonDir, headersDirectory, fingerprint) {
  const incremental = !forceRebuild && fingerprintsEqual(
    buildConfiguration(readStamp(addonDir)), buildConfiguration(fingerprint),
  )
  // A failed/interrupted build must never leave a successful stamp behind.
  rmSync(stampPath(addonDir), { force: true })
  if (incremental && path.basename(addonDir) === 'macos-native-browser-shell') {
    // Ask SwiftPM to check its full dependency graph, including newly added Swift
    // files that are not yet in binding.gyp's explicit action input list.
    rmSync(path.join(addonDir, 'build', 'swift', 'libRadiusNativeTabs.dylib'), { force: true })
  }
  return new Promise((resolve) => {
    const start = Date.now()
    console.log(`[native] starting ${relativeAddonDir}; compiler output will follow when it finishes`)
    const child = spawn(
      nodeGypBin,
      [
        ...(incremental ? ['configure', 'build'] : ['rebuild']),
        '--directory',
        addonDir,
        `--target=${electronHeadersVersion}`,
        `--nodedir=${headersDirectory}`,
        '--jobs=2',
      ],
      {
        cwd: appRoot,
        env: { ...process.env, npm_config_arch: targetArch },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    const chunks = []
    const progressTimer = setInterval(() => {
      console.log(`[native] still building ${relativeAddonDir} (${Math.round((Date.now() - start) / 1000)}s elapsed)`)
    }, 10_000)
    progressTimer.unref()
    child.stdout.on('data', (c) => chunks.push(c))
    child.stderr.on('data', (c) => chunks.push(c))
    child.on('error', (err) => {
      clearInterval(progressTimer)
      resolve({
        addonDir,
        relativeAddonDir,
        status: 1,
        durationMs: Date.now() - start,
        output: String(err.stack || err),
      })
    })
    child.on('close', (code) => {
      clearInterval(progressTimer)
      let status = code ?? 1
      let output = Buffer.concat(chunks).toString('utf8')
      if (status === 0 && fingerprint.targetName) {
        const verificationError = verifyBuiltAddonOutputs(addonDir, fingerprint.targetName)
        if (verificationError) {
          status = 1
          output = `${output}${output && !output.endsWith('\n') ? '\n' : ''}[native] ERROR: ${verificationError}\n`
        }
      }
      resolve({
        addonDir,
        relativeAddonDir,
        status,
        durationMs: Date.now() - start,
        output,
      })
    })
  })
}

function getElectronHeadersArgs() {
  return electronHeadersTarball
    ? [`--tarball=${electronHeadersTarball}`]
    : [`--dist-url=${electronHeadersDistUrl}`]
}

function ensureNodeGypHeadersInstalled(headersCacheDirectory) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      nodeGypBin,
      [
        'install',
        `--target=${electronHeadersVersion}`,
        '--ensure',
        `--devdir=${headersCacheDirectory}`,
        ...getElectronHeadersArgs(),
      ],
      { cwd: appRoot, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const chunks = []
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.stderr.on('data', (chunk) => chunks.push(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      const output = Buffer.concat(chunks).toString('utf8')
      if (code === 0) {
        resolve()
        return
      }
      reject(
        new Error(
          `[native] failed to install Electron ${electronHeadersVersion} headers before parallel rebuilds` +
            (output ? `\n${output}` : ''),
        ),
      )
    })
  })
}

function parseShasums(raw) {
  const checksums = new Map()
  for (const line of raw.trim().split('\n')) {
    const [checksum, filename] = line.trim().split(/\s+/)
    if (!checksum || !filename) continue
    checksums.set(filename.replace(/^\.\//, '').replace(/^\*/, ''), checksum)
  }
  return checksums
}

function fileSha256(file) {
  const hash = createHash('sha256')
  hash.update(readFileSync(file))
  return hash.digest('hex')
}

async function ensureElectronHeadersTarball() {
  if (electronHeadersTarball) return
  if (!/^https?:\/\//.test(electronHeadersDistUrl)) return

  const baseUrl = electronHeadersDistUrl.replace(/\/+$/, '')
  const filename = `node-v${electronHeadersArtifactVersion}-headers.tar.gz`
  const versionDir = `v${electronHeadersArtifactVersion}`
  const cacheDir = path.join(process.env.RADIUS_ELECTRON_HEADERS_CACHE_DIR
    || path.join(homedir(), 'Library', 'Caches', 'radius-electron-headers'), versionDir)
  const tarballPath = path.join(cacheDir, filename)
  const shasumsUrl = `${baseUrl}/${versionDir}/SHASUMS256.txt`
  const tarballUrl = `${baseUrl}/${versionDir}/${filename}`
  const verifiedPath = `${tarballPath}.verified.json`
  if (process.env.RADIUS_REFRESH_ELECTRON_HEADERS !== '1') {
    try {
      const verified = JSON.parse(readFileSync(verifiedPath, 'utf8'))
      if (verified.url === tarballUrl && verified.sha256 === fileSha256(tarballPath)) {
        electronHeadersTarball = tarballPath
        return
      }
    } catch { /* Missing/corrupt cache: verify against the publisher below. */ }
  }
  const checksums = parseShasums(await downloadText(shasumsUrl))
  const expected = checksums.get(filename)
  if (!expected) {
    throw new Error(`[native] ${shasumsUrl} does not list ${filename}`)
  }

  mkdirSync(cacheDir, { recursive: true })
  if (!existsSync(tarballPath) || fileSha256(tarballPath) !== expected) {
    await downloadFile(tarballUrl, tarballPath, { expectedSha256: expected })
  }
  const actual = fileSha256(tarballPath)
  if (actual !== expected) {
    throw new Error(`[native] ${filename} checksum ${actual} does not match ${expected}`)
  }
  electronHeadersTarball = tarballPath
  const temporaryPath = `${verifiedPath}.${process.pid}.tmp`
  writeFileSync(temporaryPath, JSON.stringify({ url: tarballUrl, sha256: actual }))
  renameSync(temporaryPath, verifiedPath)
}

function flushAddonOutput(result) {
  process.stdout.write(`--- ${result.relativeAddonDir} ---\n`)
  if (result.output.length > 0) {
    process.stdout.write(result.output)
    if (!result.output.endsWith('\n')) process.stdout.write('\n')
  }
  const verdict = result.status === 0 ? 'done' : 'FAILED'
  process.stdout.write(`--- ${result.relativeAddonDir} ${verdict} in ${result.durationMs}ms ---\n`)
}

// --- main ---

async function main() {
  const start = performance.now()
  if (!configuredHeadersDir) await ensureElectronHeadersTarball()
  headersIdentity = headerIdentity({
    version: electronHeadersVersion,
    artifactVersion: electronHeadersArtifactVersion,
    distUrl: electronHeadersDistUrl,
    tarball: electronHeadersTarball,
    local: localHeaders,
    arch: targetArch,
  })
  if (configuredHeadersDir) {
    headersIdentity.configuredDirectory = path.resolve(configuredHeadersDir)
    headersIdentity.configuredHeadersSha256 = createHash('sha256')
      .update(walkSync(path.join(configuredHeadersDir, 'include', 'node')).sort()
        .map((file) => `${path.relative(configuredHeadersDir, file)}:${fileSha256(file)}`).join('\n'))
      .digest('hex')
  }
  if (localHeaders) console.log(`[native] exact local Electron: ${localHeaders.execPath}`)

  const skipped = []
  const toBuild = []
  const fingerprints = new Map()

  for (const addonDir of addonDirs) {
    const relativeAddonDir = path.relative(appRoot, addonDir)
    const fingerprint = computeFingerprint(addonDir)
    fingerprints.set(addonDir, fingerprint)
    const reason = staleReason(addonDir, fingerprint)
    if (!reason) {
      console.log(`[native] ${relativeAddonDir} up-to-date, skipping`)
      skipped.push(relativeAddonDir)
      continue
    }
    toBuild.push({ addonDir, relativeAddonDir, reason })
  }

  if (toBuild.length === 0) {
    console.log(`[native] all ${addonDirs.length} addon(s) up-to-date (${Math.round(performance.now() - start)}ms)`)
    return
  }

  for (const { relativeAddonDir, reason } of toBuild) {
    console.log(
      `[native] rebuilding ${relativeAddonDir} for Electron ${electronPackageVersion} ` +
        `(headers ${electronHeadersVersion}; ${reason})`,
    )
  }
  // `rebuild --tarball` always re-extracts, even after an explicit install.
  // Use a private install and --nodedir so parallel compilers only read it,
  // and another lane cannot replace same-version headers during this build.
  console.log(`[native] ensuring Electron ${electronHeadersVersion} headers are installed...`)
  const headersCacheDirectory = configuredHeadersDir
    ? null
    : mkdtempSync(path.join(tmpdir(), 'radius-native-headers-'))
  let results
  try {
    let headersDirectory = configuredHeadersDir
    if (headersCacheDirectory) {
      await ensureNodeGypHeadersInstalled(headersCacheDirectory)
      const installedHeaders = readdirSync(headersCacheDirectory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(headersCacheDirectory, entry.name))
        .filter((directory) => existsSync(path.join(directory, 'include', 'node', 'common.gypi')))
      if (installedHeaders.length !== 1) {
        throw new Error(`[native] expected one installed Electron header directory, found ${installedHeaders.length}`)
      }
      headersDirectory = installedHeaders[0]
    }
    if (!existsSync(path.join(headersDirectory, 'include', 'node', 'common.gypi'))) {
      throw new Error(`[native] installed Electron headers are incomplete: ${headersDirectory}`)
    }
    console.log(`[native] building ${toBuild.length} addon(s), concurrency ${concurrency}...`)
    results = await mapLimited(
      toBuild, concurrency,
      async ({ addonDir, relativeAddonDir }) => {
        const result = await runOne(addonDir, relativeAddonDir, headersDirectory, fingerprints.get(addonDir))
        flushAddonOutput(result)
        if (result.status === 0) writeStamp(addonDir, fingerprints.get(addonDir))
        return result
      },
    )
  } finally {
    if (headersCacheDirectory) rmSync(headersCacheDirectory, { recursive: true, force: true })
  }

  const failures = results.filter((r) => r.status !== 0)

  console.log('')
  console.log('[native] summary:')
  for (const relativeAddonDir of skipped) {
    console.log(`  skipped  ${relativeAddonDir}`)
  }
  for (const result of results) {
    const label = result.status === 0 ? 'built    ' : 'FAILED   '
    console.log(`  ${label}${result.relativeAddonDir} (${result.durationMs}ms)`)
  }

  if (failures.length > 0) {
    throw new Error(`[native] ${failures.length} addon(s) failed to build`)
  }
}

// `--inputs-digest` prints one digest of every Radius addon's input contents
// and exits without building. CI keys its native cache on it
// (.github/actions/radius-native-cache), so the key changes exactly when a
// stamp would see new sources.
if (process.argv.includes('--inputs-digest')) {
  const digest = createHash('sha256')
  for (const addonDir of radiusNativeAddonDirs) {
    for (const file of inputFilesFor(addonDir)) {
      digest.update(path.relative(appRoot, file)).update('\0').update(readFileSync(file)).update('\0')
    }
  }
  console.log(digest.digest('hex'))
  process.exit(0)
}

withDevBuildLock(path.join(nativeRoot, '.radius-build.lock'), 'native', main).catch((err) => {
  console.error('[native] unexpected error:', err)
  process.exit(1)
})
