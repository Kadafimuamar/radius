import assert from 'node:assert/strict'
import test from 'node:test'
import { acceptanceAuthEnvironment, assertAcceptanceLaunch, disposableAcceptanceSession } from '../../scripts/apps-acceptance-target.mjs'

test('packaged auth fixture never enables development bypass or contains a real token', () => {
  assert.equal(acceptanceAuthEnvironment(true).RADIUS_AUTH_BYPASS, undefined)
  assert.equal(acceptanceAuthEnvironment(true).RADIUS_SECURE_JSON_STORE_ALLOW_PACKAGED_PLAINTEXT_READ, '1')
  assert.deepEqual(acceptanceAuthEnvironment(false), { RADIUS_AUTH_BYPASS: '1' })
  const fixture = disposableAcceptanceSession(1_000)
  assert.equal(fixture.session.expiresAt, 3_601_000)
  assert.equal(fixture.session.accessToken, 'invalid-offline-fixture-token')
  assert.match(fixture.session.user.email, /\.invalid$/)
})

const target = { packaged: true, executable: '/test/Radius.app/Contents/MacOS/Radius', archive: '/test/Radius.app/Contents/Resources/app.asar' }
const runtime = { packaged: true, executable: target.executable, appPath: target.archive, userData: '/test/profile', earlySchemeEnvironment: null }

test('acceptance verifies actual packaged launch identity', () => {
  assert.doesNotThrow(() => assertAcceptanceLaunch(target, runtime, '/test/profile'))
})
for (const [field, value] of Object.entries({ packaged: false, executable: '/other/Radius', appPath: '/dev/source', userData: '/real/profile', earlySchemeEnvironment: 'injected' })) {
  test(`acceptance rejects incorrect runtime ${field}`, () => {
    assert.throws(() => assertAcceptanceLaunch(target, { ...runtime, [field]: value }, '/test/profile'))
  })
}

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { finished } from 'node:stream/promises'
import type { TestContext } from 'node:test'
import { resolveAcceptanceTarget } from '../../scripts/apps-acceptance-target.mjs'

// Resolve the same transitive ASAR implementation as the acceptance helper.
const acceptanceFixtureRequire = createRequire(import.meta.url)
const acceptanceFixtureBuilder = createRequire(acceptanceFixtureRequire.resolve('electron-builder/package.json'))
const acceptanceFixtureAsar = createRequire(acceptanceFixtureBuilder.resolve('app-builder-lib/package.json'))('@electron/asar')
const acceptanceFixtureMembers = [
  'out/main/main.js',
  'out/main/app-worker.cjs',
  'out/preload/apps.js',
  'out/preload/apps-admin.js',
  'out/radius-webui-resources/manifest.json',
] as const

