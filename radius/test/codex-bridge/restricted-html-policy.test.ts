import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { codexRestrictedHtmlSandbox } from '../../src/main/lib/codex/restricted-html-policy.ts'
import { verifyAgentRuntimeExecutableContract } from '../../src/main/lib/agent-runtime/binary-installer.ts'

test('restricted process policy rejects unsupported platforms, root/overlapping grants and path injection', () => {
  const base = { executable: '/bin/cat', nativeHome: '/fixture/native', stateDirectory: '/fixture/state', platform: 'darwin' as const }
  assert.match(codexRestrictedHtmlSandbox(base), /deny file-read-data/)
  assert.match(codexRestrictedHtmlSandbox(base), /deny process-exec/)
  assert.throws(() => codexRestrictedHtmlSandbox({ ...base, platform: 'linux' }), /macOS/)
  assert.throws(() => codexRestrictedHtmlSandbox({ ...base, nativeHome: '/' }), /root/)
  assert.throws(() => codexRestrictedHtmlSandbox({ ...base, stateDirectory: '/fixture' }), /separate roots/)
  assert.throws(() => codexRestrictedHtmlSandbox({ ...base, stateDirectory: '/fixture/native/state' }), /separate roots/)
  for (const value of ['relative', '/fixture/../native', '/fixture/evil\n(allow default)']) {
    assert.throws(() => codexRestrictedHtmlSandbox({ ...base, nativeHome: value }), /canonical/)
  }
  assert.ok(codexRestrictedHtmlSandbox({ ...base, nativeHome: '/fixture/a"b' }).includes('/fixture/a\\"b'))
})

test('contract attestation verifies even a staged executable against manifest digest and exact version without downloading', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'radius-contract-hash-')))
  try {
    const binary = join(root, 'codex')
    const manifest = join(root, 'manifest.yaml')
    const bytes = 'fixture-only-executable-content'
    const digest = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
    await writeFile(binary, bytes)
    await writeFile(manifest, JSON.stringify({ schemaVersion: 1, agents: { codex: { version: '0.164.0', platforms: {
      'darwin-arm64': { chmod: [], download: { url: 'https://registry.npmjs.org/fixture/-/fixture.tgz', integrity: digest,
        executablePath: 'package/codex', fileIntegrities: { 'package/codex': digest } } },
    } } } }))
    const options = { agentId: 'codex' as const, platform: 'darwin' as const, arch: 'arm64', manifestPath: manifest, runtimeRoot: join(root, 'runtime'), fetchImpl: async () => { throw new Error('No download allowed') } }
    assert.equal(await verifyAgentRuntimeExecutableContract(binary, '0.164.0', options), binary)
    await assert.rejects(verifyAgentRuntimeExecutableContract(binary, '0.164.1', options), /version/)
    await assert.rejects(verifyAgentRuntimeExecutableContract('codex', '0.164.0', options), /absolute/)
    await writeFile(binary, 'changed')
    await assert.rejects(verifyAgentRuntimeExecutableContract(binary, '0.164.0', options), /pinned contract/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
