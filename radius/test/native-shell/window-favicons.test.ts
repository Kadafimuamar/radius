import assert from 'node:assert/strict'
import test from 'node:test'
import type { BrowserWindowModel } from '@inspector/browser-runtime'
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
