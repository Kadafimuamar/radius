// Inside a macOS Tart guest, point RADIUS_ELECTRON_EXEC_PATH at the staged
// ReleaseSelfRBE binary. Copy build-receipt.json alongside Electron.app.
// The fork and stable have the same version number, so verify the framework.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'

const pin = JSON.parse(readFileSync(new URL('./chat-fork-pin.json', import.meta.url), 'utf8'))
const root = resolve(import.meta.dirname, '../../..')
assert.equal(process.platform, 'darwin')
assert.match(execFileSync('/usr/sbin/sysctl', ['-n', 'hw.model'], { encoding: 'utf8' }), /^VirtualMac/)
assert.ok(process.env.RADIUS_ELECTRON_EXEC_PATH, 'Set the staged Electron executable path')
assert.ok(!process.env.RADIUS_PACKAGED_EXEC_PATH, 'The packaged binary would override the fork pin')
const electron = realpathSync(process.env.RADIUS_ELECTRON_EXEC_PATH)
const out = resolve(electron, '../../../..')
const receipt = JSON.parse(readFileSync(join(out, 'build-receipt.json'), 'utf8'))
const launcher = 'Electron.app/Contents/MacOS/Electron'
assert.equal(electron, join(out, launcher))
assert.equal(receipt.source.fullCommit, pin.commit)
assert.deepEqual(receipt.source.dirtyFiles, [])
assert.equal(receipt.build.build, 'ReleaseSelfRBE')
assert.equal(receipt.binary.path, join(receipt.worktreeRoot, 'src/out', receipt.build.build, launcher))

async function checkHash(path, expected) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  assert.equal(hash.digest('hex'), expected, 'Unexpected fork artifact at ' + path)
}
await checkHash(electron, pin.launcherSha256)
await checkHash(join(out, 'Electron.app/Contents/Frameworks/Electron Framework.framework/Electron Framework'), pin.frameworkSha256)

const env = { ...process.env, RADIUS_ELECTRON_EXEC_PATH: electron }
delete env.ELECTRON_RUN_AS_NODE
for (const turns of ['50', '5000']) {
  execFileSync(electron, [join(import.meta.dirname, 'chat-delivery-benchmark.mjs'), '--use-mock-keychain'], {
    cwd: root, stdio: 'inherit', env: { ...env, RADIUS_CHAT_BENCH_TURNS: turns, RADIUS_CHAT_BENCH_RAW: '1' },
  })
}
execFileSync(process.execPath, ['--test', '--test-reporter=tap', 'test/chat/chat-restoration-radius-e2e.test.mjs'], {
  cwd: root, stdio: 'inherit', env: { ...env, RADIUS_CHAT_RESTORE_E2E: '1' },
})
