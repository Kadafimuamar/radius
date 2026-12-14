// Test-only launch selection. Never rewrite app.isPackaged or package contents.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, readFile, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
export const acceptanceBuildFiles = [
  'out/main/main.js', 'out/main/app-worker.cjs', 'out/preload/apps.js',
  'out/preload/apps-admin.js', 'out/radius-webui-resources/manifest.json',
]
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

export async function resolveAcceptanceTarget({ root, electron, packagedApp }) {
  const hashes = {}
  for (const file of acceptanceBuildFiles) hashes[file] = hash(await readFile(join(root, file)))
  if (!packagedApp) return { executable: await realpath(electron), appArguments: [root], packaged: false, hashes }
  const appPath = await realpath(packagedApp)
  assert.ok(appPath.endsWith('.app'), 'Package acceptance requires a macOS .app bundle')
  const executable = await realpath(join(appPath, 'Contents/MacOS/Radius'))
  assert.equal(executable, join(appPath, 'Contents/MacOS/Radius'), 'Package executable must not escape the bundle')
  await access(executable, 1)
  const archive = join(appPath, 'Contents/Resources/app.asar')
  const builder = createRequire(require.resolve('electron-builder/package.json'))
  const asar = createRequire(builder.resolve('app-builder-lib/package.json'))('@electron/asar')
  const manifest = JSON.parse(asar.extractFile(archive, 'package.json'))
  assert.equal(manifest.name, 'radiusbrowser')
  assert.equal(manifest.main, './out/main/main.js')
  for (const file of acceptanceBuildFiles) {
    assert.equal(hash(asar.extractFile(archive, file)), hashes[file], `Packaged build differs: ${file}`)
  }
  // Both the ASAR and its unpacked resources matter. These five entry hashes
  // are launch parity checks, not a complete release-integrity attestation.
  return { executable, appArguments: [], packaged: true, appPath, archive,
    archiveSha256: hash(await readFile(archive)), version: manifest.version, hashes }
}

export function acceptanceAuthEnvironment(packaged) {
  return packaged ? {
    RADIUS_SECURE_JSON_STORE_ALLOW_PACKAGED_PLAINTEXT_READ: '1',
    ELECTRON_OS_CRYPT_APP_NAME: 'Radius Apps Disposable Package Test',
    RADIUS_TEST_SKIP_AUTH_PROTOCOL_REGISTRATION: '1',
  } : { RADIUS_AUTH_BYPASS: '1' }
}

export function disposableAcceptanceSession(now = Date.now()) {
  return { pkce: null, session: {
    accessToken: 'invalid-offline-fixture-token', refreshToken: 'invalid-offline-fixture-refresh',
    sessionId: 'radius-apps-package-fixture', expiresAt: now + 60 * 60 * 1000,
    user: { id: 'radius-apps-package-fixture', email: 'apps-fixture@radius.invalid',
      emailVerified: true, firstName: 'Disposable', lastName: 'Fixture' },
  } }
}

export function assertAcceptanceLaunch(target, runtime, profile) {
  assert.equal(runtime.packaged, target.packaged, 'Runtime packaging state must match the selected target')
  assert.equal(runtime.userData, profile, 'Runtime must use the disposable profile')
  assert.equal(runtime.earlySchemeEnvironment, null, 'Acceptance must not inject development scheme registration')
  assert.equal(resolve(runtime.executable), target.executable, 'Inspector must belong to the exact selected executable')
  if (target.packaged) assert.equal(runtime.appPath, target.archive, 'Package must load its own ASAR entrypoint')
}

export function completeAcceptanceResult(scenario, teardown) {
  const scenarioPassed = scenario?.passed === true
  return { ...scenario, scenarioPassed, teardown, phase: 'complete',
    passed: scenarioPassed && teardown.childExitCode === 0 && teardown.interrupted === false
      && teardown.displayRemoved === true && teardown.originalDisplaysPreserved === true }
}
