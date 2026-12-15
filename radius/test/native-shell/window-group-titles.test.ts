import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserWindowModel } from '@inspector/browser-runtime'
import { WindowGroupTitles, type WindowGroupTitlesPort } from '../../src/main/browser-runtime/window-group-titles'
import { startLocalGroupTitleProvider } from '../../src/renderer/browser-runtime/group-title-provider'

async function wait(check: () => boolean) {
  for (let i = 0; i < 100; i++) { if (check()) return; await delay(2) }
  assert.fail('Naming did not settle')
}
function fixture() {
  let notify = () => {}, allowed = true, privateWindow = false, closed = false
  const model: BrowserWindowModel = { revision: 1, layoutRevision: 1, ids: [1], activeTabId: 1,
    states: [{ id: 1, groupId: 7, title: 'Hiking Equipment', url: 'https://site.com/private?token=secret', loading: false }],
    groups: [{ id: 7, title: 'Group 1', collapsed: false,
      metadataJson: JSON.stringify({ opaque: 42, radius: { group: { id: 'new', kind: 'user' } } }) }],
    layout: { activeSlotId: null, focusedCellId: null, slots: [] } }
  const calls: Array<{ signal: AbortSignal; finish(title: string): void; tabs: unknown }> = []
  const plans: Parameters<WindowGroupTitlesPort['transaction']>[0][] = []
  const progress: unknown[] = []
  let reject = false
  const port: WindowGroupTitlesPort = {
    read: () => structuredClone(model), authorize: () => () => allowed, privateWindow: () => privateWindow,
    excludedTabIds: () => new Set(),
    subscribe: listener => { notify = listener; return () => { closed = true; notify = () => {} } },
    generate: (tabs, signal) => new Promise(finish => { calls.push({ tabs, signal, finish }) }),
    progress: (id, loading, generation) => { progress.push({ id, loading, generation }) },
    transaction: plan => {
      plans.push(plan)
      if (reject) return { success: false, error: 'injected rejection' }
      const op = plan.operations[0]
      model.groups[0].title = op.title as string
      model.groups[0].metadataJson = JSON.stringify(op.metadata)
      model.revision++
      notify() // Exercise synchronous native observers during the commit.
      return { success: true, error: '' }
    },
  }
  const titles = new WindowGroupTitles(port, 0)
  return { model, calls, plans, progress, titles, notify: () => notify(), start: () => titles.register('new', 7, 'Group 1'),
    deny: () => { allowed = false }, makePrivate: () => { privateWindow = true },
    reject: () => { reject = true }, closed: () => closed }
}

test('main naming commits once without a renderer and retains opaque native metadata', async () => {
  const f = fixture()
  try {
    f.start(); await wait(() => f.calls.length === 1)
    assert.deepEqual(f.progress, [{ id: 'new', loading: true, generation: 1 }])
    assert.deepEqual(f.calls[0].tabs, [{ title: 'Hiking Equipment', hostname: 'site.com' }])
    f.calls[0].finish('🥾 Hiking')
    await wait(() => f.plans.length === 1)
    assert.deepEqual(f.progress.at(-1), { id: 'new', loading: false, generation: 1 })
    assert.equal(f.plans[0].expectedRevision, 1)
    assert.equal(f.model.groups[0].title, '🥾 Hiking')
    assert.equal(JSON.parse(f.model.groups[0].metadataJson!).opaque, 42)
    f.notify(); await delay(8)
    assert.equal(f.calls.length, 1, 'own commit must not restart naming')
    for (let id = 2; id <= 4; id++) {
      f.model.ids.push(id)
      f.model.states.push({ id, groupId: 7, title: 'Hiking Trails', url: 'https://site.com/trails' })
    }
    f.model.revision++; f.notify()
    await wait(() => f.calls.length === 2)
    f.calls[1].finish('🌲 Trails'); await wait(() => f.plans.length === 2)
    assert.equal(f.model.groups[0].title, '🌲 Trails', 'synchronous observer must retain automatic eligibility')
  } finally { f.titles.dispose() }
  assert(f.closed())
})

for (const change of ['manual-same-name', 'navigation', 'membership', 'native-rename', 'private', 'auth', 'closed', 'dispose'] as const) {
  test(`main naming discards a late result after ${change}`, async () => {
    const f = fixture()
    try {
      f.start(); await wait(() => f.calls.length === 1)
      if (change === 'manual-same-name') f.titles.manualRename('new')
      if (change === 'navigation') f.model.states[0].url = 'https://different.com/'
      if (change === 'membership') f.model.states[0].groupId = -1
      if (change === 'native-rename') f.model.groups[0].title = 'Mine'
      if (change === 'private') f.makePrivate()
      if (change === 'auth') f.deny()
      if (change === 'closed') f.model.groups = []
      if (change === 'dispose') f.titles.dispose()
      // Do not notify: commit-time native reread must reject a raced result.
      // Observed navigation/loading may change without a structural revision.
      if (change !== 'navigation') f.model.revision++
      f.calls[0].finish('STALE'); await delay(10)
      assert.equal(f.plans.length, 0)
    } finally { f.titles.dispose() }
  })
}

