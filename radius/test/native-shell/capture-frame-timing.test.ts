import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import test from 'node:test'

const { auditCapturedClock, auditHostClockSamples } = createRequire(import.meta.url)('../../scripts/lib/captured-switch-timing.cjs')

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
    const report = JSON.parse(execFileSync(executable, ['--probe-host-clocks'], { encoding: 'utf8', timeout: 5_000 }))
    assert.equal(report.samples.length, 256)
    assert.equal(report.presentationCalibration, false)
    const audit = auditHostClockSamples(report.samples, report.timebaseNumer, report.timebaseDenom)
    assert.equal(audit.passed, true, JSON.stringify({ audit, samples: audit.issues.map((issue: { index: number }) => report.samples[issue.index]) }))
    const serialized = JSON.parse(execFileSync(executable, ['--self-test-frame-serialization'], { encoding: 'utf8', timeout: 5_000 }))
    assert.equal(serialized.schemaVersion, 2)
    const serializedAudit = auditCapturedClock(serialized)
    assert.equal(serializedAudit.clockQualified, true, JSON.stringify(serializedAudit))
    assert.equal(serializedAudit.presentationComparison.fullMetadataKnown, true)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
