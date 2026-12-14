#!/usr/bin/env node
// Carries Radius native addon builds between hosted release builds.
//
//   node scripts/release-native-cache.mjs restore   # before build:app
//   node scripts/release-native-cache.mjs save      # after build:app
//
// The Release Kit hosted builder sets RELEASE_KIT_BUILD_CACHE_DIR to a
// directory it restores before the build and saves after it, scoped to this
// project. Without it this script does nothing.
//
// Only each addon's build/Release and its stamp are kept. rebuild-native-addons
// compares the stamp's content hashes with the fresh checkout, skips addons
// whose inputs are unchanged, and rebuilds the rest. Makefiles and SwiftPM
// scratch are left out: they hold absolute paths of an earlier checkout.

import { cpSync, existsSync, readdirSync, renameSync, rmSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const STAMP = '.radius-stamp.json'
const appRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const nativeRoot = path.join(appRoot, 'native')
const mode = process.argv[2]
const cacheRoot = process.env.RELEASE_KIT_BUILD_CACHE_DIR

if (mode !== 'restore' && mode !== 'save') {
  console.error('usage: release-native-cache.mjs restore|save')
  process.exit(2)
}
if (!cacheRoot) {
  console.log(`[native-cache] RELEASE_KIT_BUILD_CACHE_DIR is not set; skipping ${mode}`)
  process.exit(0)
}

const arch = process.env.RELEASE_KIT_MATRIX_ARCH || process.env.RELEASE_KIT_ARCH || process.arch
const cacheDir = path.join(cacheRoot, 'radius-native', arch)
// The same addons rebuild-native-addons builds: Radius's own under native/,
// plus the two dependencies it compiles against Electron's headers. Radius's
// addons are cached under their folder name, dependencies under their path.
const addonDirs = [
  ...(existsSync(nativeRoot)
    ? readdirSync(nativeRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(nativeRoot, entry.name))
    : []),
  path.join(appRoot, 'node_modules', 'node-pty'),
  path.join(appRoot, 'node_modules', '@sentry-internal', 'node-cpu-profiler'),
].filter((addonDir) => existsSync(path.join(addonDir, 'binding.gyp'))).sort()
const addons = addonDirs.map((addonDir) => ({
  addonDir,
  key: path.dirname(addonDir) === nativeRoot
    ? path.basename(addonDir)
    : path.relative(appRoot, addonDir).split(path.sep).join('__'),
}))

// Copies a build directory's Release output and stamp, keeping file times and
// the symlinks inside resource bundles.
function copyBuild(fromBuildDir, toBuildDir) {
  rmSync(toBuildDir, { recursive: true, force: true })
  mkdirSync(toBuildDir, { recursive: true })
  cpSync(path.join(fromBuildDir, 'Release'), path.join(toBuildDir, 'Release'), {
    recursive: true,
    preserveTimestamps: true,
    verbatimSymlinks: true,
  })
  cpSync(path.join(fromBuildDir, STAMP), path.join(toBuildDir, STAMP), { preserveTimestamps: true })
}

const hasBuild = (buildDir) => existsSync(path.join(buildDir, STAMP)) && existsSync(path.join(buildDir, 'Release'))

let count = 0
const touched = []
try {
  for (const { addonDir, key } of addons) {
    const addonBuildDir = path.join(addonDir, 'build')
    const cachedBuildDir = path.join(cacheDir, key)
    if (mode === 'restore') {
      if (!hasBuild(cachedBuildDir) || existsSync(addonBuildDir)) continue
      touched.push(addonBuildDir)
      copyBuild(cachedBuildDir, addonBuildDir)
    } else {
      if (!hasBuild(addonBuildDir)) continue
      // Replace the cached copy whole, so an interrupted save leaves either the
      // old build or none, never a mix.
      const staging = `${cachedBuildDir}.partial`
      copyBuild(addonBuildDir, staging)
      rmSync(cachedBuildDir, { recursive: true, force: true })
      renameSync(staging, cachedBuildDir)
    }
    count += 1
  }
  console.log(`[native-cache] ${mode === 'restore' ? 'restored' : 'saved'} ${count} of ${addons.length} addon build(s) (${arch})`)
} catch (error) {
  // A cache must never fail a release: a bad restore only means rebuilding.
  console.warn(`[native-cache] ${mode} failed; continuing without it: ${error instanceof Error ? error.message : error}`)
  // Drop a half-restored build so the addon rebuilds from scratch.
  for (const dir of touched) rmSync(dir, { recursive: true, force: true })
}
