#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptPath = fileURLToPath(import.meta.url)
const scriptDir = path.dirname(scriptPath)
const defaultProjectRoot = path.resolve(scriptDir, '..')

const nodeBuiltins = new Set([
  ...builtinModules,
  ...builtinModules.map((moduleName) => moduleName.replace(/^node:/, '')),
  ...builtinModules.map((moduleName) => `node:${moduleName.replace(/^node:/, '')}`),
])

const electronProvidedPackages = new Set(['electron'])
const internalAliasPrefixes = ['@main/', '@preload/', '@renderer/', '@shared/']
const runtimeExportConditions = new Set([
  'default',
  'development',
  'electron',
  'import',
  'node',
  'node-addons',
  'production',
  'require',
])

const requiredAsarUnpackPackages = new Map([
  ['@earendil-works/pi-ai', 'ships agent runtime files that must be readable outside app.asar'],
  ['@silvia-odwyer/photon-node', 'loads native runtime assets from disk'],
  ['@mariozechner/clipboard', 'loads native runtime assets from disk'],
  ['koffi', 'loads native runtime assets from disk'],
  ['node-pty', 'loads a native .node binding at runtime'],
])

const sharpDarwinRuntimePackages = new Map([
  ['@img/sharp-darwin-arm64', 'provides the sharp native binding for Apple Silicon macOS builds'],
  ['@img/sharp-darwin-x64', 'provides the sharp native binding for Intel macOS builds'],
  ['@img/sharp-libvips-darwin-arm64', 'provides sharp libvips runtime libraries for Apple Silicon macOS builds'],
  ['@img/sharp-libvips-darwin-x64', 'provides sharp libvips runtime libraries for Intel macOS builds'],
])

const buildOnlyPackages = new Map([
  ['@inspector/brand', 'is bundled at build time and ships only filtered assets through extraResources'],
  ['@sandbox-technologies/release-kit', 'must be bundled from its desktop SDK sources instead of shipping the ReleaseKit CLI'],
])

export function validateReleasePackaging(projectRoot = defaultProjectRoot) {
  const errors = []
  const warnings = []

  const packageJsonPath = path.join(projectRoot, 'package.json')
  const builderConfigPath = path.join(projectRoot, 'electron-builder.yml')

  const packageJson = readJson(packageJsonPath)
  const builderConfig = readText(builderConfigPath)
  const dependencies = packageJson.dependencies ?? {}
  const optionalDependencies = packageJson.optionalDependencies ?? {}
  const devDependencies = packageJson.devDependencies ?? {}

  const files = readTopLevelList(builderConfig, 'files')
  const asarUnpack = readTopLevelList(builderConfig, 'asarUnpack')
  const runtimeScan = collectRuntimeImports(projectRoot)

  if (!runtimeScan.usedBuildOutput) {
    warnings.push('Build output was not found, so runtime import checks were skipped. Run `pnpm build` before packaging.')
  }

  validateAppIcons({ projectRoot, builderConfig, errors })
  validatePackagingScope({ dependencies, files, errors })
  validateDmgBackground({ projectRoot, builderConfig, errors })
  validateRuntimeDependencies({ runtimePackages: runtimeScan.packages, dependencies, devDependencies, errors })
  validateRuntimeExcludes({ runtimePackages: runtimeScan.packages, files, errors })
  validateRuntimePackageEntrypoints({ projectRoot, runtimePackages: runtimeScan.packages, errors })
  validateAsarUnpack({ projectRoot, runtimePackages: runtimeScan.packages, dependencies, asarUnpack, errors })
  validateSharpRuntimePackaging({ dependencies, optionalDependencies, asarUnpack, errors })

  return {
    errors,
    warnings,
    runtimePackages: [...runtimeScan.packages].sort(),
    usedBuildOutput: runtimeScan.usedBuildOutput,
  }
}

function validatePackagingScope({ dependencies, files, errors }) {
  const normalizedFiles = files.map(normalizePackagePattern)
  const broadNodeModulesPattern = normalizedFiles.find((pattern) => (
    !pattern.startsWith('!') && /^(?:\*\*\/)?node_modules\/\*\*\/?\*?$/u.test(pattern)
  ))
  if (broadNodeModulesPattern) {
    errors.push(
      `electron-builder files must not copy the entire dependency tree: ${broadNodeModulesPattern}. ` +
        'Let electron-builder collect production runtime dependencies instead.',
    )
  }

  const includesAllOut = normalizedFiles.some((pattern) => !pattern.startsWith('!') && pattern === 'out/**')
  const excludesInternalPages = normalizedFiles.some((pattern) => (
    pattern.startsWith('!') && pattern.slice(1).startsWith('out/internal-pages/')
  ))
  if (includesAllOut && !excludesInternalPages) {
    errors.push('electron-builder files must exclude staging-only out/internal-pages/** output.')
  }

  for (const [packageName, reason] of buildOnlyPackages) {
    if (dependencies[packageName]) {
      errors.push(`Build-only package ${packageName} must be in devDependencies because it ${reason}.`)
    }
  }
}

