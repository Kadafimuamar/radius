import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { cpus, freemem, tmpdir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { openChatTurnJournal, type ChatTurnJournal } from '../../../src/main/lib/chat/chat-turn-journal.ts'
import { ChatTurnHydration } from '../../../src/main/lib/chat/chat-turn-hydration.ts'
import { TRACE_VERSION, canonicalJson, historyEvents, replaySchedule } from './canonical-replay.ts'
import { chatComponentMatrix, missingProductChecks, validateChatLoad, type ChatLoad } from './workloads.ts'

const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const here = dirname(fileURLToPath(import.meta.url))
const radiusRoot = resolve(here, '../../..')

export function distribution(samples: number[]) {
  const ordered = samples.slice().sort((a, b) => a - b)
  const at = (p: number) => ordered.length ? ordered[Math.max(0, Math.ceil(p * ordered.length) - 1)] : null
  return { samples: ordered.length, median: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) }
}

async function sourceIdentity() {
  const paths = [
    'test/chat-streaming/performance/workloads.ts',
    'test/chat-streaming/performance/canonical-replay.ts',
    'test/chat-streaming/performance/journal-benchmark.ts',
    'src/main/lib/chat/chat-turn-journal.ts', 'src/main/lib/chat/chat-turn-hydration.ts',
    'src/main/lib/chat/chat-turn-viewport-projection.ts',
    '../packages/chat-core/src/agent/radius-event-reducer.ts', '../pnpm-lock.yaml',
  ]
  return {
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: radiusRoot, encoding: 'utf8' }).trim(),
    trackedDiffSha256: sha256(execFileSync('git', ['diff', 'HEAD', '--binary'], { cwd: radiusRoot })),
    files: Object.fromEntries(await Promise.all(paths.map(async path =>
      [path, sha256(await readFile(resolve(radiusRoot, path)))]))),
  }
}

