import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { validateReleasePackaging } from '../../scripts/lint-release-packaging.mjs'

test('release packaging lint accepts production icons and packaged runtime dependencies', () => {
  const fixture = createFixture({
    packageJson: {
      name: 'fixture-app',
      version: '1.0.0',
      type: 'module',
      dependencies: {
        '@earendil-works/pi-ai': '1.0.0',
        'node-pty': '1.0.0',
        'sharp': '0.34.5',
      },
      optionalDependencies: {
        '@img/sharp-darwin-arm64': '0.34.5',
        '@img/sharp-darwin-x64': '0.34.5',
        '@img/sharp-libvips-darwin-arm64': '1.2.4',
        '@img/sharp-libvips-darwin-x64': '1.2.4',
      },
      devDependencies: {},
    },
    builderConfig: [
      'files:',
      '  - out/**',
      "  - '!out/internal-pages/**'",
      'asarUnpack:',
      "  - 'node_modules/@earendil-works/pi-ai/**'",
      "  - 'node_modules/@img/sharp-darwin-arm64/**'",
      "  - 'node_modules/@img/sharp-darwin-x64/**'",
      "  - 'node_modules/@img/sharp-libvips-darwin-arm64/**'",
      "  - 'node_modules/@img/sharp-libvips-darwin-x64/**'",
      "  - 'node_modules/node-pty/**'",
      'mac:',
      '  icon: resources/build/icons/radius-prod.icns',
      'dmg:',
      '  icon: resources/build/icons/radius-prod.icns',
      '',
    ].join('\n'),
    mainSource: [
      "import '@earendil-works/pi-ai'",
      "import 'node-pty'",
      "import 'sharp'",
      "import { app } from 'electron'",
      "import { readFile } from 'node:fs/promises'",
      '',
    ].join('\n'),
    iconName: 'radius-prod.icns',
  })

  const result = validateReleasePackaging(fixture)

  assert.deepEqual(result.errors, [])
  assert.equal(result.usedBuildOutput, true)
})

test('release packaging lint rejects dev icons, unpacked SDKs, excluded runtime deps, and devDependency-only runtime deps', () => {
  const fixture = createFixture({
    packageJson: {
      name: 'fixture-app',
      version: '1.0.0',
      type: 'module',
      dependencies: {},
      devDependencies: {
        '@earendil-works/pi-ai': '1.0.0',
      },
    },
    builderConfig: [
      'files:',
      '  - out/**',
      "  - '!out/internal-pages/**'",
      "  - '!node_modules/@earendil-works/pi-ai/**'",
      'asarUnpack:',
      "  - 'node_modules/node-pty/**'",
      'mac:',
      '  icon: resources/build/icons/radius-dev.icns',
      'dmg:',
      '  icon: resources/build/icons/radius-dev.icns',
      '',
    ].join('\n'),
    mainSource: "import '@earendil-works/pi-ai'\n",
    iconName: 'radius-dev.icns',
  })

  const result = validateReleasePackaging(fixture)
  const message = result.errors.join('\n')

  assert.match(message, /must not use the development icon/)
  assert.match(message, /Move it to dependencies/)
  assert.match(message, /excluded by electron-builder files pattern/)
  assert.match(message, /asarUnpack must include node_modules\/@earendil-works\/pi-ai/)
})

test('release packaging lint distinguishes optional provider pruning from excluding a runtime package', () => {
  for (const [pattern, excluded] of [
    ['!node_modules/onnxruntime-web/dist/!(ort.node.min.js|ort.node.min.mjs|ort-wasm-simd-threaded.mjs|ort-wasm-simd-threaded.wasm)', false],
    ['!node_modules/onnxruntime-web/lib/**', false],
    ['!node_modules/onnxruntime-web/**', true],
    ['!**/node_modules/onnxruntime-web/**/*', true],
  ]) {
    const fixture = createFixture({
      packageJson: { name: 'fixture-app', version: '1.0.0', dependencies: { 'onnxruntime-web': '1.30.0' } },
      builderConfig: ['files:', '  - out/**', "  - '!out/internal-pages/**'", `  - '${pattern}'`,
        'mac:', '  icon: resources/build/icons/radius-prod.icns', ''].join('\n'),
      mainSource: "import 'onnxruntime-web'\n",
      iconName: 'radius-prod.icns',
    })
    const errors = validateReleasePackaging(fixture).errors.filter(message => message.includes('excluded by electron-builder'))
    assert.equal(errors.length > 0, excluded, pattern)
  }
})

