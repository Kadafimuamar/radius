import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

const { auditCapturedClock, summarizeCapturedSwitches } = createRequire(import.meta.url)('../../scripts/lib/captured-switch-timing.cjs')
const frame = (at: string, color: number) => ({ displayMachTicks: at, callbackMachTicks: String(BigInt(at) + 1n),
  presentationTimeValue: at, presentationTimeScale: 1000, presentationTimeValid: true,
  fixtureColorCounts: color === 0 ? [6000, 0] : [0, 6000] })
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

test('saved qualified flag cannot hide callback-future or missing raw timestamps', () => {
  for (const callback of ['14', undefined]) {
    const report = summarizeCapturedSwitches([command('10', 1)], timing([
      frame('1', 0), { ...frame('15', 1), callbackMachTicks: callback },
    ]))
    assert.equal(report.clockQualified, false)
    assert.equal(report.clockAudit.reportedQualified, true)
    assert.equal(report.clockAudit.strictTimingPassed, false)
    assert.equal(report.performanceAcceptance, false)
  }
})

test('clock audit compares rational timestamps exactly above Number precision', () => {
  const base = 2n ** 60n
  const report = auditCapturedClock(timing([frame(String(base), 0), frame(String(base + 1n), 1)]))
  assert.equal(report.strictTimingPassed, true)
  assert.deepEqual(report.callbackMinusDisplayMachTicks, { minimum: '1', maximum: '1' })
  assert.equal(report.presentationComparison.allRecordedValuesMatch, true)
  assert.equal(report.presentationComparison.matchingSamples, 2)
  const fractional = auditCapturedClock({ ...timing(), timebaseNumer: 125, timebaseDenom: 3,
    frames: [{ ...frame(String(base), 0), presentationTimeScale: 24_000_000 }] })
  assert.equal(fractional.presentationComparison.allRecordedValuesMatch, true)
})

test('clock audit keeps duplicate display samples but rejects zero, malformed, overflow and reordered samples', () => {
  assert.equal(auditCapturedClock(timing([frame('10', 0), frame('10', 0)])).strictTimingPassed, true)
  for (const ticks of ['0', '-1', '1.5', '1e3', String(2n ** 64n), 10, null]) {
    assert.equal(auditCapturedClock(timing([{ ...frame('10', 0), displayMachTicks: ticks }])).strictTimingPassed, false)
  }
  assert.equal(auditCapturedClock(timing([])).strictTimingPassed, false)
  const reordered = auditCapturedClock(timing([frame('10', 0), frame('9', 1)]))
  assert.equal(reordered.reorderedDisplaySamples, 1)
  assert.equal(reordered.clockQualified, false)
  assert.throws(() => auditCapturedClock({ ...timing(), timebaseDenom: 0 }), /timebase/)
  assert.throws(() => auditCapturedClock({ ...timing(), timebaseNumer: 2 ** 32 }), /timebase/)
})

test('video timestamp agreement does not cure future display timestamps or a failed upstream gate', () => {
  const future = auditCapturedClock(timing([{ ...frame('10', 0), callbackMachTicks: '9' }]))
  assert.equal(future.presentationComparison.allRecordedValuesMatch, true)
  assert.equal(future.futureDisplaySamples, 1)
  assert.equal(future.clockQualified, false)
  const upstream = auditCapturedClock({ ...timing(), qualified: false })
  assert.equal(upstream.strictTimingPassed, true)
  assert.equal(upstream.clockQualified, false)
})

test('invalid and mismatching video timestamps are reported without inventing a clock correction', () => {
  const report = auditCapturedClock(timing([
    { ...frame('10', 0), presentationTimeValue: '11' },
    { ...frame('11', 1), presentationTimeScale: 0 },
    { ...frame('12', 1), presentationTimeValid: false },
    { ...frame('13', 1), presentationTimeValue: String(2n ** 63n) },
  ]))
  assert.equal(report.presentationComparison.mismatchingSamples, 1)
  assert.equal(report.presentationComparison.invalidSamples, 3)
  assert.equal(report.presentationComparison.allRecordedValuesMatch, false)
})
