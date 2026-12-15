// Offline diagnostic only. Never equate callback delivery with presentation,
// nor a changed pixel hash with the intended destination page.
const unsigned = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value)
  && value.length <= 20 && BigInt(value) <= 0xffffffffffffffffn ? BigInt(value) : null;
const signed = value => typeof value === 'string' && /^(0|-?[1-9][0-9]*)$/.test(value)
  && value.length <= 20 && BigInt(value) >= -(2n ** 63n) && BigInt(value) < 2n ** 63n ? BigInt(value) : null;
const validTimebase = (numer, denom) => [numer, denom].every(value =>
  Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff);
const numericTime = time => time && signed(time.value) !== null
  && Number.isSafeInteger(time.timescale) && time.timescale > 0 && time.timescale <= 0x7fffffff
  && [1, 3].includes(time.flags) && time.epoch === '0';

function auditHostClockSamples(samples, numer, denom) {
  if (!Array.isArray(samples) || !validTimebase(numer, denom)) throw Error('Invalid host clock samples/timebase');
  const issues = [];
  let lower = null, upper = null, maximumWidth = 0n, previousAfter = 0n, previousContinuous = 0n;
  let quantizationLimitedSamples = 0, minimumTimescale = null;
  if (!samples.length) issues.push({ reason: 'No host clock samples' });
  for (const [index, sample] of samples.entries()) {
    const before = unsigned(sample?.absoluteBeforeMachTicks), after = unsigned(sample?.absoluteAfterMachTicks);
    const continuous = unsigned(sample?.continuousMachTicks);
    if (before === null || after === null || continuous === null || after < before
      || continuous < before || !numericTime(sample?.hostTime)) {
      issues.push({ index, reason: 'Invalid host clock bracket or CoreMedia timestamp' });
      continue;
    }
    if (before < previousAfter || continuous < previousContinuous) issues.push({ index, reason: 'Host clocks reordered' });
    previousAfter = after; previousContinuous = continuous;
    const time = sample.hostTime;
    const host = BigInt(time.value) * 1000000000n * BigInt(denom);
    const scale = BigInt(numer) * BigInt(time.timescale);
    // CMClock's integer timescale can truncate a fractional native tick even
    // without HasBeenRounded. Preserve exact misses separately; only the
    // recorded time representation's own one-unit interval is admissible.
    const quantum = 1000000000n * BigInt(denom);
    if (host < before * scale || host > after * scale) {
      if (host + quantum > before * scale && host - quantum < after * scale) quantizationLimitedSamples++;
      else issues.push({ index, reason: 'CoreMedia host time outside Mach bracket and representation precision' });
    }
    minimumTimescale = minimumTimescale === null ? time.timescale : Math.min(minimumTimescale, time.timescale);
    const lo = continuous - after, hi = continuous - before;
    lower = lower === null || lo > lower ? lo : lower;
    upper = upper === null || hi < upper ? hi : upper;
    if (after - before > maximumWidth) maximumWidth = after - before;
  }
  if (lower !== null && upper !== null && lower > upper) issues.push({ reason: 'Continuous/absolute offset intervals do not intersect' });
  return { passed: issues.length === 0, sampleCount: samples.length, issues,
    quantizationLimitedSamples,
    maximumHostTimeQuantumNs: { numerator: '1000000000', denominator: minimumTimescale },
    continuousMinusAbsoluteMachTicks: { lower: lower?.toString() ?? null, upper: upper?.toString() ?? null },
    maximumBracketWidthMachTicks: maximumWidth.toString(), presentationCalibration: false,
    scope: 'Bracket consistency at the recorded CoreMedia resolution; quantization-limited matches are not exact matches. Not WindowServer/display calibration. Never subtract this interval from a failed display sample.' };
}

