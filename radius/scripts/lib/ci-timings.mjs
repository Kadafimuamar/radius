// Duration-balanced CI shards. test/ci-timings.json holds the seconds each
// suite or end-to-end file took in CI.
import { readFileSync } from 'node:fs'

const timingsUrl = new URL('../../test/ci-timings.json', import.meta.url)

/** Seconds per item for one stage ('linux', 'macos' or 'e2e'); {} when unknown. */
export function stageTimings(stage) {
  try {
    return JSON.parse(readFileSync(timingsUrl, 'utf8'))[stage] ?? {}
  } catch {
    return {}
  }
}

export function parseShard(spec) {
  const match = /^(\d+)\/(\d+)$/.exec(spec)
  const index = match ? Number(match[1]) : NaN
  const count = match ? Number(match[2]) : NaN
  if (!(count >= 1 && index >= 1 && index <= count)) throw new Error(`RADIUS_TEST_SHARD must be i/n with 1 <= i <= n, got ${spec}`)
  return { index, count }
}

/**
 * The items shard `index/count` runs, packing the longest items first onto
 * the least-loaded shard. `cost(item)` is its expected seconds; items with no
 * cost (new files) count as the median known cost. Every shard computes the
 * same deterministic split, and the shard keeps the items' original order.
 */
export function balancedShard(items, spec, cost) {
  if (!spec) return items
  const { index, count } = parseShard(spec)
  const known = items.map(cost).filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  const fallback = known.length ? known[Math.floor(known.length / 2)] : 1
  const costs = new Map(items.map((item) => {
    const value = cost(item)
    return [item, Number.isFinite(value) ? value : fallback]
  }))
  const order = [...items].sort((a, b) => costs.get(b) - costs.get(a) || (a < b ? -1 : a > b ? 1 : 0))
  const loads = Array.from({ length: count }, () => 0)
  const assigned = new Map()
  for (const item of order) {
    let target = 0
    for (let shard = 1; shard < count; shard++) if (loads[shard] < loads[target]) target = shard
    loads[target] += costs.get(item)
    assigned.set(item, target)
  }
  return items.filter((item) => assigned.get(item) === index - 1)
}