function readJson(filePath) {
  return JSON.parse(readText(filePath))
}

function readText(filePath) {
  return readFileSync(filePath, 'utf8')
}

function validateAppIcons({ projectRoot, builderConfig, errors }) {
  const iconFields = [
    ['mac.icon', readNestedScalar(builderConfig, 'mac', 'icon')],
    ['dmg.icon', readNestedScalar(builderConfig, 'dmg', 'icon')],
  ]

  for (const [fieldName, iconPath] of iconFields) {
    if (!iconPath) {
      errors.push(`${fieldName} must point at the production app icon.`)
      continue
    }

    if (/\bdev\b|radius-dev/i.test(iconPath)) {
      errors.push(`${fieldName} must not use the development icon: ${iconPath}`)
    }

    if (!existsSync(path.resolve(projectRoot, iconPath))) {
      errors.push(`${fieldName} points at a missing file: ${iconPath}`)
    }
  }
}

function validateDmgBackground({ projectRoot, builderConfig, errors }) {
  const backgroundPath = readNestedScalar(builderConfig, 'dmg', 'background')
  if (!backgroundPath) {
    return
  }

  const absoluteBackgroundPath = path.resolve(projectRoot, backgroundPath)
  if (!existsSync(absoluteBackgroundPath)) {
    errors.push(`dmg.background points at a missing file: ${backgroundPath}`)
    return
  }

  const metadata = readPngMetadata(absoluteBackgroundPath)
  if (!metadata) {
    errors.push(`dmg.background must be a readable PNG file: ${backgroundPath}`)
    return
  }

  const windowWidthValue = readNestedScalar(builderConfig, 'dmg', 'width')
  const windowHeightValue = readNestedScalar(builderConfig, 'dmg', 'height')
  const windowWidth = windowWidthValue === null ? null : Number(windowWidthValue)
  const windowHeight = windowHeightValue === null ? null : Number(windowHeightValue)
  if (Number.isFinite(windowWidth) && Number.isFinite(windowHeight) &&
      (metadata.width !== windowWidth || metadata.height !== windowHeight)) {
    errors.push(
      `dmg.background is ${metadata.width}x${metadata.height}, but dmg.window is ${windowWidth}x${windowHeight}. ` +
        'Electron Builder sizes a background-backed DMG from the PNG pixel dimensions, so the values must match at 1x scale.',
    )
  }

  if (metadata.dpi && (metadata.dpi.x > 96 || metadata.dpi.y > 96)) {
    errors.push(
      `dmg.background is tagged at ${Math.round(metadata.dpi.x)}x${Math.round(metadata.dpi.y)} DPI. ` +
        'Use a 1x PNG at 72 DPI so Finder and Electron Builder agree on the installer window size.',
    )
  }
}

function readPngMetadata(filePath) {
  const source = readFileSync(filePath)
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (source.length < 24 ||
      !source.subarray(0, pngSignature.length).equals(pngSignature) ||
      source.readUInt32BE(8) !== 13 ||
      source.toString('ascii', 12, 16) !== 'IHDR') {
    return null
  }

  const width = source.readUInt32BE(16)
  const height = source.readUInt32BE(20)
  let dpi = null

  for (let offset = 8; offset + 12 <= source.length;) {
    const chunkLength = source.readUInt32BE(offset)
    const chunkType = source.toString('ascii', offset + 4, offset + 8)
    const dataOffset = offset + 8
    const nextOffset = dataOffset + chunkLength + 4
    if (nextOffset > source.length) {
      return null
    }

    if (chunkType === 'pHYs' && chunkLength === 9 && source[dataOffset + 8] === 1) {
      const pixelsPerMeterX = source.readUInt32BE(dataOffset)
      const pixelsPerMeterY = source.readUInt32BE(dataOffset + 4)
      dpi = {
        x: pixelsPerMeterX * 0.0254,
        y: pixelsPerMeterY * 0.0254,
      }
    }

    if (chunkType === 'IEND') {
      break
    }
    offset = nextOffset
  }

  return { width, height, dpi }
}

