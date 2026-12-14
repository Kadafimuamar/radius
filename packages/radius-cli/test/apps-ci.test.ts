import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('Turbo tracks the external Apps sources and fixtures exercised by CLI tests', () => {
  const config = JSON.parse(readFileSync(new URL('../turbo.json', import.meta.url), 'utf8'))
  for (const input of [
    '$TURBO_ROOT$/radius/src/main/features/apps/**',
    '$TURBO_ROOT$/radius/src/shared/apps/**',
    '$TURBO_ROOT$/examples/radius-apps-v2/**',
  ]) {
    assert.ok(config.tasks.test.inputs.includes(input), `Missing affected-selection/cache input: ${input}`)
  }
})