test('release packaging lint rejects runtime packages that expose raw TypeScript entrypoints', () => {
  const fixture = createFixture({
    packageJson: {
      name: 'fixture-app',
      version: '1.0.0',
      type: 'module',
      dependencies: {
        '@inspector/logger': '0.0.1',
      },
      devDependencies: {},
    },
    builderConfig: [
      'files:',
      '  - out/**',
      "  - '!out/internal-pages/**'",
      'mac:',
      '  icon: resources/build/icons/radius-prod.icns',
      'dmg:',
      '  icon: resources/build/icons/radius-prod.icns',
      '',
    ].join('\n'),
    mainSource: "import { createLogger } from '@inspector/logger'\n",
    iconName: 'radius-prod.icns',
    packages: {
      '@inspector/logger': {
        name: '@inspector/logger',
        main: './src/index.ts',
        exports: {
          '.': './src/index.ts',
        },
      },
    },
  })

  const result = validateReleasePackaging(fixture)
  const message = result.errors.join('\n')

  assert.match(message, /Runtime import @inspector\/logger resolves to raw TypeScript entrypoint/)
  assert.match(message, /Bundle it in electron\.vite\.config\.ts/)
})

test('release packaging lint allows source-only export conditions with JavaScript runtime entrypoints', () => {
  const fixture = createFixture({
    packageJson: {
      name: 'fixture-app',
      version: '1.0.0',
      type: 'module',
      dependencies: {
        '@fixture/sourceful': '1.0.0',
      },
      devDependencies: {},
    },
    builderConfig: [
      'files:',
      '  - out/**',
      "  - '!out/internal-pages/**'",
      'mac:',
      '  icon: resources/build/icons/radius-prod.icns',
      'dmg:',
      '  icon: resources/build/icons/radius-prod.icns',
      '',
    ].join('\n'),
    mainSource: "import '@fixture/sourceful'\n",
    iconName: 'radius-prod.icns',
    packages: {
      '@fixture/sourceful': {
        name: '@fixture/sourceful',
        main: './index.cjs',
        module: './index.js',
        exports: {
          '.': {
            '@fixture/source': './src/index.ts',
            types: './index.d.ts',
            import: './index.js',
            require: './index.cjs',
          },
        },
      },
    },
  })

  assert.deepEqual(validateReleasePackaging(fixture).errors, [])
})

test('release packaging lint rejects sharp without macOS runtime packages and unpack rules', () => {
  const fixture = createFixture({
    packageJson: {
      name: 'fixture-app',
      version: '1.0.0',
      type: 'module',
      dependencies: {
        'sharp': '0.34.5',
      },
      optionalDependencies: {},
      devDependencies: {},
    },
    builderConfig: [
      'files:',
      '  - out/**',
      "  - '!out/internal-pages/**'",
      'asarUnpack:',
      'mac:',
      '  icon: resources/build/icons/radius-prod.icns',
      'dmg:',
      '  icon: resources/build/icons/radius-prod.icns',
      '',
    ].join('\n'),
    mainSource: "import 'sharp'\n",
    iconName: 'radius-prod.icns',
  })

  const result = validateReleasePackaging(fixture)
  const message = result.errors.join('\n')

  assert.match(message, /optionalDependency @img\/sharp-darwin-arm64/)
  assert.match(message, /optionalDependency @img\/sharp-libvips-darwin-arm64/)
  assert.match(message, /asarUnpack must include node_modules\/@img\/sharp-darwin-arm64/)
  assert.match(message, /asarUnpack must include node_modules\/@img\/sharp-libvips-darwin-arm64/)
})

test('release packaging lint rejects broad dependency copies, staging pages, and build-only production dependencies', () => {
  const fixture = createFixture({
    packageJson: {
      name: 'fixture-app',
      version: '1.0.0',
      type: 'module',
      dependencies: {
        '@inspector/brand': '0.0.1',
        '@sandbox-technologies/release-kit': '1.0.0',
      },
      devDependencies: {},
    },
    builderConfig: [
      'files:',
      '  - out/**',
      '  - node_modules/**',
      'mac:',
      '  icon: resources/build/icons/radius-prod.icns',
      'dmg:',
      '  icon: resources/build/icons/radius-prod.icns',
      '',
    ].join('\n'),
    mainSource: '',
    iconName: 'radius-prod.icns',
  })

  const message = validateReleasePackaging(fixture).errors.join('\n')
  assert.match(message, /must not copy the entire dependency tree/)
  assert.match(message, /must exclude staging-only out\/internal-pages/)
  assert.match(message, /Build-only package @inspector\/brand must be in devDependencies/)
  assert.match(message, /Build-only package @sandbox-technologies\/release-kit must be in devDependencies/)
})

