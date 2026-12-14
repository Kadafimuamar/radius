import assert from 'node:assert/strict'
import test from 'node:test'
import { completeAcceptanceResult } from '../../scripts/apps-acceptance-target.mjs'

const clean = { childExitCode: 0, interrupted: false, displayRemoved: true, originalDisplaysPreserved: true }
test('scenario success is provisional until clean process and display teardown', () => {
  assert.deepEqual(completeAcceptanceResult({ passed: true, stages: ['installed'] }, clean), {
    passed: true, stages: ['installed'], scenarioPassed: true, teardown: clean, phase: 'complete',
  })
})
for (const scenario of [undefined, {}, { passed: false }, { passed: 'true' }]) {
  test(`missing or unsuccessful scenario cannot produce success: ${JSON.stringify(scenario)}`, () => {
    assert.equal(completeAcceptanceResult(scenario, clean).passed, false)
  })
}
for (const partial of [{ childExitCode: 1 }, { childExitCode: null }, { interrupted: true },
  { displayRemoved: false }, { originalDisplaysPreserved: false }, { displayRemoved: undefined }]) {
  test(`teardown failure overrides a successful scenario: ${JSON.stringify(partial)}`, () => {
    const result = completeAcceptanceResult({ passed: true }, { ...clean, ...partial })
    assert.equal(result.scenarioPassed, true)
    assert.equal(result.passed, false)
  })
}