function auditCapturedClock(timing) {
  if (!timing || timing.clock !== 'mach_absolute_time' || !Array.isArray(timing.frames)
    || !validTimebase(timing.timebaseNumer, timing.timebaseDenom)
    || ![undefined, 1, 2].includes(timing.schemaVersion)) throw Error('Invalid capture clock/timebase/schema');
  const numer = BigInt(timing.timebaseNumer), denom = BigInt(timing.timebaseDenom);
  let previousDisplay = 0n, futureDisplaySamples = 0, reorderedDisplaySamples = 0;
  let minimumDelta = null, maximumDelta = null, matchingPresentationSamples = 0;
  let invalidPresentationSamples = 0, mismatchingPresentationSamples = 0;
  let missingMetadataSamples = 0, roundedSamples = 0;
  let subquantumDifferenceSamples = 0;
  const issues = [];
  if (!timing.frames.length) issues.push({ reason: 'No frame samples' });
  for (const [index, frame] of timing.frames.entries()) {
    const displayed = unsigned(frame?.displayMachTicks), callback = unsigned(frame?.callbackMachTicks);
    if (displayed === null || callback === null) {
      issues.push({ index, reason: 'Missing or invalid exact Mach timestamp' });
    } else {
      if (displayed < previousDisplay) { reorderedDisplaySamples++; issues.push({ index, reason: 'Display timestamp reordered' }); }
      if (displayed > callback) { futureDisplaySamples++; issues.push({ index, reason: 'Display timestamp follows callback' }); }
      previousDisplay = displayed;
      const delta = callback - displayed;
      if (minimumDelta === null || delta < minimumDelta) minimumDelta = delta;
      if (maximumDelta === null || delta > maximumDelta) maximumDelta = delta;
    }
    const presentation = signed(frame?.presentationTimeValue), scale = frame?.presentationTimeScale;
    const legacyMetadata = frame?.presentationTimeFlags === undefined && frame?.presentationTimeEpoch === undefined;
    const missingMetadata = frame?.presentationTimeFlags === undefined || frame?.presentationTimeEpoch === undefined;
    const metadataValid = [1, 3].includes(frame?.presentationTimeFlags) && frame?.presentationTimeEpoch === '0';
    if (missingMetadata) missingMetadataSamples++;
    if (!legacyMetadata && !metadataValid) issues.push({ index, reason: 'Invalid presentation flags or epoch' });
    if (metadataValid && frame.presentationTimeFlags === 3) roundedSamples++;
    if (timing.schemaVersion === 2 && (missingMetadata || frame?.callbackClock?.absoluteBeforeMachTicks !== frame?.callbackMachTicks)) {
      issues.push({ index, reason: 'Missing presentation metadata or mismatched callback clock bracket' });
    }
    if (displayed === null || presentation === null || frame.presentationTimeValid !== true
      || !Number.isSafeInteger(scale) || scale <= 0 || scale > 0x7fffffff || (!legacyMetadata && !metadataValid)) {
      invalidPresentationSamples++;
    } else if (presentation * 1000000000n * denom === displayed * numer * BigInt(scale)) {
      matchingPresentationSamples++;
    } else {
      mismatchingPresentationSamples++;
      const delta = presentation * 1000000000n * denom - displayed * numer * BigInt(scale);
      if (delta > -1000000000n * denom && delta < 1000000000n * denom) subquantumDifferenceSamples++;
    }
  }
  const hostClockAudit = timing.schemaVersion === 2
    ? auditHostClockSamples(timing.frames.map(frame => frame?.callbackClock), timing.timebaseNumer, timing.timebaseDenom) : null;
  if (hostClockAudit && !hostClockAudit.passed) issues.push({ reason: 'Host clock brackets failed validation' });
  if (timing.schemaVersion === 2 && matchingPresentationSamples + subquantumDifferenceSamples !== timing.frames.length) {
    issues.push({ reason: 'Presentation timestamps differ beyond their recorded representation precision' });
  }
  return {
    sampleCount: timing.frames.length, reportedQualified: timing.qualified === true,
    strictTimingPassed: issues.length === 0,
    clockQualified: timing.qualified === true && issues.length === 0,
    futureDisplaySamples, reorderedDisplaySamples, issues, hostClockAudit,
    callbackMinusDisplayMachTicks: { minimum: minimumDelta?.toString() ?? null, maximum: maximumDelta?.toString() ?? null },
    presentationComparison: { matchingSamples: matchingPresentationSamples, invalidSamples: invalidPresentationSamples,
      mismatchingSamples: mismatchingPresentationSamples,
      subquantumDifferenceSamples,
      missingMetadataSamples, roundedSamples, fullMetadataKnown: timing.frames.length > 0 && missingMetadataSamples === 0,
      allRecordedValuesMatch: timing.frames.length > 0 && matchingPresentationSamples === timing.frames.length,
      scope: 'Exact value/scale versus Mach timebase, with flags/epoch validation when recorded. Legacy missing metadata stays unknown; this is not independent presentation calibration.' },
    scope: 'Rechecks the existing empty/missing/zero/reordered/callback-future gate. Does not correct offsets, relabel callbacks as display time or establish physical-input latency.',
  };
}