function validateRuntimeDependencies({ runtimePackages, dependencies, devDependencies, errors }) {
  for (const packageName of runtimePackages) {
    if (electronProvidedPackages.has(packageName)) {
      continue
    }

    if (dependencies[packageName]) {
      continue
    }

    if (devDependencies[packageName]) {
      errors.push(`Runtime import ${packageName} is in devDependencies. Move it to dependencies so it is packaged.`)
      continue
    }

    errors.push(`Runtime import ${packageName} is not declared in dependencies.`)
  }
}

function validateRuntimeExcludes({ runtimePackages, files, errors }) {
  for (const packageName of runtimePackages) {
    const excludingPattern = files.find((pattern) => isPackageExcluded(pattern, packageName))
    if (excludingPattern) {
      errors.push(`Runtime import ${packageName} is excluded by electron-builder files pattern: ${excludingPattern}`)
    }
  }
}

function validateRuntimePackageEntrypoints({ projectRoot, runtimePackages, errors }) {
  for (const packageName of runtimePackages) {
    const packageJsonPath = packageJsonPathForPackage(projectRoot, packageName)
    if (!existsSync(packageJsonPath)) {
      continue
    }

    const packageJson = readJson(packageJsonPath)
    const rawTypeScriptEntrypoints = collectRuntimeEntrypointRefs(packageJson)
      .filter((entrypoint) => /\.[cm]?tsx?$/.test(entrypoint) && !/\.d\.[cm]?ts$/.test(entrypoint))

    if (rawTypeScriptEntrypoints.length > 0) {
      errors.push(
        `Runtime import ${packageName} resolves to raw TypeScript entrypoint(s): ${rawTypeScriptEntrypoints.join(', ')}. ` +
          'Bundle it in electron.vite.config.ts or publish JavaScript entrypoints so packaged Electron does not load .ts from node_modules.',
      )
    }
  }
}

function validateAsarUnpack({ projectRoot, runtimePackages, dependencies, asarUnpack, errors }) {
  for (const [packageName, reason] of requiredAsarUnpackPackages.entries()) {
    if (!shouldRequireAsarUnpack(projectRoot, packageName, runtimePackages, dependencies)) {
      continue
    }

    if (!hasPackagePattern(asarUnpack, packageName)) {
      errors.push(`electron-builder asarUnpack must include node_modules/${packageName}/** because it ${reason}.`)
    }
  }
}

function validateSharpRuntimePackaging({ dependencies, optionalDependencies, asarUnpack, errors }) {
  if (!dependencies.sharp && !optionalDependencies.sharp) {
    return
  }

  for (const [packageName, reason] of sharpDarwinRuntimePackages.entries()) {
    if (!dependencies[packageName] && !optionalDependencies[packageName]) {
      errors.push(`sharp runtime support must declare optionalDependency ${packageName} because it ${reason}.`)
    }

    if (!hasPackagePattern(asarUnpack, packageName)) {
      errors.push(`electron-builder asarUnpack must include node_modules/${packageName}/** because it ${reason}.`)
    }
  }
}

function shouldRequireAsarUnpack(projectRoot, packageName, runtimePackages, dependencies) {
  return runtimePackages.has(packageName) || Boolean(dependencies[packageName]) || existsSync(packageJsonPathForPackage(projectRoot, packageName))
}

function packageJsonPathForPackage(projectRoot, packageName) {
  return path.join(projectRoot, 'node_modules', ...packageName.split('/'), 'package.json')
}

function collectRuntimeEntrypointRefs(packageJson) {
  const refs = new Set()

  if (typeof packageJson.main === 'string') {
    refs.add(packageJson.main)
  }

  collectExportRefs(packageJson.exports, refs)
  return [...refs]
}

function collectExportRefs(value, refs, keyName = '') {
  if (!value) {
    return
  }

  if (typeof value === 'string') {
    if (isRuntimeExportRefKey(keyName)) {
      refs.add(value)
    }
    return
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectExportRefs(item, refs, keyName)
    }
    return
  }

  if (typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value)) {
      collectExportRefs(childValue, refs, childKey)
    }
  }
}

function isRuntimeExportRefKey(keyName) {
  return (
    keyName === '' ||
    keyName === '.' ||
    keyName.startsWith('./') ||
    runtimeExportConditions.has(keyName)
  )
}

function collectRuntimeImports(projectRoot) {
  const outputDirs = [
    path.join(projectRoot, 'out/main'),
    path.join(projectRoot, 'out/preload'),
  ].filter((dirPath) => existsSync(dirPath))

  if (outputDirs.length === 0) {
    return {
      packages: new Set(),
      usedBuildOutput: false,
    }
  }

  const specifiers = new Set()
  for (const filePath of findCodeFiles(outputDirs, ['.js', '.mjs', '.cjs'])) {
    for (const specifier of findImportSpecifiers(readText(filePath))) {
      specifiers.add(specifier)
    }
  }

  return {
    packages: new Set([...specifiers].map(toRuntimePackageName).filter(Boolean)),
    usedBuildOutput: true,
  }
}