test('restoration never opts into naming; rejection does not spin or replay', async () => {
  const f = fixture()
  try {
    f.notify(); await delay(5); assert.equal(f.calls.length, 0)
    f.start(); await wait(() => f.calls.length === 1)
    f.reject(); f.calls[0].finish('Rejected'); await wait(() => f.plans.length === 1)
    f.notify(); await delay(10); assert.equal(f.plans.length, 1); assert.equal(f.calls.length, 1)
  } finally { f.titles.dispose() }
})

test('optional local provider cancels retired work without any browser mutation API', async () => {
  let request!: Parameters<Parameters<typeof startLocalGroupTitleProvider>[0]['onRequest']>[0]
  let cancel!: (id: string) => void
  let finish!: (title: string) => void
  const responses: unknown[] = []
  const stop = startLocalGroupTitleProvider({
    onRequest: listener => { request = listener; return () => {} },
    onCancel: listener => { cancel = listener; return () => {} },
    respond: (id, title) => responses.push({ id, title }),
  }, () => new Promise(resolve => { finish = resolve }))
  request({ requestId: 'one', tabs: [{ title: 'Title', hostname: 'site.com' }] })
  cancel('one'); finish('Late'); await delay(5)
  assert.deepEqual(responses, [])
  request({ requestId: 'two', tabs: [] })
  stop(); finish('Retired'); await delay(5)
  assert.deepEqual(responses, [])
})

test('cancelled inference retains its concurrency slot until the producer settles', async () => {
  let request!: Parameters<Parameters<typeof startLocalGroupTitleProvider>[0]['onRequest']>[0]
  let cancel!: (id: string) => void
  const calls: Array<{ signal: AbortSignal; finish(title: string): void }> = []
  const responses: Array<{ id: string; title: string | null }> = []
  const stop = startLocalGroupTitleProvider({
    onRequest: listener => { request = listener; return () => {} },
    onCancel: listener => { cancel = listener; return () => {} },
    respond: (id, title) => responses.push({ id, title }),
  }, (_tabs, signal) => new Promise(finish => { calls.push({ signal, finish }) }))
  try {
    request({ requestId: 'one', tabs: [] })
    request({ requestId: 'two', tabs: [] })
    cancel('one'); cancel('two')
    for (let index = 0; index < 1_000; index++) {
      request({ requestId: `excess-${index}`, tabs: [] })
      cancel(`excess-${index}`)
    }
    assert.equal(calls.length, 2, 'An abort request is not completion of inference')
    assert.equal(calls.every(call => call.signal.aborted), true)
    assert.equal(responses.length, 1_000)
    assert.equal(responses.every(response => response.title === null), true)
    request({ requestId: 'one', tabs: [] })
    assert.equal(calls.length, 2, 'Duplicate IDs cannot replace an unsettled producer')
    calls[0].finish('Obsolete')
    await new Promise<void>(resolve => setImmediate(resolve))
    request({ requestId: 'replacement', tabs: [] })
    assert.equal(calls.length, 3, 'A settled slot can be reused immediately')
    stop()
    assert.equal(calls[2].signal.aborted, true)
    calls[1].finish('Obsolete'); calls[2].finish('Stopped')
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(responses.length, 1_000, 'Cancelled or disposed work does not reply late')
  } finally { stop(); for (const call of calls) call.finish('Cleanup') }
})

