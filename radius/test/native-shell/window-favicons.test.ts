import assert from 'node:assert/strict'
import test from 'node:test'
import type { BrowserWindowEvent, BrowserWindowModel } from '@inspector/browser-runtime'
import { WindowFaviconService } from '../../src/main/browser-runtime/window-favicons'

const png = 'data:image/png;base64,AA=='
const tick = () => new Promise(resolve => setImmediate(resolve))
function fixture() {
  let model: BrowserWindowModel = { revision: 1, layoutRevision: 1, ids: [1], activeTabId: 1,
    states: [{ id: 1, url: 'https://one.test/', loading: false, materialized: true }], groups: [],
    layout: { slots: [], activeSlotId: null, focusedCellId: null } }
  let changed = () => {}, image: (id: number) => void = () => {}, notifications = 0, unsubscribed = 0
  const requests: Array<{ id: number; resolve: (image: { pageUrl: string; dataUrl: string }) => void }> = []
  const service = new WindowFaviconService({
    read: () => model,
    observe: listener => { changed = listener; return () => { unsubscribed++ } },
    observeImage: listener => { image = listener; return () => { unsubscribed++ } },
    image: id => new Promise(resolve => { requests.push({ id, resolve }) }),
    changed: () => { notifications++ },
  })
  return { service, requests, image: (id: number) => image(id),
    change: (states: BrowserWindowModel['states']) => { model = { ...model, ids: states.map(tab => tab.id), states }; changed() },
    notifications: () => notifications, unsubscribed: () => unsubscribed }
}

test('main-owned icons load once per navigation/load edge and refresh at the same favicon URL', async () => {
  const f = fixture(); f.service.start(); await tick()
  f.requests[0].resolve({ pageUrl: 'https://one.test/', dataUrl: png }); await tick()
  assert.equal(f.service.images.get(1), png)
  f.change([{ id: 1, url: 'https://one.test/', title: 'Title only', materialized: true }]); await tick()
  assert.equal(f.requests.length, 1)
  f.image(1); await tick()
  f.requests[1].resolve({ pageUrl: 'https://one.test/', dataUrl: png + 'new' }); await tick()
  assert.equal(f.service.images.get(1), png + 'new')
  f.service.dispose(); assert.equal(f.unsubscribed(), 2)
})

test('image revision covers pixel additions/removals and callers cannot mutate its map', async () => {
  const f = fixture(); f.service.start(); await tick()
  const view = f.service.images
  assert.equal(f.service.revision, 0)
  assert.equal('set' in view, false)
  assert.equal('delete' in view, false)
  assert.equal('clear' in view, false)
  f.requests[0].resolve({ pageUrl: 'https://one.test/', dataUrl: png }); await tick()
  assert.equal(f.service.revision, 1)
  assert.equal(f.service.images, view)
  view.forEach((_value, _key, map) => assert.equal(map, view, 'forEach must not leak the mutable backing map'))
  f.change([{ id: 1, url: 'https://one.test/', title: 'metadata only' }])
  assert.equal(f.service.revision, 1)
  f.change([{ id: 1, url: 'https://two.test/' }])
  assert.equal(f.service.revision, 2)
  assert.equal(view.size, 0)
  f.service.dispose()
})

for (const scenario of ['navigation', 'close', 'dispose', 'newer-image', 'wrong-page', 'remote-url']) {
  test(`favicon ignores stale or unsafe completion: ${scenario}`, async () => {
    const f = fixture(); f.service.start(); await tick()
    if (scenario === 'navigation') f.change([{ id: 1, url: 'https://two.test/' }])
    if (scenario === 'close') f.change([])
    if (scenario === 'dispose') f.service.dispose()
    if (scenario === 'newer-image') f.image(1)
    f.requests[0].resolve({ pageUrl: scenario === 'wrong-page' ? 'https://wrong.test/' : 'https://one.test/',
      dataUrl: scenario === 'remote-url' ? 'https://one.test/icon.png' : png })
    await tick()
    assert.equal(f.service.images.size, 0)
    f.service.dispose()
  })
}

test('lazy pages query native cached pixels without materializing; internal pages do not', async () => {
  const f = fixture()
  f.change([{ id: 1, url: 'https://one.test/', materialized: false }, { id: 2, url: 'radius://chat/' }])
  f.service.start(); await tick()
  assert.deepEqual(f.requests.map(request => request.id), [1])
  f.requests[0].resolve({ pageUrl: 'https://one.test/', dataUrl: png }); await tick()
  assert.equal(f.service.images.get(1), png)
  f.change([{ id: 1, url: 'https://one.test/', materialized: true }]); await tick()
  assert.equal(f.requests.length, 2, 'materialization still retries a potentially missing cached image')
  f.service.dispose()
})

test('moving a lazy group member to a warm window resolves its icon in the destination', async () => {
  const source = fixture(), destination = fixture()
  const lazy = { id: 1, url: 'https://one.test/', materialized: false }
  destination.change([])
  source.service.start(); destination.service.start(); await tick()
  source.requests[0].resolve({ pageUrl: lazy.url, dataUrl: png }); await tick()
  assert.equal(source.service.images.get(1), png)
  source.change([lazy]); await tick()
  source.image(1); await tick()
  const pendingSourceImage = source.requests.at(-1)!
  source.change([]); destination.change([lazy]); await tick()
  assert.equal(source.service.images.has(1), false)
  assert.deepEqual(destination.requests.map(request => request.id), [1])
  pendingSourceImage.resolve({ pageUrl: lazy.url, dataUrl: png }); await tick()
  assert.equal(source.service.images.has(1), false, 'late source response cannot resurrect a transferred tab')
  destination.requests[0].resolve({ pageUrl: lazy.url, dataUrl: png }); await tick()
  assert.equal(destination.service.images.get(1), png)
  assert.equal(lazy.materialized, false)
  source.service.dispose(); destination.service.dispose()
})

