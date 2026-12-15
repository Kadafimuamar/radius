import assert from 'node:assert/strict'
import test from 'node:test'

import type { NativeBrowserShellTabsSourceSnapshot } from '../../src/renderer/features/native-shell/native-browser-shell-tabs-source.ts'
import { RendererPendingOpenUrlService } from '../../src/renderer/features/tabs/runtime/renderer-pending-open-url-service.ts'
import { createPendingOpenUrlQueue } from '../../src/preload/lib/pending-open-url-queue.ts'

test('empty intent queues do not read the tab projection on ordinary notifications', () => {
  let reads = 0
  let changed = () => {}
  const service = new RendererPendingOpenUrlService({ available: () => true, subscribe: () => () => {} })
  service.bind({}, {
    getSnapshot: () => { reads++; return { ready: true } as NativeBrowserShellTabsSourceSnapshot },
    subscribe: listener => { changed = listener; return () => {} },
  })
  for (let index = 0; index < 1000; index++) changed()
  assert.equal(reads, 0)
})

test('retired host callbacks cannot enqueue requests into the replacement owner', () => {
  const callbacks: Array<(request: { url: string }) => void> = []
  const opened: string[] = []
  const service = new RendererPendingOpenUrlService({
    available: () => true,
    subscribe: listener => { callbacks.push(listener); return () => {} },
  })
  const source = {
    getSnapshot: () => ({ ready: true, addTab: async (url: string) => { opened.push(url); return 1 } }) as NativeBrowserShellTabsSourceSnapshot,
    subscribe: () => () => {},
  }
  const first = {}
  service.bind(first, source)
  service.release(first)
  service.bind({}, source)
  callbacks[0]({ url: 'https://stale.test/' })
  callbacks[1]({ url: 'https://current.test/' })
  assert.deepEqual(opened, ['https://current.test/'])
})

test('cleanup attempts both subscriptions and does not dispose a reentrant replacement', () => {
  let hostReleases = 0
  const first = {}, second = {}
  const failure = new Error('source cleanup failed')
  const service = new RendererPendingOpenUrlService({
    available: () => true,
    subscribe: () => () => { hostReleases++ },
  })
  const replacement = {
    getSnapshot: () => ({ ready: false }) as NativeBrowserShellTabsSourceSnapshot,
    subscribe: () => () => {},
  }
  service.bind(first, {
    ...replacement,
    subscribe: () => () => { service.bind(second, replacement); throw failure },
  })
  assert.throws(() => service.release(first), error => error === failure)
  assert.equal(hostReleases, 1)
  assert.equal(service.release(first), false)
  assert.equal(service.release(second), true)
  assert.equal(hostReleases, 2)
})

test('a synchronous failed tab command does not drop the unattempted queue tail', () => {
  const queue = createPendingOpenUrlQueue()
  queue.receive({ url: 'https://first.test/' })
  queue.receive({ url: 'https://second.test/' })
  const opened: string[] = []
  let ready = false, changed = () => {}
  const first = {}
  const failure = new Error('first command failed')
  const service = new RendererPendingOpenUrlService({ available: () => true, subscribe: queue.subscribe })
  service.bind(first, {
    getSnapshot: () => ({ ready, addTab: () => { throw failure } }) as unknown as NativeBrowserShellTabsSourceSnapshot,
    subscribe: listener => { changed = listener; return () => {} },
  })
  ready = true
  assert.throws(() => changed(), error => error === failure)
  service.release(first)
  service.bind({}, {
    getSnapshot: () => ({ ready: true, addTab: async (url: string) => { opened.push(url); return 1 } }) as NativeBrowserShellTabsSourceSnapshot,
    subscribe: () => () => {},
  })
  assert.deepEqual(opened, ['https://second.test/'])
})

test('a cold-launch link survives renderer ownership rebinding until native tabs are ready', async () => {
  const queue = createPendingOpenUrlQueue()
  queue.receive({ url: 'https://example.test/first-click' })
  const opened: string[] = []
  let ready = false
  let changed = () => {}
  const source = {
    getSnapshot: () => ({ ready, addTab: async (url: string) => { opened.push(url); return 1 } }) as NativeBrowserShellTabsSourceSnapshot,
    subscribe: (listener: () => void) => { changed = listener; return () => {} },
  }
  const service = new RendererPendingOpenUrlService({ available: () => true, subscribe: queue.subscribe })
  const firstOwner = {}
  service.bind(firstOwner, source)
  assert.deepEqual(opened, [])
  service.release(firstOwner)
  service.bind({}, source)
  ready = true
  changed()
  await Promise.resolve()
  assert.deepEqual(opened, ['https://example.test/first-click'])
})