/** Component-only measurement; no Electron UI, agent process or pressure injection. */
export async function benchmarkJournal(load: ChatLoad) {
  validateChatLoad(load)
  const dir = await mkdtemp(join(tmpdir(), 'radius-chat-load-'))
  let journal: ChatTurnJournal | undefined
  let sampler: NodeJS.Timeout | undefined
  const delay = monitorEventLoopDelay({ resolution: 10 })
  try {
    const before = process.memoryUsage()
    journal = openChatTurnJournal({ dbPath: join(dir, 'chat.sqlite'), blobDir: join(dir, 'blobs') })
    const seedStart = performance.now()
    for (let index = 0; index < load.historyTurnsTotal; index++) {
      const events = historyEvents(index, load), first = events[0]
      journal.createTurn({ id: first.turnId, requestId: first.runId, conversationId: first.conversationId,
        model: 'synthetic-replay', status: 'running', activeTurnIndex: Math.floor(index / load.conversations),
        createdAt: first.createdAt })
      journal.appendEvents(events)
      journal.completeTurn(first.turnId, 'completed', undefined, events.at(-1)!.createdAt)
      if (index % 64 === 0) await wait(0)
    }
    journal.flushAll()
    const seedMs = performance.now() - seedStart, afterSeed = process.memoryUsage()
    for (let stream = 0; stream < load.concurrentStreams; stream++) {
      journal.createTurn({ id: `live-${stream}`, requestId: `live-${stream}`,
        conversationId: `conversation-${stream}`, model: 'synthetic-replay', status: 'running',
        activeTurnIndex: Math.ceil(load.historyTurnsTotal / load.conversations), createdAt: 1_800_001_000_000 })
    }
    const hydration = new ChatTurnHydration(journal, () => false)
    const hashes = Array.from({ length: load.concurrentStreams }, () => createHash('sha256'))
    const counts = Array.from({ length: load.concurrentStreams }, () => 0)
    const appendMs: number[] = [], latenessMs: number[] = [], viewportMs: number[] = [], viewportLatenessMs: number[] = []
    let inputBytes = 0, peakRss = afterSeed.rss
    sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss) }, 20)
    delay.enable()
    const start = performance.now()
    for (const step of replaySchedule(load)) {
      const remaining = start + step.dueMs - performance.now()
      if (remaining > 0) await wait(remaining)
      if (step.kind === 'stream') {
        latenessMs.push(Math.max(0, performance.now() - start - step.dueMs))
        const appendStart = performance.now()
        journal.appendEvents(step.events)
        appendMs.push(performance.now() - appendStart)
        for (const event of step.events) {
          const stream = Number(event.turnId.slice('live-'.length)), json = canonicalJson(event) + '\n'
          hashes[stream].update(json)
          counts[stream]++
          inputBytes += Buffer.byteLength(json)
        }
      } else {
        // Independent fixed 8-Hz clock; never piggyback on stream cadence.
        // Real production projection read, not UI switching latency.
        viewportLatenessMs.push(Math.max(0, performance.now() - start - step.dueMs))
        if (load.historyTurnsTotal > 0) {
          const index = (step.index * 97) % load.historyTurnsTotal
          const begin = performance.now()
          const page = await hydration.hydrateConversation({
            conversationId: `conversation-${index % load.conversations}`,
            turnIndex: Math.floor(index / load.conversations), projectionOnly: true,
          })
          assert.equal(page.turns[0]?.turnId, `history-${index}`)
          assert.ok(page.turns[0]?.agentRuns?.length, 'Real reducer must produce a viewport projection')
          assert.equal(page.turns[0]?.renderManifest?.version, 2)
          assert.ok(page.turns[0].agentRuns.some(run => run.items.some(item => item.kind === 'assistant'
            && item.text === `History ${index}\n` + 'x'.repeat(load.historyTextChars))),
          'History completion must retain the full assistant text, not merely a nonempty run')
          viewportMs.push(performance.now() - begin)
        }
      }
    }
    const streamingMs = performance.now() - start
    const flushStart = performance.now()
    for (let stream = 0; stream < load.concurrentStreams; stream++) {
      journal.completeTurn(`live-${stream}`, 'completed', undefined, 1_800_002_000_000)
    }
    journal.flushAll()
    const finalFlushMs = performance.now() - flushStart
    delay.disable()
    const eventLoopDelayMs = { p95: delay.percentile(95) / 1e6, p99: delay.percentile(99) / 1e6, max: delay.max / 1e6 }
    clearInterval(sampler)
    sampler = undefined
    // Independent journal connection: verify persisted output without an attached UI.
    // This is NOT evidence that a real agent survives UI retirement.
    const replay = openChatTurnJournal({ dbPath: join(dir, 'chat.sqlite'), blobDir: join(dir, 'blobs') })
    const readStart = performance.now(), traceHashes: string[] = []
    for (let stream = 0; stream < load.concurrentStreams; stream++) {
      const digest = createHash('sha256')
      let last = 0, count = 0
      for (;;) {
        const page = replay.readEventsAfter(`live-${stream}`, last, { limit: 128, maxBytes: 64 * 1024 })
        for (const event of page.events) {
          assert.equal(event.seq, last + 1)
          digest.update(canonicalJson(event) + '\n')
          last = event.seq
          count++
        }
        if (!page.more) break
        assert.ok(page.events.length > 0, 'Paged replay must make progress')
      }
      const expectedHash = hashes[stream].digest('hex')
      assert.equal(count, counts[stream])
      assert.equal(digest.digest('hex'), expectedHash)
      traceHashes.push(expectedHash)
    }
    const persistedReplayMs = performance.now() - readStart
    const afterReplay = process.memoryUsage()
    await wait(2000)
    const idleWithJournalOpen = process.memoryUsage()
    const databaseBytes = await Promise.all(['chat.sqlite', 'chat.sqlite-wal', 'chat.sqlite-shm']
      .map(async name => ({ name, bytes: await stat(join(dir, name)).then(s => s.size, () => 0) })))
    return {
      schemaVersion: 1, scope: 'node-journal-and-viewport-component', traceVersion: TRACE_VERSION,
      productAcceptance: 'not-tested', load, source: await sourceIdentity(),
      machine: { platform: process.platform, arch: process.arch, node: process.version,
        cpu: cpus()[0]?.model, cpuCount: cpus().length, totalMemoryBytes: totalmem(), freeMemoryBytes: freemem() },
      measurements: { seedMs, streamingMs, finalFlushMs, persistedReplayMs, inputBytes,
        persistedEvents: counts.reduce((a, b) => a + b, 0), appendCallMs: distribution(appendMs),
        scheduleLatenessMs: distribution(latenessMs), viewportHydrationMs: distribution(viewportMs),
        viewportScheduleLatenessMs: distribution(viewportLatenessMs), eventLoopDelayMs,
        memory: { before, afterSeed, peakRssDuringStream: peakRss, afterReplay, idleWithJournalOpen }, databaseBytes },
      integrity: { persistedCanonicalEventsExact: true, traceHashes },
      excluded: ['Electron and renderer latency', 'provider normalization and live agents', 'IPC/event fan-out',
        'tabs/Spaces/media/calls/downloads', 'surface drafts/attachments/selection/scroll',
        'UI retirement', 'OS memory pressure', 'memory settlement after conversation close'],
    }
  } finally {
    delay.disable()
    if (sampler) clearInterval(sampler)
    // Production journal has no close API. Each CLI case runs in a fresh process;
    // descriptors are released on exit. Never interpret idle RSS as post-close RSS.
    try { journal?.flushAll() } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

async function main() {
  const args = process.argv.slice(2), caseAt = args.indexOf('--case'), outputAt = args.indexOf('--output')
  if (outputAt < 0 || !args[outputAt + 1]) throw Error('Required: --output <new-result.json> [--case <id>]')
  const cases = chatComponentMatrix()
  if (caseAt >= 0) {
    const entry = cases.find(entry => entry.id === args[caseAt + 1])
    if (!entry) throw Error('Unknown case')
    const result = await benchmarkJournal(entry.load)
    await writeFile(resolve(args[outputAt + 1]), JSON.stringify({ id: entry.id, ...result }, null, 2) + '\n', { flag: 'wx' })
    console.log(`${entry.id}: ${result.measurements.persistedEvents} events verified`)
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'radius-chat-matrix-'))
  try {
    const results: unknown[] = []
    for (const entry of cases) {
      console.log(`Running ${entry.id}`)
      const path = join(dir, `${entry.id}.json`)
      const child = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url),
        '--case', entry.id, '--output', path], {
        stdio: 'inherit', timeout: 180_000,
        // The parent can remove a killed child's database too, not just its report.
        env: { ...process.env, TMPDIR: dir },
      })
      if (child.error || child.status !== 0) throw child.error ?? Error(`${entry.id} failed (${child.status})`)
      results.push(JSON.parse(await readFile(path, 'utf8')))
    }
    await writeFile(resolve(args[outputAt + 1]), JSON.stringify({ schemaVersion: 1,
      createdAt: new Date().toISOString(), productAcceptance: 'not-tested',
      missingProductChecks: missingProductChecks(), results }, null, 2) + '\n', { flag: 'wx' })
  } finally { await rm(dir, { recursive: true, force: true }) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1 })
}
