#!/usr/bin/env node
// Runs the macOS end-to-end test files (test/macos-only.json "e2e": files no
// suite script lists). They launch Radius or Electron, so they run only on
// macOS. RADIUS_TEST_SHARD=i/n runs shard i of n, balanced by the seconds
// test/ci-timings.json records for each file. RADIUS_TEST_TIMINGS_FILE=<path>
// records this run's seconds per file there for later inspection.

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { balancedShard, stageTimings } from './lib/ci-timings.mjs'

const radiusRoot = fileURLToPath(new URL('..', import.meta.url))
const { e2e } = JSON.parse(readFileSync(new URL('../test/macos-only.json', import.meta.url), 'utf8'))
// RADIUS_E2E_FILES (space-separated, relative to radius/) narrows the run,
// e.g. to re-test one failing file from a ci-try branch or a manual run.
// A ci-try branch can instead commit test/ci-try-e2e-files.txt (push runs
// have no inputs); pull request and manual runs ignore it.
const tryList = new URL('../test/ci-try-e2e-files.txt', import.meta.url)
const fromTryBranch = process.env.GITHUB_EVENT_NAME === 'push' && existsSync(tryList)
  ? readFileSync(tryList, 'utf8') : ''
const requested = (process.env.RADIUS_E2E_FILES || fromTryBranch).split(/\s+/).filter(Boolean)
const candidates = requested.length ? requested : e2e
if (process.platform !== 'darwin') {
  console.log('[e2e] macOS only; skipping')
  process.exit(0)
}
// Three phases, each a separate test run:
// 1. Built-app files, two at a time: each launches its own app, and two keeps
//    them from starving each other for CPU and window-server time on a 6-core
//    runner.
// 2. Files that measure frame timing (animation budgets, capture coverage),
//    one at a time: next to another file's launch and bundling, a 6-core
//    runner drops them to 70-180 ms frames.
// 3. Files that start Radius through electron-vite dev, one at a time and
//    last: dev rebuilds out/main and out/preload in place (emptying them
//    first), which would wipe a built-app test's bundle and the instrumented
//    copies it keeps next to main.js mid-test.
const timingSensitive = new Set([
  'test/chat-streaming/worked-disclosure-layout-radius-e2e.test.mjs',
  'test/native-shell/native-split-flash-electron.test.mjs',
])
const BUILT_CONCURRENCY = 2
const launchesDev = file => /\['dev'\]|run-electron-vite-dev/.test(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'))
const runsAlone = file => timingSensitive.has(file) || launchesDev(file)
// A built-app file shares the runner with one other, so it holds a shard for
// about half its own time; the one-at-a-time files hold it for all of it.
const timings = stageTimings('e2e')
const shardCost = file => (timings[file] === undefined ? undefined : timings[file] / (runsAlone(file) ? 1 : BUILT_CONCURRENCY))
const files = balancedShard(candidates, process.env.RADIUS_TEST_SHARD, shardCost)
// An empty file list would make `node --test` discover every test instead.
if (!files.length) {
  console.log('[e2e] no files in this shard')
  process.exit(0)
}
const expected = files.reduce((sum, file) => sum + (shardCost(file) ?? 0), 0)
console.log(`[e2e] ${files.length} of ${candidates.length} files${process.env.RADIUS_TEST_SHARD ? ` (shard ${process.env.RADIUS_TEST_SHARD}, about ${Math.round(expected)} s by recorded timings)` : ''}`)
const devFiles = files.filter(launchesDev)
const timingFiles = files.filter(file => timingSensitive.has(file) && !devFiles.includes(file))
const builtFiles = files.filter(file => !devFiles.includes(file) && !timingFiles.includes(file))
// No single test may run longer than this; a hung one used to hold its shard
// for the old 15-minute limit.
const TEST_TIMEOUT_MS = Number(process.env.RADIUS_E2E_TEST_TIMEOUT_MS || 5 * 60_000)
// A phase that still runs past its budget is killed, so one hung file can
// not consume the job's time (budgets sum to 20; the job allows 30).
const MINUTE = 60_000
const timingsFile = process.env.RADIUS_TEST_TIMINGS_FILE
const run = (group, concurrency, budgetMinutes) => {
  if (group.length === 0) return 0
  const result = spawnSync('pnpm', ['exec', 'tsx', '--tsconfig', 'tsconfig.test.json', '--test', `--test-concurrency=${concurrency}`,
    // TAP whatever the terminal (the virtual-display wrapper gives a TTY); no
    // single hung test may take a shard's whole time budget; and a file whose
    // tests finished exits even if an app or esbuild it started still holds
    // it open (that hung whole shards until the job timed out).
    '--test-reporter=tap', '--test-reporter-destination=stdout',
    ...(timingsFile ? ['--test-reporter=./scripts/lib/test-file-timing-reporter.mjs', '--test-reporter-destination=/dev/null'] : []),
    `--test-timeout=${TEST_TIMEOUT_MS}`, '--test-force-exit', ...group], {
    cwd: radiusRoot, stdio: 'inherit', timeout: budgetMinutes * MINUTE, killSignal: 'SIGKILL',
  })
  if (result.error?.code === 'ETIMEDOUT') {
    console.log(`[e2e] phase stopped after ${budgetMinutes} minutes: ${group.join(' ')}`)
    // Files the kill cut off keep no timing of their own; mark them so the
    // timing refresh keeps their previous value instead of the budget.
    if (timingsFile) {
      const recorded = existsSync(timingsFile) ? JSON.parse(readFileSync(timingsFile, 'utf8')) : {}
      for (const file of group) recorded[file] ??= { seconds: budgetMinutes * 60, timedOut: true }
      writeFileSync(timingsFile, `${JSON.stringify(recorded, null, 2)}\n`)
    }
  }
  return result.status ?? 1
}
const builtStatus = run(builtFiles, BUILT_CONCURRENCY, 10)
const timingStatus = run(timingFiles, 1, 4)
const devStatus = run(devFiles, 1, 6)
process.exit(builtStatus || timingStatus || devStatus)
