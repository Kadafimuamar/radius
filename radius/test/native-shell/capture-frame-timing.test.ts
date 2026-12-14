import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

test('native recorder validates display-clock samples and bounded capture without GUI access', {
  skip: process.platform !== 'darwin', timeout: 60_000,
}, () => {
  const directory = mkdtempSync(join(tmpdir(), 'radius-capture-clock-'))
  const executable = join(directory, 'capture')
  try {
    execFileSync('swiftc', ['-O', '-parse-as-library',
      fileURLToPath(new URL('./fixtures/pane-handoff-capture.swift', import.meta.url)), '-o', executable],
    { timeout: 45_000, stdio: 'pipe' })
    for (const flag of ['--self-test-frame-timing', '--self-test-timeout-policy']) {
      assert.match(execFileSync(executable, [flag], { encoding: 'utf8', timeout: 5_000 }), /^PASS:/)
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
