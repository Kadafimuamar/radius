import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

const { summarizeCapturedSwitches } = createRequire(import.meta.url)('../../scripts/lib/captured-switch-timing.cjs')
const frame = (at: string, color: number) => ({ displayMachTicks: at, fixtureColorCounts: color === 0 ? [6000, 0] : [0, 6000] })
const command = (at: string, color: number) => ({ tabCount: 30, color, inputClock: 'mach_absolute_time', inputDispatchMachTicks: at, inputReturnMachTicks: at })
const timing = (frames = [frame('1', 0), frame('11', 0), frame('15', 1), frame('25', 0)]) => ({
  clock: 'mach_absolute_time', timebaseNumer: 1_000_000, timebaseDenom: 1, qualified: true, frames,
})

test('matches destination pixels after native input, not callback or any changed frame', () => {
  const report = summarizeCapturedSwitches([command('10', 1), command('20', 0)], timing())
  assert.deepEqual(report.samples.map((sample: { inputToCapturedDestinationMs: number }) => sample.inputToCapturedDestinationMs), [5, 5])
  assert.equal(report.semanticMatchingPassed, true)
  assert.equal(report.performanceAcceptance, false, 'A diagnostic alone never qualifies the product matrix')
})

test('preserves unqualified clock status rather than manufacturing a latency pass', () => {
  const report = summarizeCapturedSwitches([command('10', 1)], { ...timing(), qualified: false })
  assert.equal(report.clockQualified, false)
  assert.equal(report.performanceAcceptance, false)
})

test('rejects missing source, mixed transition pixels and late destination', () => {
  const report = summarizeCapturedSwitches([command('10', 1), command('20', 0)], timing([
    frame('1', 0), { displayMachTicks: '15', fixtureColorCounts: [6000, 6000] }, frame('21', 1),
  ]))
  assert.equal(report.semanticMatchingPassed, false)
  assert.equal(report.groups[0].failures, 2)
  assert.match(report.samples[0].failure, /No correct destination/)
  assert.match(report.samples[1].failure, /Outgoing fixture/)
})

test('requires exact integer timestamps, a common clock and monotonic sequence', () => {
  assert.throws(() => summarizeCapturedSwitches([command('10', 1)], timing([frame('4', 0), frame('3', 1)])), /not monotonic/)
  assert.throws(() => summarizeCapturedSwitches([command('10', 1), command('9', 0)], timing()), /not ordered/)
  assert.throws(() => summarizeCapturedSwitches([{ ...command('10', 1), inputDispatchMachTicks: 10 }], timing()), /exact Mach/)
  assert.throws(() => summarizeCapturedSwitches([command('10', 1)], { ...timing(), timebaseDenom: 0 }), /Invalid capture/)
  assert.throws(() => summarizeCapturedSwitches([{ ...command('10', 1), inputClock: 'wall' }], timing()), /Invalid switch/)
})

test('subtracts large ticks before converting to floating point', () => {
  const base = 2n ** 60n
  const report = summarizeCapturedSwitches([command(String(base + 10n), 1)], timing([frame(String(base + 1n), 0), frame(String(base + 11n), 1)]))
  assert.equal(report.samples[0].inputToCapturedDestinationMs, 1)
})
