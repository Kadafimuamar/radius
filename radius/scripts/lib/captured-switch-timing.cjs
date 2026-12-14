// Offline diagnostic only. Never equate callback delivery with presentation,
// nor a changed pixel hash with the intended destination page.
function summarizeCapturedSwitches(commands, timing, minimumSamples = 5000) {
  if (!Array.isArray(commands) || commands.length === 0 || !timing || !Array.isArray(timing.frames)
    || timing.clock !== 'mach_absolute_time' || !Number.isInteger(timing.timebaseNumer)
    || timing.timebaseNumer <= 0 || !Number.isInteger(timing.timebaseDenom) || timing.timebaseDenom <= 0
    || !Number.isSafeInteger(minimumSamples) || minimumSamples <= 0) throw Error('Invalid capture timing input');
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
    clockQualified: timing.qualified === true, semanticMatchingPassed: samples.every(sample => !sample.failure),
    performanceAcceptance: false, samples, groups };
}
module.exports = { summarizeCapturedSwitches };
