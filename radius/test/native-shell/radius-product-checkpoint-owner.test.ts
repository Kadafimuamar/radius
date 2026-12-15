import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import type { createRadiusProductCheckpointOwner } from '../../src/renderer/browser-runtime/radius-product-checkpoint-owner'
import type { HostCheckpointScope } from '../../src/shared/browser-runtime/host-product-lifecycle'
import { chatBrowserProjectionFromNativeSnapshot } from '../../src/renderer/features/tabs/runtime/renderer-chat-browser-projection'
import { observedTabState } from './fixtures/observed-tab-state'
import { installProductCheckpointStartup } from '../../src/renderer/browser-runtime/product-checkpoint-startup'
import { createHostProductLifecyclePort } from '../../src/preload/lib/host-product-lifecycle'
import type { HostProductLifecycleHandlers } from '../../src/shared/browser-runtime/host-product-lifecycle'

const executable = ts.transpileModule(readFileSync(new URL('../../src/renderer/browser-runtime/radius-product-checkpoint-owner.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

function fixture(onEvent: (event: string) => void = () => {}) {
  const events: string[] = [], bytes = new Uint8Array([7, 8]), state = {}, extras = {}
  const emit = (event: string) => { events.push(event); onEvent(event) }
  let scope: HostCheckpointScope | null = { windowId: 1, profileId: 'work', spaceId: 'space', partition: 'persist:work', private: false }
  const activity = { queued: 0, inFlight: 0, dispatching: false }
  const controls = { bootstrapBusy: false, resumeAllowed: true, chatBusy: false,
    unmountFails: false, releaseFails: false, mountFails: false, restoreFails: false }
  let readScope = async () => scope
  let duringMetadata: (() => void) | undefined
  let native: BrowserShellElectronWebContentsCurrentWindowSnapshot = {
    revision: 1, layoutRevision: 1, ids: [1], activeTabId: 1,
    membershipComplete: true, handles: [], groups: [], states: [observedTabState({ id: 1 })],
    validation: { valid: true, issues: [] }, layout: { slots: [], activeSlotId: null, focusedCellId: null },
  }
  const projections: unknown[] = []
  const reconciliations: unknown[] = []
  const chatHost = {
    getSnapshot: () => state,
    installPreparedCheckpoint(_prepared: unknown, expected: unknown, expectedExtras: unknown, projection: unknown) {
      emit('install'); assert.equal(expected, state); assert.equal(expectedExtras, extras)
      projections.push(projection); return true
    },
    tryPauseForCheckpoint() { emit('chat-pause'); return controls.chatBusy ? null : state },
    resumeFromCheckpoint() { emit('chat-resume') },
  }
  const tabExtras = { getSnapshot() { emit('extras-read'); return extras } }
  const modules: Record<string, unknown> = {
    '@renderer/features/tabs/runtime/renderer-chat-browser-projection': { chatBrowserProjectionFromNativeSnapshot },
    '@renderer/features/chat/host/renderer-chat-host-store': { rendererChatHostStore: chatHost },
    '@renderer/features/chat/host/renderer-chat-runtime-service': { rendererChatRuntimeService: {
      dispose() { emit('runtime-stop') }, start() { emit('runtime-start') },
    } },
    '@renderer/features/tabs/state/tab-extras-store': { browserShellTabExtrasStore: tabExtras },
    '@renderer/features/tabs/runtime/renderer-pending-open-url-service': { rendererPendingOpenUrlService: {
      getPendingActivity() { emit('pending-read'); return activity },
    } },
    '@renderer/features/chat/host/renderer-chat-host-checkpoint': {
      reconcileChatHostCheckpointNativeMetadata(prepared: unknown, nativeState: unknown, receivedScope: unknown) {
        assert.equal(receivedScope, scope)
        reconciliations.push(nativeState)
        return prepared
      },
      encodeChatHostCheckpoint(receivedScope: unknown, receivedState: unknown, receivedExtras: unknown, limit: number) {
        emit('encode')
        assert.equal(receivedScope, scope); assert.equal(receivedState, state); assert.equal(receivedExtras, extras)
        assert.equal(limit, 256)
        return bytes
      },
      async restoreChatHostCheckpoint(value: unknown, receivedScope: unknown, limit: number, signal: AbortSignal,
        host: { getSnapshot(): unknown; getNativeSnapshot(): unknown; installPreparedCheckpoint(prepared: unknown, expected: unknown, extras: unknown): boolean }, store: unknown) {
        emit('restore')
        assert.equal(value, bytes); assert.equal(receivedScope, scope); assert.equal(limit, 4 * 1024 * 1024)
        assert.equal(host.getSnapshot(), state); assert.equal(store, tabExtras)
        signal.throwIfAborted()
        if (controls.restoreFails) throw new Error('fresh metadata unavailable')
        assert.equal(host.getNativeSnapshot(), native)
        await Promise.resolve()
        duringMetadata?.()
        signal.throwIfAborted()
        assert.equal(host.installPreparedCheckpoint({}, state, extras), true)
      },
    },
  }
  const exports = {} as { createRadiusProductCheckpointOwner: typeof createRadiusProductCheckpointOwner }
  vm.runInNewContext(executable, { exports, require: (name: string) => { assert(name in modules, name); return modules[name] } })
  const bootstrap = Object.assign(() => {}, {
    tryPauseForCheckpoint() { emit('bootstrap-pause'); return !controls.bootstrapBusy },
    resumeFromCheckpoint() { emit('bootstrap-resume'); return controls.resumeAllowed },
  })
  // Only the already-cached native payload and product service methods exist:
  // no native query, tab mutation or lifecycle policy can be invented here.
  const session = {
    getNativeSnapshot() { emit('native-read'); return native },
    pauseApplicationServices() { emit('services-pause'); if (controls.releaseFails) throw new Error('release failed'); return true },
    resumeApplicationServices() { emit('services-resume'); return true },
  } as Parameters<typeof createRadiusProductCheckpointOwner>[0]['session']
  const owner = exports.createRadiusProductCheckpointOwner({
    session, bootstrap: () => bootstrap, readScope: () => { emit('scope'); return readScope() },
    async start() { emit('start') },
    unmount() { emit('unmount'); if (controls.unmountFails) throw new Error('unmount failed') },
    async mount(signal) { signal.throwIfAborted(); emit('mount'); if (controls.mountFails) throw new Error('mount failed') },
  })
  return { owner, events, bytes, controls, activity, projections, reconciliations,
    duringMetadata(callback: () => void) { duringMetadata = callback },
    replaceNative(patch: Partial<typeof native>) { native = { ...native, ...patch } },
    setScope(value: HostCheckpointScope | null) { scope = value },
    delayScope() { let resolve!: (value: HostCheckpointScope | null) => void
      readScope = () => new Promise(value => { resolve = value })
      return () => resolve(scope)
    },
  }
}
const signal = () => new AbortController().signal

for (const boundary of ['bootstrap-pause', 'unmount', 'services-pause', 'runtime-stop', 'pending-read', 'chat-pause']) {
  test(`cancellation at ${boundary} stops preparation before later product owners run`, async () => {
    const abort = new AbortController(), reason = new Error('document lifetime cancelled')
    const f = fixture(event => { if (event === boundary) abort.abort(reason) })
    await assert.rejects(async () => f.owner.pause(abort.signal), error => error === reason)
    assert.equal(f.events.at(-1), boundary)
    assert.equal(f.owner.encode(256), null)
    // A cancelled native attempt may resume a still-live document. Keep the
    // progress from its partial pause, rather than losing its cleanup owner.
    await f.owner.resume(signal())
    assert.equal(f.events.at(-1), boundary === 'bootstrap-pause' ? 'bootstrap-resume' : 'mount')
  })
}

for (const boundary of ['bootstrap-resume', 'services-resume', 'chat-resume', 'runtime-start', 'mount']) {
  test(`cancellation at ${boundary} cannot restart subsequent writers or acknowledge readiness`, async () => {
    const abort = new AbortController(), reason = new Error('document lifetime cancelled')
    const f = fixture(event => { if (event === boundary) abort.abort(reason) })
    assert.equal(await f.owner.pause(signal()), true)
    const before = f.events.length
    await assert.rejects(async () => f.owner.resume(abort.signal), error => error === reason)
    assert.equal(f.events.at(-1), boundary)
    assert.equal(f.owner.encode(256), null)
    assert.deepEqual(f.events.slice(before),
      ['bootstrap-resume', 'services-resume', 'chat-resume', 'runtime-start', 'mount'].slice(0,
        ['bootstrap-resume', 'services-resume', 'chat-resume', 'runtime-start', 'mount'].indexOf(boundary) + 1))
  })
}

test('the installed lifecycle fences product restart when disposal reenters chat resumption', async () => {
  const f = fixture(event => { if (event === 'chat-resume') lifecycle.dispose() })
  let native!: HostProductLifecycleHandlers
  const port = createHostProductLifecyclePort({ isRestorableHostRecovery: false,
    setRestorableHostLifecycleHandlers: handlers => { native = handlers } })
  const lifecycle: ReturnType<typeof installProductCheckpointStartup> = installProductCheckpointStartup(port, f.owner)
  await lifecycle.start()
  assert.equal(await native.prepare({ signal: signal(), maximumBytes: 256 }), f.bytes)
  await assert.rejects(async () => native.abort(), /abort/i)
  assert.equal(f.events.at(-1), 'chat-resume')
  assert.equal(f.events.includes('runtime-start'), false)
  assert.equal(f.events.includes('mount'), false)
  assert.equal(await native.prepare({ signal: signal(), maximumBytes: 256 }), null)
})

test('native cancellation of a partial product pause resumes the live owner without encoding', async () => {
  const cancelled = new AbortController()
  const f = fixture(event => { if (event === 'unmount') cancelled.abort() })
  let native!: HostProductLifecycleHandlers
  const port = createHostProductLifecyclePort({ isRestorableHostRecovery: false,
    setRestorableHostLifecycleHandlers: handlers => { native = handlers } })
  const lifecycle = installProductCheckpointStartup(port, f.owner)
  await lifecycle.start()
  await assert.rejects(async () => native.prepare({ signal: cancelled.signal, maximumBytes: 256 }), /abort/i)
  assert.equal(f.events.includes('encode'), false)
  assert.equal(f.events.includes('services-pause'), false)
  assert.equal(f.events.includes('runtime-stop'), false)
  assert.equal(f.events.at(-1), 'mount')
  const count = f.events.length
  await native.abort()
  assert.equal(f.events.length, count, 'Native abort must not resume twice')
  lifecycle.dispose()
})

test('Radius stops presentation and retained producers before capturing, then resumes without replaying commands', async () => {
  const f = fixture()
  assert.equal(f.owner.encode(256), null)
  assert.equal(await f.owner.pause(signal()), true)
  assert.deepEqual(f.events, ['scope', 'bootstrap-pause', 'unmount', 'services-pause', 'runtime-stop', 'pending-read', 'chat-pause'])
  assert.equal(f.owner.encode(256), f.bytes)
  await f.owner.resume(signal())
  assert.deepEqual(f.events.slice(7), ['extras-read', 'encode', 'bootstrap-resume', 'services-resume', 'chat-resume', 'runtime-start', 'mount'])
  assert.equal(f.owner.encode(256), null)
  const count = f.events.length
  await f.owner.resume(signal())
  assert.equal(f.events.length, count)
})

for (const mode of ['unauthorized', 'private', 'busy-bootstrap'] as const) {
  test(`Radius refuses ${mode} before unmounting any presentation`, async () => {
    const f = fixture()
    if (mode === 'unauthorized') f.setScope(null)
    if (mode === 'private') f.setScope({ windowId: 1, profileId: 'private', spaceId: 'private', partition: 'private', private: true })
    if (mode === 'busy-bootstrap') f.controls.bootstrapBusy = true
    assert.equal(await f.owner.pause(signal()), false)
    await f.owner.resume(signal())
    assert.deepEqual(f.events, mode === 'busy-bootstrap' ? ['scope', 'bootstrap-pause'] : ['scope'])
    assert.equal(f.owner.encode(256), null)
  })
}

for (const pending of ['queued', 'inFlight', 'dispatching', 'chat'] as const) {
  test(`Radius declines ${pending} work after stopping producers and remains resumable`, async () => {
    const f = fixture()
    if (pending === 'chat') f.controls.chatBusy = true
    else if (pending === 'dispatching') f.activity.dispatching = true
    else f.activity[pending] = 1
    assert.equal(await f.owner.pause(signal()), false)
    assert.equal(f.owner.encode(256), null)
    await f.owner.resume(signal())
    assert.deepEqual(f.events.slice(-5), ['bootstrap-resume', 'services-resume', 'chat-resume', 'runtime-start', 'mount'])
    assert.equal(f.events.includes('encode'), false)
    if (pending !== 'chat') assert.equal(f.events.includes('chat-pause'), false)
  })
}

for (const failure of ['unmountFails', 'releaseFails'] as const) {
  test(`Radius can recover from partial ${failure} without checkpoint acknowledgement`, async () => {
    const f = fixture()
    f.controls[failure] = true
    await assert.rejects(async () => f.owner.pause(signal()), /failed/)
    assert.equal(f.owner.encode(256), null)
    await f.owner.resume(signal())
    assert.equal(f.events.at(-1), 'mount')
    assert.equal(f.events.includes('chat-pause'), false)
  })
}

test('a failed bootstrap or mount resumption cannot report product readiness; explicit retries retain progress', async () => {
  const f = fixture()
  await f.owner.pause(signal())
  f.controls.resumeAllowed = false
  await assert.rejects(async () => f.owner.resume(signal()), /could not resume/)
  assert.equal(f.events.includes('services-resume'), false)
  f.controls.resumeAllowed = true
  f.controls.mountFails = true
  await assert.rejects(async () => f.owner.resume(signal()), /mount failed/)
  f.controls.mountFails = false
  await f.owner.resume(signal())
  assert.equal(f.events.filter(event => event === 'bootstrap-resume').length, 2)
  assert.equal(f.events.at(-1), 'mount')
})

for (const operation of ['pause', 'restore'] as const) {
  test(`Radius checks cancellation after the fresh ${operation} scope read, before any state write`, async () => {
    const f = fixture(), abort = new AbortController(), finish = f.delayScope()
    const pending = operation === 'pause' ? f.owner.pause(abort.signal) : f.owner.restore(f.bytes, abort.signal)
    abort.abort(); finish()
    await assert.rejects(async () => pending, /abort/i)
    assert.deepEqual(f.events, ['scope'])
  })
}

test('recovery uses fresh authorized scope and atomic restore without starting product writers', async () => {
  const f = fixture()
  await f.owner.restore(f.bytes, signal())
  assert.deepEqual(f.events, ['scope', 'restore', 'native-read', 'native-read', 'install'])
  assert.equal(f.reconciliations.length, 1)
  f.controls.restoreFails = true
  await assert.rejects(async () => f.owner.restore(f.bytes, signal()), /fresh metadata/)
  assert.equal(f.events.includes('start'), false)
  f.setScope(null)
  await assert.rejects(async () => f.owner.restore(f.bytes, signal()), /authorized/)
  assert.equal(f.events.filter(event => event === 'restore').length, 2)
})

test('cold recovery reads the native cache after awaited metadata, not the empty host or earlier native state', async () => {
  const f = fixture()
  f.duringMetadata(() => {
    assert.equal(f.events.filter(event => event === 'native-read').length, 1)
    f.replaceNative({ revision: 2, ids: [9], activeTabId: 9,
      states: [observedTabState({ id: 9, title: 'Current', url: 'https://example.test/current' })] })
  })
  await f.owner.restore(f.bytes, signal())
  assert.deepEqual(f.projections, [{ activeBrowserTabId: 9, activeBrowserViewContext: null,
    browserTabs: [{ tabId: 9, title: 'Current', url: 'https://example.test/current', active: true, favicon: undefined }] }])
  assert.equal(f.events.includes('start'), false)
  assert.equal(f.events.filter(event => event === 'native-read').length, 2)
})

test('incomplete recovery membership never installs a checkpoint or starts product services', async () => {
  const f = fixture()
  f.replaceNative({ membershipComplete: false })
  await assert.rejects(async () => f.owner.restore(f.bytes, signal()), /complete native membership/)
  assert.equal(f.events.includes('install'), false)
  assert.equal(f.events.includes('start'), false)
})
