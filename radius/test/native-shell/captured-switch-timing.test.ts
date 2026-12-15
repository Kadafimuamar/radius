import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

const { auditCapturedClock, auditHostClockSamples, summarizeCapturedSwitches } = createRequire(import.meta.url)('../../scripts/lib/captured-switch-timing.cjs')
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

test('known presentation flags and epochs cannot masquerade as matching numeric timestamps', () => {
  for (const flags of [0, 5, 9, 17, 33, -1, 2 ** 32]) {
    const report = auditCapturedClock(timing([{ ...frame('10', 0), presentationTimeFlags: flags, presentationTimeEpoch: '0' }]))
    assert.equal(report.presentationComparison.invalidSamples, 1)
    assert.equal(report.presentationComparison.allRecordedValuesMatch, false)
  }
  for (const epoch of ['1', '-1', '00', null, 0]) {
    const report = auditCapturedClock(timing([{ ...frame('10', 0), presentationTimeFlags: 1, presentationTimeEpoch: epoch }]))
    assert.equal(report.presentationComparison.invalidSamples, 1)
  }
  const legacy = auditCapturedClock(timing())
  assert.equal(legacy.presentationComparison.missingMetadataSamples, 4)
  assert.equal(legacy.presentationComparison.fullMetadataKnown, false)
  const partial = auditCapturedClock(timing([{ ...frame('10', 0), presentationTimeFlags: 1 }]))
  assert.equal(partial.presentationComparison.invalidSamples, 1)
  assert.equal(partial.presentationComparison.fullMetadataKnown, false)
  const rounded = auditCapturedClock(timing([{ ...frame('10', 0), presentationTimeFlags: 3, presentationTimeEpoch: '0' }]))
  assert.equal(rounded.presentationComparison.roundedSamples, 1)
  assert.equal(rounded.presentationComparison.allRecordedValuesMatch, true)
})

const hostSample = (before = 10n, offset = 1000n) => ({
  absoluteBeforeMachTicks: String(before), absoluteAfterMachTicks: String(before + 2n),
  continuousMachTicks: String(before + 1n + offset),
  hostTime: { value: String(before + 1n), timescale: 1000, flags: 1, epoch: '0' },
})
const hostAudit = (samples = [hostSample(), hostSample(20n)]) => auditHostClockSamples(samples, 1_000_000, 1)

test('host clock brackets use exact arithmetic and expose a bounded continuous-clock mapping, not an offset correction', () => {
  const report = hostAudit([hostSample(2n ** 60n), hostSample(2n ** 60n + 10n)])
  assert.equal(report.passed, true)
  assert.equal(report.sampleCount, 2)
  assert.deepEqual(report.continuousMinusAbsoluteMachTicks, { lower: '999', upper: '1001' })
  assert.equal(report.maximumBracketWidthMachTicks, '2')
  assert.equal(report.presentationCalibration, false)
})

test('host clock audit fails closed on malformed, reordered, unbracketed or offset-discontinuous samples', () => {
  for (const sample of [
    { ...hostSample(), absoluteBeforeMachTicks: '0' },
    { ...hostSample(), absoluteAfterMachTicks: '9' },
    { ...hostSample(), continuousMachTicks: '9' },
    { ...hostSample(), hostTime: { ...hostSample().hostTime, value: '13' } },
    { ...hostSample(), hostTime: { ...hostSample().hostTime, flags: 5 } },
    { ...hostSample(), hostTime: { ...hostSample().hostTime, epoch: '1' } },
    { ...hostSample(), hostTime: { ...hostSample().hostTime, timescale: 0 } },
  ]) assert.equal(hostAudit([sample]).passed, false)
  assert.equal(hostAudit([]).passed, false)
  assert.equal(hostAudit([hostSample(20n), hostSample(10n)]).passed, false)
  const discontinuity = hostAudit([hostSample(), hostSample(20n, 2000n)])
  assert.equal(discontinuity.passed, false)
  assert.match(discontinuity.issues.at(-1).reason, /offset/)
  assert.throws(() => auditHostClockSamples([hostSample()], 0, 1), /timebase/)
})

test('new recorder metadata requires consistent callback and host clocks while retaining the future-display gate', () => {
  const captured = { ...timing(), schemaVersion: 2, frames: [
    { ...frame('10', 0), callbackMachTicks: '10', presentationTimeFlags: 1, presentationTimeEpoch: '0', callbackClock: hostSample() },
  ] }
  assert.equal(auditCapturedClock(captured).clockQualified, true)
  assert.equal(auditCapturedClock({ ...captured, frames: [{ ...captured.frames[0], callbackClock: undefined }] }).clockQualified, false)
  assert.equal(auditCapturedClock({ ...captured, frames: [{ ...captured.frames[0], callbackMachTicks: '11' }] }).clockQualified, false)
  assert.equal(auditCapturedClock({ ...captured, frames: [{ ...captured.frames[0], presentationTimeFlags: 5 }] }).clockQualified, false)
  const future = auditCapturedClock({ ...captured, frames: [{ ...captured.frames[0], displayMachTicks: '11' }] })
  assert.equal(future.futureDisplaySamples, 1)
  assert.equal(future.clockQualified, false)
})

test('native fractional ticks retain sub-nanosecond representation uncertainty without weakening the integer display gate', () => {
  const callbackClock = { absoluteBeforeMachTicks: '10', absoluteAfterMachTicks: '12', continuousMachTicks: '10',
    hostTime: { value: '416', timescale: 1_000_000_000, flags: 1, epoch: '0' } }
  const control = auditHostClockSamples([callbackClock], 125, 3)
  assert.equal(control.passed, true)
  assert.equal(control.quantizationLimitedSamples, 1)
  assert.deepEqual(control.maximumHostTimeQuantumNs, { numerator: '1000000000', denominator: 1_000_000_000 })
  // One whole unit or more is not an allowed representational loss.
  assert.equal(auditHostClockSamples([{ ...callbackClock,
    hostTime: { ...callbackClock.hostTime, value: '415' } }], 125, 3).passed, false)
  const captured = { ...timing(), schemaVersion: 2, timebaseNumer: 125, timebaseDenom: 3,
    frames: [{ ...frame('10', 0), callbackMachTicks: '10', presentationTimeValue: '416',
      presentationTimeScale: 1_000_000_000, presentationTimeFlags: 1, presentationTimeEpoch: '0', callbackClock }] }
  const report = auditCapturedClock(captured)
  assert.equal(report.clockQualified, true)
  assert.equal(report.presentationComparison.allRecordedValuesMatch, false, 'Do not call a quantized match exact')
  assert.equal(report.presentationComparison.subquantumDifferenceSamples, 1)
  const future = auditCapturedClock({ ...captured, frames: [{ ...captured.frames[0], displayMachTicks: '11', presentationTimeValue: '458' }] })
  assert.equal(future.futureDisplaySamples, 1)
  assert.equal(future.clockQualified, false, 'The original integer callback-future gate has no tolerance')
})