test('snapshot reentry uses the replacement owner and preserves FIFO during native callbacks', () => {
  const queue = createPendingOpenUrlQueue()
  queue.receive({ url: 'https://first.test/' })
  queue.receive({ url: 'https://second.test/' })
  const opened: string[] = []
  const service = new RendererPendingOpenUrlService({ available: () => true, subscribe: queue.subscribe })
  const replacement = {
    getSnapshot: () => ({ ready: true, addTab: async (url: string) => {
      opened.push(url)
      if (opened.length === 1) queue.receive({ url: 'https://third.test/' })
      return 1
    } }) as NativeBrowserShellTabsSourceSnapshot,
    subscribe: () => () => {},
  }
  service.bind({}, {
    getSnapshot: () => {
      service.bind({}, replacement)
      return { ready: true, addTab: () => { assert.fail('retired projection used') } } as unknown as NativeBrowserShellTabsSourceSnapshot
    },
    subscribe: () => () => {},
  })
  assert.deepEqual(opened, ['https://first.test/', 'https://second.test/', 'https://third.test/'])
})

test('late subscription cleanup handles are retired without clobbering the replacement', () => {
  const old = {}, current = {}
  let lateSourceReleased = 0, hostReleased = 0, hostSubscriptions = 0
  const service = new RendererPendingOpenUrlService({
    available: () => true,
    subscribe: () => { hostSubscriptions++; return () => { hostReleased++ } },
  })
  const source = {
    getSnapshot: () => ({ ready: false }) as NativeBrowserShellTabsSourceSnapshot,
    subscribe: () => () => {},
  }
  service.bind(old, {
    ...source,
    subscribe: () => {
      service.bind(current, source)
      return () => { lateSourceReleased++ }
    },
  })
  assert.equal(lateSourceReleased, 1)
  assert.equal(hostSubscriptions, 1)
  assert.equal(service.release(old), false)
  assert.equal(service.release(current), true)
  assert.equal(hostReleased, 1)
})

test('late host subscriptions and callbacks cannot survive a synchronous rebind', () => {
  const old = {}, current = {}
  let first = true, oldSourceReleased = 0, hostReleased = 0
  const source = {
    getSnapshot: () => ({ ready: true, addTab: () => { assert.fail('obsolete intent') } }) as unknown as NativeBrowserShellTabsSourceSnapshot,
    subscribe: () => () => {},
  }
  const service = new RendererPendingOpenUrlService({
    available: () => true,
    subscribe: listener => {
      if (first) {
        first = false
        service.bind(current, source)
        listener({ url: 'https://obsolete.test/' })
      }
      return () => { hostReleased++ }
    },
  })
  service.bind(old, { ...source, subscribe: () => () => { oldSourceReleased++ } })
  assert.equal(oldSourceReleased, 1)
  assert.equal(hostReleased, 1)
  assert.equal(service.getPendingActivity().queued, 0)
  assert.equal(service.release(current), true)
  assert.equal(hostReleased, 2)
})

test('issued asynchronous commands remain counted across release and replacement until settlement', async () => {
  const queue = createPendingOpenUrlQueue()
  const errors: unknown[] = []
  let resolveFirst!: (value: number) => void, rejectSecond!: (error: unknown) => void
  let calls = 0
  const service = new RendererPendingOpenUrlService({
    available: () => true, subscribe: queue.subscribe, reportError: error => { errors.push(error) },
  })
  const source = {
    getSnapshot: () => ({ ready: true, addTab: () => {
      calls++
      assert.equal(service.getPendingActivity().inFlight, calls)
      return new Promise<number>((resolve, reject) => {
        if (calls === 1) resolveFirst = resolve
        else rejectSecond = reject
      })
    } }) as NativeBrowserShellTabsSourceSnapshot,
    subscribe: () => () => {},
  }
  const first = {}, second = {}
  service.bind(first, source)
  queue.receive({ url: 'https://first.test/' })
  service.release(first)
  assert.equal(service.getPendingActivity().inFlight, 1)
  service.bind(second, source)
  queue.receive({ url: 'https://second.test/' })
  service.release(second)
  assert.equal(service.getPendingActivity().inFlight, 2)
  resolveFirst(1)
  const failure = new Error('asynchronous tab failure')
  rejectSecond(failure)
  await Promise.resolve()
  assert.deepEqual(service.getPendingActivity(), { queued: 0, inFlight: 0, dispatching: false })
  assert.deepEqual(errors, [failure])
  assert.equal(calls, 2)
})