test('synchronously failed inference releases its slot and reports a declined title', async () => {
  let request!: Parameters<Parameters<typeof startLocalGroupTitleProvider>[0]['onRequest']>[0]
  const responses: unknown[] = []
  const stop = startLocalGroupTitleProvider({
    onRequest: listener => { request = listener; return () => {} },
    onCancel: () => () => {},
    respond: (id, title) => responses.push({ id, title }),
  }, () => { throw Error('Inference could not start') })
  try {
    for (let index = 0; index < 3; index++) {
      assert.doesNotThrow(() => request({ requestId: `failed-${index}`, tabs: [] }))
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    assert.deepEqual(responses, [0, 1, 2].map(index => ({ id: `failed-${index}`, title: null })))
  } finally { stop() }
})

function providerFixture() {
  let request!: Parameters<Parameters<typeof startLocalGroupTitleProvider>[0]['onRequest']>[0]
  let cancel!: (id: string) => void
  let detached = 0
  const calls: Array<{ signal: AbortSignal; finish(title: string): void }> = []
  const responses: Array<{ id: string; title: string | null }> = []
  let onResponse = () => {}
  const provider = startLocalGroupTitleProvider({
    onRequest: listener => { request = listener; return () => { detached++ } },
    onCancel: listener => { cancel = listener; return () => { detached++ } },
    respond: (id, title) => { onResponse(); responses.push({ id, title }) },
  }, (_tabs, signal) => new Promise(finish => { calls.push({ signal, finish }) }))
  return { provider, calls, responses, detached: () => detached,
    request: (id: string) => request({ requestId: id, tabs: [] }),
    cancel: (id: string) => cancel(id), onResponse: (callback: () => void) => { onResponse = callback } }
}

test('idle local inference pauses without starting or queueing new producers', async () => {
  const f = providerFixture()
  try {
    assert.equal(f.provider.tryPauseForCheckpoint(), true)
    assert.equal(f.provider.tryPauseForCheckpoint(), false)
    for (let i = 0; i < 100; i++) f.request(`paused-${i}`)
    assert.equal(f.calls.length, 0)
    assert.equal(f.responses.length, 100)
    assert(f.responses.every(response => response.title === null), 'Main receives an explicit optional-provider decline')
    assert.equal(f.provider.resumeFromCheckpoint(), true)
    assert.equal(f.provider.resumeFromCheckpoint(), false)
    f.request('resumed')
    assert.equal(f.calls.length, 1)
    f.calls[0].finish('Resumed')
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(f.responses.at(-1), { id: 'resumed', title: 'Resumed' })
  } finally { f.provider() }
})

test('checkpoint pause refuses live inference even after cooperative cancellation', async () => {
  const f = providerFixture()
  try {
    f.request('first'); f.request('second')
    assert.equal(f.provider.tryPauseForCheckpoint(), false)
    f.cancel('first'); f.cancel('second')
    assert(f.calls.every(call => call.signal.aborted))
    assert.equal(f.provider.tryPauseForCheckpoint(), false, 'Abort is not producer settlement')
    f.calls[0].finish('Obsolete')
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(f.provider.tryPauseForCheckpoint(), false, 'The other producer is still cleaning up')
    f.calls[1].finish('Obsolete')
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(f.provider.tryPauseForCheckpoint(), true)
    assert.deepEqual(f.responses, [])
  } finally { f.provider(); for (const call of f.calls) call.finish('Cleanup') }
})

test('inference response delivery remains busy through a reentrant checkpoint request', async () => {
  const f = providerFixture()
  try {
    f.onResponse(() => assert.equal(f.provider.tryPauseForCheckpoint(), false))
    f.request('first'); f.calls[0].finish('Title')
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(f.responses, [{ id: 'first', title: 'Title' }])
    assert.equal(f.provider.tryPauseForCheckpoint(), true)
  } finally { f.provider() }
})

test('disposing a paused inference provider permanently revokes resumption', () => {
  const f = providerFixture()
  assert.equal(f.provider.tryPauseForCheckpoint(), true)
  f.provider(); f.provider()
  assert.equal(f.detached(), 2)
  assert.equal(f.provider.resumeFromCheckpoint(), false)
  assert.equal(f.provider.tryPauseForCheckpoint(), false)
  f.request('late'); f.cancel('late')
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.responses, [])
})

