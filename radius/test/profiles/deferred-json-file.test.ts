import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DeferredJsonFile, flushDeferredJsonWrites, scheduleJsonWrite } from '../../src/main/lib/persistence/deferred-json-file'

test('runtime writes start after input, snapshot values, and coalesce to the latest selection', async () => {
  const committed: string[] = [], discarded: string[] = []
  let starts = 0
  const writer = new DeferredJsonFile('owned', async (_, contents) => {
    starts++
    return { commit: () => { committed.push(contents) }, discard: async () => { discarded.push(contents) } }
  })
  writer.schedule({ id: 'a' })
  const value = { id: 'b' }
  writer.schedule(value)
  value.id = 'mutated'
  assert.equal(starts, 0)
  await writer.flush()
  assert.equal(starts, 1)
  assert.deepEqual(committed.map(value => JSON.parse(value)), [{ id: 'b' }])
  assert.equal(discarded.length, 1)
})

test('an obsolete in-flight write cannot commit over a newer queued selection', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const committed: string[] = [], discarded: string[] = []
  const writer = new DeferredJsonFile('owned', async (_, contents) => {
    if (JSON.parse(contents).id === 'a') await gate
    return { commit: () => { committed.push(contents) }, discard: async () => { discarded.push(contents) } }
  })
  writer.schedule({ id: 'a' })
  const flushing = writer.flush()
  await Promise.resolve()
  writer.schedule({ id: 'b' })
  release()
  await flushing
  assert.deepEqual(committed.map(value => JSON.parse(value)), [{ id: 'b' }])
  assert.equal(discarded.length, 2)
})

test('snapshot producers coalesce without reading or encoding during input', async () => {
  let snapshots = 0, serializations = 0
  const committed: string[] = []
  const writer = new DeferredJsonFile('owned', async (_, contents) => ({
    commit: () => { committed.push(contents) }, discard: async () => {},
  }))
  for (let id = 0; id < 123; id++) writer.scheduleSnapshot(() => {
    snapshots++
    return { toJSON() { serializations++; return { id } } }
  })
  assert.equal(snapshots, 0)
  assert.equal(serializations, 0)
  await writer.flush()
  assert.equal(snapshots, 1)
  assert.equal(serializations, 1)
  assert.deepEqual(committed.map(value => JSON.parse(value)), [{ id: 122 }])
})

test('a reentrant snapshot and a failed snapshot retain latest-wins retry semantics', async () => {
  const committed: string[] = []
  const writer = new DeferredJsonFile('owned', async (_, contents) => ({
    commit: () => { committed.push(contents) }, discard: async () => {},
  }))
  writer.scheduleSnapshot(() => {
    writer.scheduleSnapshot(() => ({ id: 'replacement' }))
    return { id: 'obsolete' }
  })
  await writer.flush()
  assert.deepEqual(committed.map(value => JSON.parse(value)), [{ id: 'replacement' }])
  let attempts = 0
  writer.scheduleSnapshot(() => {
    if (++attempts === 1) throw Error('snapshot unavailable')
    return { id: 'retry' }
  })
  await assert.rejects(writer.flush(), /snapshot unavailable/)
  assert.equal(attempts, 1)
  await writer.flush()
  assert.deepEqual(committed.map(value => JSON.parse(value)), [{ id: 'replacement' }, { id: 'retry' }])
})

test('a synchronous edit cancels a queued snapshot before it can execute', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'radius-deferred-json-'))
  try {
    const path = join(dir, 'profile.json')
    const writer = new DeferredJsonFile(path)
    writer.scheduleSnapshot(() => { assert.fail('Superseded producer must not run') })
    writer.replaceSynchronously({ profiles: [] })
    await writer.flush()
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { profiles: [] })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('explicit profile edits supersede in-flight runtime metadata, including after deletion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'radius-deferred-json-'))
  try {
    const path = join(dir, 'profile.json')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let commits = 0, discards = 0
    const writer = new DeferredJsonFile(path, async () => {
      await gate
      return { commit: () => { commits++ }, discard: async () => { discards++ } }
    })
    writer.schedule({ profiles: ['deleted'] })
    const flushing = writer.flush()
    await Promise.resolve()
    writer.replaceSynchronously({ profiles: [] })
    release()
    await flushing
    assert.equal(commits, 0)
    assert.equal(discards, 1)
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { profiles: [] })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('failed saves remain retryable and do not spin or report success', async () => {
  let attempts = 0, committed = 0
  const writer = new DeferredJsonFile('owned', async () => {
    if (++attempts === 1) throw new Error('disk unavailable')
    return { commit: () => { committed++ }, discard: async () => {} }
  })
  writer.schedule({ id: 'latest' })
  await assert.rejects(writer.flush(), /disk unavailable/)
  assert.equal(attempts, 1)
  await writer.flush()
  assert.equal(committed, 1)
})

test('quit/restart flush persists latest UTF-8 data and leaves no temporary files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'radius-deferred-json-'))
  try {
    const path = join(dir, 'nested', 'selection.json')
    scheduleJsonWrite(path, { id: 'old' })
    scheduleJsonWrite(path, { id: 'é 🪐 工作' })
    await flushDeferredJsonWrites()
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { id: 'é 🪐 工作' })
    assert.deepEqual(await readdir(join(dir, 'nested')), ['selection.json'])
  } finally { await rm(dir, { recursive: true, force: true }) }
})