test('readiness changes preserve the untouched tail until a ready notification', () => {
  const queue = createPendingOpenUrlQueue()
  queue.receive({ url: 'https://first.test/' })
  queue.receive({ url: 'https://second.test/' })
  const opened: string[] = []
  let ready = true, changed = () => {}
  const service = new RendererPendingOpenUrlService({ available: () => true, subscribe: queue.subscribe })
  service.bind({}, {
    getSnapshot: () => ({ ready, addTab: async (url: string) => { opened.push(url); ready = false; return 1 } }) as NativeBrowserShellTabsSourceSnapshot,
    subscribe: listener => { changed = listener; return () => {} },
  })
  assert.deepEqual(opened, ['https://first.test/'])
  assert.equal(service.getPendingActivity().queued, 1)
  ready = true
  changed()
  assert.deepEqual(opened, ['https://first.test/', 'https://second.test/'])
})

test('a previously unavailable host can install once on the same owner when it becomes available', () => {
  let available = false, subscriptions = 0
  const service = new RendererPendingOpenUrlService({
    available: () => available,
    subscribe: () => { subscriptions++; return () => {} },
  })
  const owner = {}
  const source = {
    getSnapshot: () => ({ ready: false }) as NativeBrowserShellTabsSourceSnapshot,
    subscribe: () => () => {},
  }
  service.bind(owner, source)
  available = true
  service.bind(owner, source)
  service.bind(owner, source)
  assert.equal(subscriptions, 1)
})

test('older pending links stay ahead of preload links received during a rebind and are delivered once', () => {
  const queue = createPendingOpenUrlQueue()
  const opened: string[] = []
  let ready = false
  let changed = () => {}
  const source = {
    getSnapshot: () => ({ ready, addTab: async (url: string) => { opened.push(url); return 1 } }) as NativeBrowserShellTabsSourceSnapshot,
    subscribe: (listener: () => void) => { changed = listener; return () => {} },
  }
  const service = new RendererPendingOpenUrlService({ available: () => true, subscribe: queue.subscribe })
  const first = {}, second = {}
  service.bind(first, source)
  queue.receive({ url: 'https://example.test/first' })
  service.release(first)
  queue.receive({ url: 'https://example.test/second' })
  ready = true
  service.bind(second, source)
  changed()
  assert.equal(service.release(first), false)
  service.bind(second, source)
  assert.deepEqual(opened, ['https://example.test/first', 'https://example.test/second'])
})

test('pending open-url requests flush through the authoritative source when ready', async () => {
  const opened: Array<{ active: boolean | undefined; url: string | undefined }> = []
  let ready = false
  let sourceListener: (() => void) | null = null
  let hostListener: ((request: { active?: boolean; url: string }) => void) | null = null
  let sourceReleases = 0
  let hostReleases = 0
  const snapshot = () => ({
    ready,
    addTab: async (url?: string, active?: boolean) => {
      opened.push({ active, url })
      return 1
    },
  } as NativeBrowserShellTabsSourceSnapshot)
  const service = new RendererPendingOpenUrlService({
    available: () => true,
    subscribe: (listener) => {
      hostListener = listener
      return () => { hostReleases += 1 }
    },
  })
  const owner = {}
  service.bind(owner, {
    getSnapshot: snapshot,
    subscribe: (listener) => {
      sourceListener = listener
      return () => { sourceReleases += 1 }
    },
  })

  hostListener?.({ url: 'https://background.example', active: false })
  hostListener?.({ url: 'https://active.example' })
  assert.deepEqual(opened, [])

  ready = true
  sourceListener?.()
  await Promise.resolve()
  assert.deepEqual(opened, [
    { url: 'https://background.example', active: false },
    { url: 'https://active.example', active: true },
  ])

  hostListener?.({ url: 'https://immediate.example', active: false })
  await Promise.resolve()
  assert.deepEqual(opened.at(-1), { url: 'https://immediate.example', active: false })

  assert.equal(service.release({}), false)
  assert.equal(service.release(owner), true)
  assert.equal(sourceReleases, 1)
  assert.equal(hostReleases, 1)
})
