/** A zero-settle benchmark request must not enqueue a renderer timer. The
 * caller still awaits the real operation and verifies native selection. */
export function benchmarkSleep(
  milliseconds: number,
  schedule: (callback: () => void, delay: number) => unknown = (callback, delay) => window.setTimeout(callback, delay),
): Promise<void> {
  if (!(milliseconds > 0)) return Promise.resolve()
  return new Promise((resolve) => { schedule(resolve, milliseconds) })
}