function findCodeFiles(rootDirs, extensions) {
  const files = []
  const extensionSet = new Set(extensions)

  for (const rootDir of rootDirs) {
    visit(rootDir)
  }

  return files

  function visit(filePath) {
    const stat = statSync(filePath)
    if (stat.isDirectory()) {
      for (const entry of readdirSync(filePath)) {
        visit(path.join(filePath, entry))
      }
      return
    }

    if (stat.isFile() && extensionSet.has(path.extname(filePath))) {
      files.push(filePath)
    }
  }
}

function findImportSpecifiers(source) {
  const specifiers = new Set()
  const patterns = [
    /\bimport\s+(?:[^'"()]*?\s+from\s*)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bexport\s+(?:[^'"]*?\s+from\s*)['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]

  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      specifiers.add(match[1])
    }
  }

  return specifiers
}

function toRuntimePackageName(specifier) {
  if (!specifier || specifier.startsWith('.') || specifier.startsWith('/') || specifier.includes('\0')) {
    return null
  }

  if (/^(data|file|https?):/.test(specifier)) {
    return null
  }

  if (internalAliasPrefixes.some((prefix) => specifier.startsWith(prefix))) {
    return null
  }

  const normalized = specifier.startsWith('node:') ? specifier.slice('node:'.length) : specifier
  if (nodeBuiltins.has(specifier) || nodeBuiltins.has(normalized)) {
    return null
  }

  if (specifier.startsWith('@')) {
    const [scope, packageName] = specifier.split('/')
    return packageName ? `${scope}/${packageName}` : specifier
  }

  return specifier.split('/')[0]
}

function readNestedScalar(source, sectionName, keyName) {
  const block = readTopLevelBlock(source, sectionName)
  const pattern = new RegExp(`^\\s+${escapeRegExp(keyName)}:\\s*(.+?)\\s*$`, 'm')
  const match = block.match(pattern)
  return match ? normalizeYamlScalar(match[1]) : null
}

function readTopLevelList(source, keyName) {
  const block = readTopLevelBlock(source, keyName)
  const listItems = []

  for (const line of block.split(/\r?\n/)) {
    const match = line.match(/^\s*-\s+(.+?)\s*$/)
    if (match) {
      listItems.push(normalizeYamlScalar(match[1]))
    }
  }

  return listItems
}

function readTopLevelBlock(source, keyName) {
  const lines = source.split(/\r?\n/)
  const startIndex = lines.findIndex((line) => line.match(new RegExp(`^${escapeRegExp(keyName)}:\\s*(?:#.*)?$`)))
  if (startIndex === -1) {
    return ''
  }

  const block = []
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^\S[^:]*:\s*(?:.*)?$/.test(line)) {
      break
    }

    block.push(line)
  }

  return block.join('\n')
}

function normalizeYamlScalar(value) {
  const withoutComment = value.replace(/\s+#.*$/, '').trim()
  return withoutComment.replace(/^['"]|['"]$/g, '')
}

function isPackageExcluded(pattern, packageName) {
  const normalizedPattern = normalizePackagePattern(pattern)
  if (!normalizedPattern.startsWith('!')) return false
  const excluded = normalizedPattern.slice(1).replace(/^\*\*\//, '')
  const packagePath = `node_modules/${packageName}`
  // Excluding docs, source maps, or unused execution providers does not remove
  // the runtime package. Its remaining load path is checked by runtime smoke tests.
  return ['', '/', '/*', '/**', '/**/*'].some(suffix => excluded === packagePath + suffix)
}

function hasPackagePattern(patterns, packageName) {
  const packagePath = `node_modules/${packageName}/`
  return patterns.some((pattern) => normalizePackagePattern(pattern).includes(packagePath))
}

function normalizePackagePattern(pattern) {
  return pattern.replace(/\\/g, '/').replace(/^['"]|['"]$/g, '')
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function printResult(result) {
  for (const warning of result.warnings) {
    console.warn(`Warning: ${warning}`)
  }

  if (result.errors.length > 0) {
    console.error('Release packaging lint failed:')
    for (const error of result.errors) {
      console.error(`  - ${error}`)
    }
    process.exitCode = 1
    return
  }

  console.log(`Release packaging lint passed (${result.runtimePackages.length} runtime packages checked).`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  printResult(validateReleasePackaging(defaultProjectRoot))
}