function summarizeCapturedSwitches(commands, timing, minimumSamples = 5000) {
  if (!Array.isArray(commands) || commands.length === 0 || !timing || !Array.isArray(timing.frames)
    || timing.clock !== 'mach_absolute_time' || !Number.isInteger(timing.timebaseNumer)
    || timing.timebaseNumer <= 0 || !Number.isInteger(timing.timebaseDenom) || timing.timebaseDenom <= 0
    || !Number.isSafeInteger(minimumSamples) || minimumSamples <= 0) throw Error('Invalid capture timing input');
  const clockAudit = auditCapturedClock(timing);
  const ticks = value => {
    if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) throw Error('Missing exact Mach timestamp');
    return BigInt(value);
  };
  let previous = 0n;
  const frames = timing.frames.map(frame => {
    const at = ticks(frame.displayMachTicks);
    if (at < previous) throw Error('Display samples are not monotonic');
    previous = at;
    if (!Array.isArray(frame.fixtureColorCounts) || frame.fixtureColorCounts.length !== 2
      || frame.fixtureColorCounts.some(n => !Number.isSafeInteger(n) || n < 0)) throw Error('Missing fixture pixels');
    return { at, colors: frame.fixtureColorCounts };
  });
  const inputs = commands.map(command => {
    if (command.inputClock !== 'mach_absolute_time' || ![0, 1].includes(command.color)
      || !Number.isSafeInteger(command.tabCount) || command.tabCount < 2) throw Error('Invalid switch command');
    const at = ticks(command.inputDispatchMachTicks);
    if (ticks(command.inputReturnMachTicks) < at) throw Error('Input returned before dispatch');
    return at;
  });
  if (inputs.some((at, index) => index > 0 && at <= inputs[index - 1])) throw Error('Input is not ordered');
  const visible = (frame, color) => frame && frame.colors[color] >= minimumSamples && frame.colors[1 - color] < 100;
  const samples = commands.map((command, index) => {
    const at = inputs[index], end = inputs[index + 1];
    const prior = frames.findLast(frame => frame.at < at);
    if (!visible(prior, 1 - command.color)) return { tabCount: command.tabCount, index, failure: 'Outgoing fixture was not established before input' };
    const frame = frames.find(frame => frame.at >= at && (end === undefined || frame.at < end) && visible(frame, command.color));
    if (!frame) return { tabCount: command.tabCount, index, failure: 'No correct destination sample before next input' };
    return { tabCount: command.tabCount, index,
      inputToCapturedDestinationMs: Number(frame.at - at) * timing.timebaseNumer / timing.timebaseDenom / 1e6 };
  });
  const percentile = (values, p) => values[Math.ceil(values.length * p) - 1];
  const groups = [...new Set(commands.map(command => command.tabCount))].map(tabCount => {
    const selected = samples.filter(sample => sample.tabCount === tabCount);
    const values = selected.filter(sample => !sample.failure).map(sample => sample.inputToCapturedDestinationMs).sort((a, b) => a - b);
    return { tabCount, commands: selected.length, matched: values.length, failures: selected.length - values.length,
      ...(values.length ? { p50Ms: percentile(values, .5), p95Ms: percentile(values, .95), p99Ms: percentile(values, .99), maxMs: values.at(-1) } : {}) };
  });
  return { scope: 'Paced synthetic native-input to first sampled correct destination; not physical input, burst throughput or complete frame cadence',
    clockQualified: clockAudit.clockQualified, clockAudit, semanticMatchingPassed: samples.every(sample => !sample.failure),
    performanceAcceptance: false, samples, groups };
}
module.exports = { auditCapturedClock, auditHostClockSamples, summarizeCapturedSwitches };
