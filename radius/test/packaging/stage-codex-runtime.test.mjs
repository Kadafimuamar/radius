import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const radiusRoot = path.resolve(testDir, '../..')
const repoRoot = path.resolve(radiusRoot, '..')
const scriptPath = path.join(radiusRoot, 'scripts', 'stage-codex-runtime.mjs')
const manifestPath = path.join(radiusRoot, 'resources', 'agent-binaries.yaml')
const codexVersion = '0.177.1'

test('agent binary manifest pins Codex consistently with package and lock files', () => {
  const manifest = YAML.parse(readFileSync(manifestPath, 'utf8'))
  const codex = manifest.agents.codex
  const packageJson = JSON.parse(readFileSync(path.join(radiusRoot, 'package.json'), 'utf8'))
  const lockfile = YAML.parse(readFileSync(path.join(repoRoot, 'pnpm-lock.yaml'), 'utf8'))

  assert.equal(codex.package, '@openai/codex')
  assert.equal(codex.version, codexVersion)
  assert.equal(packageJson.devDependencies[codex.package], codex.version)
  assert.match(packageJson.scripts.predev, /prepare-dev-runtime\.mjs/)
  assert.match(
    readFileSync(path.join(radiusRoot, 'scripts', 'prepare-dev-runtime.mjs'), 'utf8'),
    /stage-codex-runtime\.mjs/,
  )
  assert.doesNotMatch(packageJson.scripts.build, /pnpm stage:codex-runtime/)
  assert.equal(lockfile.importers.radius.devDependencies[codex.package].specifier, codex.version)
  assert.ok(lockfile.packages[`${codex.package}@${codex.version}`])

  for (const [target, platform] of Object.entries(codex.platforms)) {
    assert.ok(lockfile.packages[`${codex.package}@${codex.version}-${target}`])
    assert.equal(
      lockfile.snapshots[`${codex.package}@${codex.version}`].optionalDependencies[platform.package],
      `${codex.package}@${codex.version}-${target}`,
    )
    if (target.startsWith('darwin-')) {
      assert.match(platform.download.url, /^https:\/\/registry\.npmjs\.org\//)
      assert.match(platform.download.integrity, /^sha512-/)
      assert.equal(platform.download.teamIdentifier, '2DC432GLL2')
    }
  }
})

test('stages the pinned native Codex binary for the target architecture', () => {
  const fixtureRoot = createCodexFixture('darwin', 'arm64')

  const output = execFileSync(process.execPath, [
    scriptPath,
    '--project-root',
    fixtureRoot,
    '--platform',
    'darwin',
    '--arch',
    'arm64',
  ], { encoding: 'utf8' })

  const stagedVendorRoot = path.join(
    fixtureRoot,
    'resources',
    'codex',
    'darwin-arm64',
    'vendor',
    'aarch64-apple-darwin',
  )
  const stagedBinary = path.join(stagedVendorRoot, 'bin', 'codex')
  assert.match(output, new RegExp(`Staged @openai/codex ${codexVersion.replaceAll('.', '\\.')} for darwin-arm64`))
  assert.equal(readFileSync(stagedBinary, 'utf8'), fakeBinaryBody())
  assert.notEqual(statSync(stagedBinary).mode & 0o111, 0)
  assert.equal(readFileSync(path.join(stagedVendorRoot, 'codex-path', 'rg'), 'utf8'), fakeBinaryBody())
  assert.notEqual(statSync(path.join(stagedVendorRoot, 'codex-path', 'rg')).mode & 0o111, 0)
})

test('rejects a missing native Codex platform package', () => {
  const fixtureRoot = createCodexFixture('darwin', 'arm64')
  rmSync(path.join(fixtureRoot, 'node_modules', '@openai', 'codex-darwin-arm64'), {
    recursive: true,
    force: true,
  })

  const result = spawnSync(process.execPath, [
    scriptPath,
    '--project-root',
    fixtureRoot,
    '--platform',
    'darwin',
    '--arch',
    'arm64',
  ], { encoding: 'utf8' })

  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /could not resolve @openai\/codex-darwin-arm64/)
})

test('rejects unsupported target architectures', () => {
  const fixtureRoot = createCodexFixture('darwin', 'arm64')

  const result = spawnSync(process.execPath, [
    scriptPath,
    '--project-root',
    fixtureRoot,
    '--platform',
    'darwin',
    '--arch',
    'riscv64',
  ], { encoding: 'utf8' })

  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /platforms\.darwin-riscv64 must be an object/)
})

function createCodexFixture(platform, arch) {
  const root = mkdtempSync(path.join(tmpdir(), 'radius-stage-codex-runtime-'))
  writeJson(path.join(root, 'package.json'), {
    private: true,
    devDependencies: {
      '@openai/codex': codexVersion,
    },
  })
  writeAgentManifest(root, platform, arch)

  writeJson(path.join(root, 'node_modules', '@openai', 'codex', 'package.json'), {
    name: '@openai/codex',
    version: codexVersion,
  })

  const platformPackage = `codex-${platform}-${arch}`
  const packageRoot = path.join(root, 'node_modules', '@openai', platformPackage)
  writeJson(path.join(packageRoot, 'package.json'), {
    name: `@openai/${platformPackage}`,
    version: `${codexVersion}-${platform}-${arch}`,
  })

  const vendorRoot = path.join(packageRoot, 'vendor', 'aarch64-apple-darwin')
  const binaryPath = path.join(vendorRoot, 'bin', 'codex')
  mkdirSync(path.dirname(binaryPath), { recursive: true })
  writeFileSync(binaryPath, fakeBinaryBody())
  chmodSync(binaryPath, 0o644)
  const rgPath = path.join(vendorRoot, 'codex-path', 'rg')
  mkdirSync(path.dirname(rgPath), { recursive: true })
  writeFileSync(rgPath, fakeBinaryBody())
  chmodSync(rgPath, 0o644)
  writeJson(path.join(vendorRoot, 'codex-package.json'), {
    version: `${codexVersion}-${platform}-${arch}`,
  })

  return root
}

function writeAgentManifest(root, platform, arch) {
  const vendorTriple = platform === 'darwin' && arch === 'arm64'
    ? 'aarch64-apple-darwin'
    : `${arch}-${platform}`
  const binaryPath = platform === 'win32' ? 'bin/codex.exe' : 'bin/codex'
  const fixtureManifestPath = path.join(root, 'resources', 'agent-binaries.yaml')
  mkdirSync(path.dirname(fixtureManifestPath), { recursive: true })
  writeFileSync(fixtureManifestPath, YAML.stringify({
    schemaVersion: 1,
    agents: {
      codex: {
        source: 'npm',
        package: '@openai/codex',
        version: codexVersion,
        outputResource: 'codex',
        platforms: {
          [`${platform}-${arch}`]: {
            package: `@openai/codex-${platform}-${arch}`,
            vendorTriple,
            binaryPath,
            chmod: [
              binaryPath,
              'codex-path/rg',
            ],
          },
        },
      },
    },
  }))
}

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

function fakeBinaryBody() {
  return '#!/bin/sh\n'.repeat(200)
}
