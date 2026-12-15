// Offline diagnostic only. Never equate callback delivery with presentation,
// nor a changed pixel hash with the intended destination page.
function auditCapturedClock(timing) {
  if (!timing || timing.clock !== 'mach_absolute_time' || !Array.isArray(timing.frames)
    || ![timing.timebaseNumer, timing.timebaseDenom].every(value =>
      Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff)) throw Error('Invalid capture clock/timebase');
  const unsigned = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value)
    && value.length <= 20 && BigInt(value) <= 0xffffffffffffffffn ? BigInt(value) : null;
  const signed = value => typeof value === 'string' && /^(0|-?[1-9][0-9]*)$/.test(value)
    && value.length <= 20 && BigInt(value) >= -(2n ** 63n) && BigInt(value) < 2n ** 63n ? BigInt(value) : null;
  const numer = BigInt(timing.timebaseNumer), denom = BigInt(timing.timebaseDenom);
  let previousDisplay = 0n, futureDisplaySamples = 0, reorderedDisplaySamples = 0;
  let minimumDelta = null, maximumDelta = null, matchingPresentationSamples = 0;
  let invalidPresentationSamples = 0, mismatchingPresentationSamples = 0;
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
    if (displayed === null || presentation === null || frame.presentationTimeValid !== true
      || !Number.isSafeInteger(scale) || scale <= 0 || scale > 0x7fffffff) {
      invalidPresentationSamples++;
    } else if (presentation * 1000000000n * denom === displayed * numer * BigInt(scale)) {
      matchingPresentationSamples++;
    } else mismatchingPresentationSamples++;
  }
  return {
    sampleCount: timing.frames.length, reportedQualified: timing.qualified === true,
    strictTimingPassed: issues.length === 0,
    clockQualified: timing.qualified === true && issues.length === 0,
    futureDisplaySamples, reorderedDisplaySamples, issues,
    callbackMinusDisplayMachTicks: { minimum: minimumDelta?.toString() ?? null, maximum: maximumDelta?.toString() ?? null },
    presentationComparison: { matchingSamples: matchingPresentationSamples, invalidSamples: invalidPresentationSamples,
      mismatchingSamples: mismatchingPresentationSamples,
      allRecordedValuesMatch: timing.frames.length > 0 && matchingPresentationSamples === timing.frames.length,
      scope: 'Exact value/scale versus Mach timebase only; legacy captures omit CMTime epoch/flags. This is not independent presentation calibration.' },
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
module.exports = { auditCapturedClock, summarizeCapturedSwitches };