for (const retry of ['materialization', 'image-ready']) {
  test(`a lazy favicon cache miss recovers on ${retry}`, async () => {
    const f = fixture()
    f.change([{ id: 1, url: 'https://one.test/', materialized: false }])
    f.service.start(); await tick()
    f.requests[0].resolve({ pageUrl: 'https://one.test/', dataUrl: '' }); await tick()
    assert.equal(f.service.images.has(1), false)
    if (retry === 'materialization') f.change([{ id: 1, url: 'https://one.test/', materialized: true }])
    else f.image(1)
    await tick()
    assert.equal(f.requests.length, 2)
    f.requests[1].resolve({ pageUrl: 'https://one.test/', dataUrl: png }); await tick()
    assert.equal(f.service.images.get(1), png)
    f.service.dispose()
  })
}

function journalFixture(count = 500) {
  let rejectWalk = false, walks = 0, revision = 1, notify: (event?: BrowserWindowEvent) => void = () => {}
  let states: BrowserWindowModel['states'] = Array.from({ length: count }, (_, index) =>
    Object.freeze({ id: index + 1, url: `https://tab-${index + 1}.test/`, materialized: true }))
  const guarded = () => new Proxy(Object.freeze(states.slice()), { get(target, key, receiver) {
    if (key === Symbol.iterator || ['map', 'find', 'filter', 'forEach'].includes(String(key))) {
      walks++
      if (rejectWalk) throw Error('Unexpected whole-window favicon scan')
    }
    return Reflect.get(target, key, receiver)
  } }) as BrowserWindowModel['states']
  let model: BrowserWindowModel = Object.freeze({ revision: 1, layoutRevision: 1,
    ids: Object.freeze(states.map(state => state.id)) as number[], activeTabId: 1,
    states: guarded(), groups: [], layout: { slots: [], activeSlotId: null, focusedCellId: null } })
  const requests: Array<{ id: number; resolve: (value: { pageUrl: string; dataUrl: string }) => void }> = []
  const service = new WindowFaviconService({
    read: () => model, observationRevision: () => revision,
    observe: listener => { notify = listener; return () => {} },
    observeImage: () => () => {},
    image: id => new Promise(resolve => { requests.push({ id, resolve }) }),
    changed: () => {},
  })
  service.start()
  return { service, requests, state: (id: number) => states[id - 1], walks: () => walks,
    rejectWalk: (value: boolean) => { rejectWalk = value; walks = 0 },
    patch(upserted: BrowserWindowModel['states'], options: { notify?: boolean; previousRevision?: number } = {}) {
      const changed = new Map(upserted.map(state => [state.id, Object.freeze(state)]))
      states = states.map(state => changed.get(state.id) ?? state)
      model = Object.freeze({ ...model, states: guarded() })
      const previousRevision = revision++
      if (options.notify !== false) notify({ type: 'change', change: {
        revision, previousRevision: options.previousRevision ?? previousRevision, nativeRevision: 1,
        layoutRevision: 1, activeTabId: 1, upserted: [...changed.values()], removed: [], tabOrderUnchanged: true,
      } })
    },
  }
}

test('500-tab journal metadata and image completions do not scan unaffected favicon records', async () => {
  const f = journalFixture(); await tick()
  assert.equal(f.requests.length, 500)
  f.rejectWalk(true)
  f.patch([{ ...f.state(500), title: 'Only a title changed' }])
  assert.equal(f.walks(), 0)
  assert.equal(f.requests.length, 500)
  f.requests[499].resolve({ pageUrl: f.state(500).url!, dataUrl: png })
  await tick()
  assert.equal(f.service.images.get(500), png)
  assert.equal(f.walks(), 0, 'An immutable observed model already fenced the asynchronous image')
  f.patch([{ ...f.state(500), url: 'https://new.test/' }])
  await tick()
  assert.equal(f.requests.length, 501)
  assert.equal(f.requests.at(-1)?.id, 500)
  assert.equal(f.service.images.has(500), false)
  f.requests[500].resolve({ pageUrl: 'https://new.test/', dataUrl: png + 'new' })
  await tick()
  assert.equal(f.service.images.get(500), png + 'new')
  assert.equal(f.walks(), 0)
  f.service.dispose()
})

test('a discontinuous journal fence rebuilds favicon state instead of trusting sparse records', async () => {
  const f = journalFixture(3); await tick()
  f.rejectWalk(false)
  f.patch([{ ...f.state(3), url: 'https://recovered.test/' }], { previousRevision: 999 })
  await tick()
  assert.ok(f.walks() > 0)
  assert.equal(f.requests.length, 4)
  assert.equal(f.requests[3].id, 3)
  f.requests[3].resolve({ pageUrl: 'https://recovered.test/', dataUrl: png })
  await tick()
  assert.equal(f.service.images.get(3), png)
  f.service.dispose()
})

test('an unobserved navigation still fences an in-flight icon against the current model', async () => {
  const f = journalFixture(1); await tick()
  f.patch([{ ...f.state(1), url: 'https://unobserved.test/' }], { notify: false })
  f.requests[0].resolve({ pageUrl: 'https://tab-1.test/', dataUrl: png })
  await tick()
  assert.equal(f.service.images.size, 0)
  f.patch([])
  await tick()
  assert.equal(f.requests.length, 2, 'The skipped revision forces full reconciliation')
  f.requests[1].resolve({ pageUrl: 'https://unobserved.test/', dataUrl: png })
  await tick()
  assert.equal(f.service.images.get(1), png)
  f.service.dispose()
})