for (const stage of ['availability', 'create', 'prompt'] as const) {
  test(`real local naming holds its slot through cancelled ${stage} work`, async () => {
    const globals = globalThis as { LanguageModel?: unknown }
    const previous = globals.LanguageModel
    const pending: Array<() => void> = []
    let creates = 0, destroyed = 0
    globals.LanguageModel = {
      availability: () => stage === 'availability'
        ? new Promise(resolve => pending.push(() => resolve('available'))) : Promise.resolve('available'),
      create: async () => {
        creates++
        const session = {
          prompt: () => new Promise(resolve => pending.push(() => resolve('Late title'))),
          destroy: () => { destroyed++ },
        }
        return stage === 'create' ? new Promise(resolve => pending.push(() => resolve(session))) : session
      },
    }
    let request!: Parameters<Parameters<typeof startLocalGroupTitleProvider>[0]['onRequest']>[0]
    let cancel!: (id: string) => void
    const responses: Array<{ id: string; title: string | null }> = []
    const provider = startLocalGroupTitleProvider({
      onRequest: listener => { request = listener; return () => {} },
      onCancel: listener => { cancel = listener; return () => {} },
      respond: (id, title) => responses.push({ id, title }),
    })
    try {
      request({ requestId: 'one', tabs: [{ title: 'First', hostname: 'example.com' }] })
      request({ requestId: 'two', tabs: [{ title: 'Second', hostname: 'example.com' }] })
      await wait(() => pending.length === 2)
      cancel('one'); cancel('two')
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(provider.tryPauseForCheckpoint(), false, 'The real native producer has not settled')
      for (let i = 0; i < 100; i++) request({ requestId: `excess-${i}`, tabs: [] })
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(pending.length, 2, 'Cancellation must not admit replacement model work')
      assert.equal(responses.length, 100)
      assert(responses.every(response => response.title === null))
      pending[0](); pending[1]()
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(provider.tryPauseForCheckpoint(), true)
      assert.equal(creates, stage === 'availability' ? 0 : 2, 'A cancelled availability check cannot create a model')
      assert.equal(destroyed, creates, 'Every acquired session is destroyed before idle is reported')
      assert.equal(responses.length, 100, 'No cancelled title is delivered')
    } finally {
      provider()
      for (const finish of pending) finish()
      await new Promise<void>(resolve => setImmediate(resolve))
      globals.LanguageModel = previous
    }
  })
}

test('cancellation during the lazy naming import never starts model work', async () => {
  const globals = globalThis as { LanguageModel?: unknown }
  const previous = globals.LanguageModel
  let availabilityCalls = 0
  globals.LanguageModel = {
    availability: async () => { availabilityCalls++; return 'available' },
    create: () => { throw Error('A cancelled request cannot create a model') },
  }
  let request!: Parameters<Parameters<typeof startLocalGroupTitleProvider>[0]['onRequest']>[0]
  let cancel!: (id: string) => void
  const responses: unknown[] = []
  const provider = startLocalGroupTitleProvider({
    onRequest: listener => { request = listener; return () => {} },
    onCancel: listener => { cancel = listener; return () => {} },
    respond: (...response) => responses.push(response),
  })
  try {
    request({ requestId: 'cancelled-before-import', tabs: [] })
    cancel('cancelled-before-import')
    assert.equal(provider.tryPauseForCheckpoint(), false, 'Cancellation is not import settlement')
    // Dynamic import may take more than one event-loop turn on a busy runner.
    // Wait for the actual owner to become idle using this suite's existing
    // bounded wait; never release the producer merely because it was cancelled.
    await wait(() => provider.tryPauseForCheckpoint())
    assert.equal(availabilityCalls, 0)
    assert.deepEqual(responses, [])
  } finally { provider(); globals.LanguageModel = previous }
})

test('registration and title commit validate native pages even when observations lag', async () => {
  let cached: BrowserWindowModel = {
    revision: 1, layoutRevision: 1, ids: [1], activeTabId: 1,
    states: [{ id: 1, title: 'Hiking Equipment', url: 'https://site.com/gear', loading: false }],
    groups: [], layout: { activeSlotId: null, focusedCellId: null, slots: [] },
  }
  const fresh: BrowserWindowModel = {
    revision: 2, layoutRevision: 2, ids: [1], activeTabId: 1,
    states: [{ id: 1, groupId: 7, title: 'Hiking Equipment', url: 'https://site.com/gear', loading: false }],
    groups: [{ id: 7, title: 'Group 1', collapsed: false,
      metadataJson: JSON.stringify({ radius: { group: { id: 'new', kind: 'user' } } }) }],
    layout: { activeSlotId: null, focusedCellId: null, slots: [] },
  }
  const calls: Array<{ finish(title: string): void }> = []
  let readFreshCount = 0
  let committed = false
  const titles = new WindowGroupTitles({
    read: () => structuredClone(cached),
    readFresh: () => { readFreshCount++; cached = structuredClone(fresh); return structuredClone(fresh) },
    subscribe: () => () => {},
    authorize: () => () => true,
    privateWindow: () => false,
    excludedTabIds: () => new Set(),
    generate: () => new Promise(finish => { calls.push({ finish }) }),
    transaction: () => { committed = true; return { success: true, error: '' } },
  }, 0)
  try {
    titles.register('new', 7, 'Group 1')
    await wait(() => calls.length === 1)
    assert.equal(readFreshCount, 1)
    fresh.states[0].url = 'https://site.com/new-page'
    calls[0].finish('Previous page')
    await wait(() => readFreshCount === 2)
    assert.equal(committed, false)
  } finally {
    titles.dispose()
  }
})