test('release packaging lint rejects Retina DMG backgrounds that open at double size', () => {
  const fixture = createFixture({
    packageJson: {
      name: 'fixture-app',
      version: '1.0.0',
      type: 'module',
      dependencies: {},
      devDependencies: {},
    },
    builderConfig: [
      'files:',
      '  - out/**',
      "  - '!out/internal-pages/**'",
      'mac:',
      '  icon: resources/build/icons/radius-prod.icns',
      'dmg:',
      '  icon: resources/build/icons/radius-prod.icns',
      '  background: resources/build/dmg-background.png',
      '  window:',
      '    width: 640',
      '    height: 420',
      '',
    ].join('\n'),
    mainSource: '',
    iconName: 'radius-prod.icns',
    dmgBackground: { width: 1280, height: 840, dpi: 144 },
  })

  const message = validateReleasePackaging(fixture).errors.join('\n')

  assert.match(message, /dmg\.background is 1280x840, but dmg\.window is 640x420/)
  assert.match(message, /tagged at 144x144 DPI/)
})

test('release packaging lint accepts a 1x DMG background matching its window', () => {
  const fixture = createFixture({
    packageJson: {
      name: 'fixture-app',
      version: '1.0.0',
      type: 'module',
      dependencies: {},
      devDependencies: {},
    },
    builderConfig: [
      'files:',
      '  - out/**',
      "  - '!out/internal-pages/**'",
      'mac:',
      '  icon: resources/build/icons/radius-prod.icns',
      'dmg:',
      '  icon: resources/build/icons/radius-prod.icns',
      '  background: resources/build/dmg-background.png',
      '  window:',
      '    width: 640',
      '    height: 420',
      '',
    ].join('\n'),
    mainSource: '',
    iconName: 'radius-prod.icns',
    dmgBackground: { width: 640, height: 420, dpi: 72 },
  })

  assert.deepEqual(validateReleasePackaging(fixture).errors, [])
})

function createFixture({ packageJson, builderConfig, mainSource, iconName, packages = {}, dmgBackground = null }) {
  const root = mkdtempSync(path.join(tmpdir(), 'radius-release-packaging-lint-'))

  mkdirSync(path.join(root, 'out/main'), { recursive: true })
  mkdirSync(path.join(root, 'resources/build/icons'), { recursive: true })

  writeFileSync(path.join(root, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`)
  writeFileSync(path.join(root, 'electron-builder.yml'), builderConfig)
  writeFileSync(path.join(root, 'out/main/main.js'), mainSource)
  writeFileSync(path.join(root, 'resources/build/icons', iconName), 'icon')

  if (dmgBackground) {
    writeFileSync(
      path.join(root, 'resources/build/dmg-background.png'),
      createPngMetadata(dmgBackground),
    )
  }

  for (const [packageName, packageManifest] of Object.entries(packages)) {
    const packagePath = path.join(root, 'node_modules', ...packageName.split('/'))
    mkdirSync(packagePath, { recursive: true })
    writeFileSync(path.join(packagePath, 'package.json'), `${JSON.stringify(packageManifest, null, 2)}\n`)
  }

  return root
}

function createPngMetadata({ width, height, dpi }) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(25)
  ihdr.writeUInt32BE(13, 0)
  ihdr.write('IHDR', 4, 'ascii')
  ihdr.writeUInt32BE(width, 8)
  ihdr.writeUInt32BE(height, 12)
  ihdr[16] = 8
  ihdr[17] = 6

  const phys = Buffer.alloc(21)
  phys.writeUInt32BE(9, 0)
  phys.write('pHYs', 4, 'ascii')
  const pixelsPerMeter = Math.round(dpi / 0.0254)
  phys.writeUInt32BE(pixelsPerMeter, 8)
  phys.writeUInt32BE(pixelsPerMeter, 12)
  phys[16] = 1

  const iend = Buffer.alloc(12)
  iend.write('IEND', 4, 'ascii')

  return Buffer.concat([signature, ihdr, phys, iend])
}