async function createAcceptanceArchiveFixture(t: TestContext, options: {
  staleMember?: typeof acceptanceFixtureMembers[number]
  missingMember?: typeof acceptanceFixtureMembers[number]
  manifest?: { name?: string; main?: string }
  executableSymlinkEscape?: boolean
} = {}) {
  const temporary = await mkdtemp(join(tmpdir(), 'radius-apps-acceptance-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  // macOS may expose the temporary directory through /var -> /private/var.
  const directory = await realpath(temporary)
  const root = join(directory, 'Radius source')
  const packagedApp = join(directory, 'Packaged Radius.app')
  const executable = join(packagedApp, 'Contents/MacOS/Radius')
  const archive = join(packagedApp, 'Contents/Resources/app.asar')
  const archiveSource = join(directory, 'asar-source')
  const electron = join(directory, 'Electron')
  const version = '0.0.0-acceptance-fixture'
  const hashes: Record<string, string> = {}

  // These executable stubs are only inspected; no process is ever launched.
  await mkdir(dirname(executable), { recursive: true })
  await mkdir(dirname(archive), { recursive: true })
  await writeFile(electron, '#!/bin/sh\nexit 99\n', { mode: 0o755 })
  if (options.executableSymlinkEscape) {
    await symlink(electron, executable)
  } else {
    await writeFile(executable, '#!/bin/sh\nexit 99\n', { mode: 0o755 })
  }

  for (const member of acceptanceFixtureMembers) {
    const contents = member.endsWith('.json')
      ? `${JSON.stringify({ fixture: member })}\n`
      : `// acceptance fixture: ${member}\n`
    hashes[member] = createHash('sha256').update(contents).digest('hex')
    await mkdir(dirname(join(root, member)), { recursive: true })
    await writeFile(join(root, member), contents)
    if (options.missingMember === member) continue
    await mkdir(dirname(join(archiveSource, member)), { recursive: true })
    await writeFile(join(archiveSource, member), options.staleMember === member ? `${contents}\n` : contents)
  }
  await writeFile(join(archiveSource, 'package.json'), JSON.stringify({
    name: 'radiusbrowser', main: './out/main/main.js', version, ...options.manifest,
  }))
  // ASAR 3.4.1 resolves with out.end()'s WriteStream, before buffered member
  // writes finish. Wait for completion and close before reading or cleanup.
  const archiveWriter = await acceptanceFixtureAsar.createPackage(archiveSource, archive)
  await finished(archiveWriter, { cleanup: true })
  assert.equal(archiveWriter.closed, true, 'ASAR fixture writer must be closed before use')
  return { root, electron, packagedApp, executable, archive, hashes, version }
}

test('acceptance resolves an unpackaged executable symlink and hashes all five built entries', async t => {
  const fixture = await createAcceptanceArchiveFixture(t)
  const electronAlias = join(dirname(fixture.electron), 'Electron alias')
  await symlink(fixture.electron, electronAlias)
  assert.deepEqual(await resolveAcceptanceTarget({ root: fixture.root, electron: electronAlias }), {
    executable: fixture.electron,
    appArguments: [fixture.root],
    packaged: false,
    hashes: fixture.hashes,
  })
})

for (const useBundleAlias of [false, true]) {
  test(`acceptance resolves a real ASAR package${useBundleAlias ? ' through a bundle symlink' : ''} with five matching entries`, async t => {
    const fixture = await createAcceptanceArchiveFixture(t)
    const packagedApp = useBundleAlias ? join(dirname(fixture.packagedApp), 'Radius alias.app') : fixture.packagedApp
    if (useBundleAlias) await symlink(fixture.packagedApp, packagedApp)
    assert.deepEqual(await resolveAcceptanceTarget({ ...fixture, packagedApp }), {
      executable: fixture.executable,
      appArguments: [],
      packaged: true,
      appPath: fixture.packagedApp,
      archive: fixture.archive,
      archiveSha256: createHash('sha256').update(await readFile(fixture.archive)).digest('hex'),
      version: fixture.version,
      hashes: fixture.hashes,
    })
  })
}

for (const member of acceptanceFixtureMembers) {
  test(`acceptance rejects a stale ASAR member: ${member}`, async t => {
    const fixture = await createAcceptanceArchiveFixture(t, { staleMember: member })
    await assert.rejects(resolveAcceptanceTarget(fixture), error => {
      assert.ok(error instanceof assert.AssertionError)
      assert.ok(error.message.includes(`Packaged build differs: ${member}`))
      assert.equal(error.expected, fixture.hashes[member])
      assert.notEqual(error.actual, error.expected)
      return true
    })
  })

  test(`acceptance rejects a missing ASAR member: ${member}`, async t => {
    const fixture = await createAcceptanceArchiveFixture(t, { missingMember: member })
    await assert.rejects(resolveAcceptanceTarget(fixture), error => {
      assert.ok(error instanceof Error)
      assert.ok(error.message.includes(member))
      assert.match(error.message, /not found/i)
      return true
    })
  })
}

for (const [field, actual, expected] of [
  ['name', 'not-radiusbrowser', 'radiusbrowser'],
  ['main', './out/main/not-radius.js', './out/main/main.js'],
] as const) {
  test(`acceptance rejects an ASAR package with the wrong ${field}`, async t => {
    const fixture = await createAcceptanceArchiveFixture(t, { manifest: { [field]: actual } })
    await assert.rejects(resolveAcceptanceTarget(fixture), {
      code: 'ERR_ASSERTION', actual, expected,
    })
  })
}

test('acceptance rejects an executable symlink that escapes an otherwise valid bundle', async t => {
  const fixture = await createAcceptanceArchiveFixture(t, { executableSymlinkEscape: true })
  await assert.rejects(resolveAcceptanceTarget(fixture), error => {
    assert.ok(error instanceof assert.AssertionError)
    assert.match(error.message, /Package executable must not escape the bundle/)
    assert.equal(error.actual, fixture.electron)
    assert.equal(error.expected, fixture.executable)
    return true
  })
})

test('concurrent ASAR fixtures return only after every member is readable', { concurrency: 8 }, async t => {
  await Promise.all(Array.from({ length: 16 }, (_, index) => t.test(`fixture ${index + 1}`, async t => {
    const fixture = await createAcceptanceArchiveFixture(t)
    // Read the trailing member immediately, without an intervening async yield.
    assert.deepEqual(JSON.parse(acceptanceFixtureAsar.extractFile(fixture.archive, 'package.json').toString('utf8')), {
      name: 'radiusbrowser', main: './out/main/main.js', version: fixture.version,
    })
    for (const member of acceptanceFixtureMembers) {
      assert.deepEqual(acceptanceFixtureAsar.extractFile(fixture.archive, member), await readFile(join(fixture.root, member)), member)
    }
    await assert.doesNotReject(resolveAcceptanceTarget(fixture))
  })))
})
