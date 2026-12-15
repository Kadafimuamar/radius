import assert from 'node:assert/strict'
import test from 'node:test'
import { setChatDeliveryReporter } from '../../src/shared/observability/chat-delivery-diagnostics'

import type { NativeBrowserShellTabsSourceSnapshot } from '../../src/renderer/features/native-shell/native-browser-shell-tabs-source.ts'
import type { BrowserShellTabExtrasState } from '../../src/renderer/features/tabs/state/tab-extras-store.ts'
import {
  RendererTabMetadataSyncService,
} from '../../src/renderer/features/tabs/runtime/renderer-tab-metadata-sync-service.ts'
import type { PersistedTabChatRestoreMetadata } from '../../src/renderer/features/tabs/groups/tab-groups'

function extrasSource(initial: BrowserShellTabExtrasState) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    replacePersistedExtras: (tabId: number, extras: BrowserShellTabExtrasState[number]) => {
      snapshot = { ...snapshot, [tabId]: extras }
      for (const listener of listeners) listener()
      return extras
    },
    publish(next: BrowserShellTabExtrasState) {
      snapshot = next
      for (const listener of listeners) listener()
    },
    listenerCount: () => listeners.size,
  }
}

test('a main-owned workspace publication cannot be replaced by an older holder cache', () => {
  const oldExtras = { profileId: 'profile', projectPath: '/old', projectLabel: 'Old' }
  const nextExtras = { profileId: 'profile', projectPath: '/worktree', projectLabel: 'Durable worktree', workspaceKind: 'worktree' as const,
    workspaceId: 'worktree-id', worktreeStatus: 'ready' as const }
  const oldMetadata = { electronPersistentTab: { id: 'tab', kind: 'project' }, radius: { tabExtras: oldExtras } }
  const nextMetadata = { electronPersistentTab: { id: 'tab', kind: 'project' }, radius: { tabExtras: nextExtras } }
  const extras = extrasSource({ 1: oldExtras }), writes: unknown[] = []
  const handle = { id: 1, isDestroyed: false, metadata: oldMetadata, setMetadata: (metadata: unknown) => { writes.push(metadata); return true } }
  const tab = { tabId: 1, pinned: false, metadata: oldMetadata as unknown }
  let changed = () => {}
  const source = { getSnapshot: () => ({ tabs: [tab], tabGroups: [], getWebContentsById: () => handle } as unknown as NativeBrowserShellTabsSourceSnapshot),
    subscribe: (listener: () => void) => { changed = listener; return () => {} } }
  const service = new RendererTabMetadataSyncService({ extras, mainOwned: () => true, warn: () => {} })
  const owner = {}
  service.bind(owner, source, { updateObservedState: () => assert.fail('No stale holder projection') })
  tab.metadata = nextMetadata
  changed()
  assert.deepEqual(extras.getSnapshot()[1], nextExtras)
  assert.deepEqual(writes, [], 'observing main workspace metadata must not write it back')
  service.release(owner)
})

test('native JSON key order is not a metadata mutation or a write-echo mismatch', () => {
  const extras = extrasSource({ 1: { projectPath: '/repo', projectLabel: 'Repo', profileId: 'profile' } })
  const metadata = { electronPersistentTab: { kind: 'project', id: 'tab' },
    radius: { tabExtras: { profileId: 'profile', projectLabel: 'Repo', projectPath: '/repo' } } }
  const writes: unknown[] = []
  const handle = { id: 1, isDestroyed: false, metadata, setMetadata: (value: unknown) => { writes.push(value); return true } }
  const source = { getSnapshot: () => ({ tabs: [{ tabId: 1, pinned: false, metadata }], tabGroups: [],
    getWebContentsById: () => handle } as unknown as NativeBrowserShellTabsSourceSnapshot), subscribe: () => () => {} }
  const service = new RendererTabMetadataSyncService({ extras, mainOwned: () => true, warn: () => {} }), owner = {}
  service.bind(owner, source, { updateObservedState: () => assert.fail('No semantic metadata change') })
  try { assert.deepEqual(writes, []) } finally { service.release(owner) }
})

test('managed reconciliation uses native observations and context commands without holders or polling', async () => {
  const extras = extrasSource({ 1: { profileId: 'owned' } })
  const initial = { radius: { tabExtras: { profileId: 'owned' } } }
  const tab = { tabId: 1, pinned: false, metadata: initial as unknown }
  const calls: unknown[][] = []
  let changed = () => {}, complete: (value: boolean) => void = () => {}
  const source = { getSnapshot: () => ({ tabs: [tab], tabGroups: [],
    getWebContentsById: () => assert.fail('Managed reconciliation must not look up or materialize a holder'),
  } as unknown as NativeBrowserShellTabsSourceSnapshot), subscribe: (listener: () => void) => { changed = listener; return () => { changed = () => {} } } }
  const service = new RendererTabMetadataSyncService({ mainOwned: () => true, extras,
    commitManaged: (...args) => { calls.push(args); return new Promise(resolve => { complete = resolve }) },
    timers: { setTimeout: () => assert.fail('Main observations need no holder polling'), clearTimeout: () => {} },
  }), owner = {}
  service.bind(owner, source, { updateObservedState: () => assert.fail('No optimistic renderer metadata') })
  try {
    extras.publish({ 1: { profileId: 'owned', browsingSessionId: 'new-session' } })
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0], 1); assert.deepEqual(calls[0][1], initial)
    tab.metadata = { radius: { tabExtras: { profileId: 'owned' }, tab: { titleOverride: 'New main title' } } }
    changed()
    assert.equal(calls.length, 1, 'in-flight context is coalesced')
    tab.metadata = { radius: { tabExtras: { profileId: 'owned', browsingSessionId: 'new-session' }, tab: { titleOverride: 'New main title' } } }
    changed(); complete(true)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.length, 1)
    assert.deepEqual(extras.getSnapshot()[1], { profileId: 'owned', browsingSessionId: 'new-session' })
  } finally { service.release(owner) }
  extras.publish({ 1: { profileId: 'owned', browsingSessionId: 'after-unmount' } })
  assert.equal(calls.length, 1)
})

test('managed metadata comparison never derives native persistence markers from stale UI groups', () => {
  const extras = extrasSource({ 1: { profileId: 'owned' } }), calls: unknown[] = []
  const metadata = { radius: { tabExtras: { profileId: 'owned' } }, electronPersistentTab: { kind: 'group', groupId: 'native-owned' } }
  const source = { getSnapshot: () => ({ tabs: [{ tabId: 1, pinned: false, metadata }], tabGroups: [],
    getWebContentsById: () => assert.fail('No holder lookup'),
  } as unknown as NativeBrowserShellTabsSourceSnapshot), subscribe: () => () => {} }
  const service = new RendererTabMetadataSyncService({ mainOwned: () => true, extras,
    commitManaged: async (...args) => { calls.push(args); return false },
  }), owner = {}
  service.bind(owner, source, { updateObservedState: () => assert.fail('No native projection repair') })
  try { assert.deepEqual(calls, []) } finally { service.release(owner) }
})

test('tab metadata sync commits extras asynchronously and resynchronizes the native value', async () => {
  const extras = extrasSource({
    1: { projectPath: '/repo/native', projectLabel: 'Native' },
  })
  let resolveCommit: ((value: boolean) => void) | null = null
  let asyncCommitCount = 0
  let syncCommitCount = 0
  const handle = {
    id: 1,
    isDestroyed: false,
    metadata: {},
    setMetadata: () => {
      syncCommitCount += 1
      return true
    },
    setMetadataAsync: (metadata: unknown) => {
      asyncCommitCount += 1
      return new Promise<boolean>((resolve) => {
        resolveCommit = (value) => {
          if (value) handle.metadata = metadata
          resolve(value)
        }
      })
    },
  }
  let sourceListener: (() => void) | null = null
  const tab = { tabId: 1, pinned: false, metadata: {} }
  const source = {
    getSnapshot: () => ({
      tabs: [tab],
      tabGroups: [],
      getWebContentsById: () => handle,
    } as unknown as NativeBrowserShellTabsSourceSnapshot),
    subscribe: (listener: () => void) => {
      sourceListener = listener
      return () => { sourceListener = null }
    },
  }
  let nextTimerId = 0
  const timers = new Map<number, () => void>()
  const observed: unknown[] = []
  const service = new RendererTabMetadataSyncService({
    extras,
    isClosing: () => false,
    timers: {
      clearTimeout: (timer) => { timers.delete(timer as number) },
      setTimeout: (callback) => {
        const id = ++nextTimerId
        timers.set(id, callback)
        return id
      },
    },
    warn: () => {},
  })
  const owner = {}
  service.bind(owner, source, {
    updateObservedState: (_webContents, state) => { observed.push(state.metadata) },
  })

  assert.equal(asyncCommitCount, 1)
  assert.equal(syncCommitCount, 0)
  assert.equal(observed.length, 0, 'unacknowledged desired state is not a native projection')

  sourceListener?.()
  assert.equal(asyncCommitCount, 1, 'an in-flight metadata signature must not be committed twice')

  resolveCommit?.(true)
  await Promise.resolve()
  assert.equal(timers.size, 1)
  for (const [timerId, callback] of [...timers]) {
    timers.delete(timerId)
    callback()
  }
  assert.equal(observed.length >= 2, true)
  assert.deepEqual(observed.at(-1), handle.metadata)
  assert.equal(service.release(owner), true)
  assert.equal(timers.size, 0)
  assert.equal(extras.listenerCount(), 0)
})

test('persistent Electron metadata wins initial reconciliation without a React loop', () => {
  const extras = extrasSource({
    1: { projectPath: '/repo/stale', projectLabel: 'Stale' },
  })
  const metadata = {
    electronPersistentTab: { id: 'persistent-1', kind: 'project' },
    radius: {
      tabExtras: { projectPath: '/repo/native', projectLabel: 'Native' },
    },
  }
  let metadataWrites = 0
  const handle = {
    id: 1,
    isDestroyed: false,
    metadata,
    setMetadata: () => {
      metadataWrites += 1
      return true
    },
  }
  const source = {
    getSnapshot: () => ({
      tabs: [{ tabId: 1, pinned: false, metadata }],
      tabGroups: [],
      getWebContentsById: () => handle,
    } as unknown as NativeBrowserShellTabsSourceSnapshot),
    subscribe: () => () => {},
  }
  const service = new RendererTabMetadataSyncService({
    extras,
    isClosing: () => false,
    warn: () => {},
  })
  const owner = {}
  service.bind(owner, source, { updateObservedState: () => {} })

  assert.equal(extras.getSnapshot()[1]?.projectPath, '/repo/native')
  assert.equal(metadataWrites, 0)
  assert.equal(service.release(owner), true)
})

test('tab metadata sync ignores an old asynchronous acknowledgement after holder replacement', async () => {
  const extras = extrasSource({ 1: { projectPath: '/repo/native' } })
  let resolveFirst: ((value: boolean) => void) | null = null
  const first = {
    id: 1,
    isDestroyed: false,
    metadata: {},
    setMetadata: () => true,
    setMetadataAsync: () => new Promise<boolean>((resolve) => { resolveFirst = resolve }),
  }
  const second = {
    id: 2,
    isDestroyed: false,
    metadata: {},
    setMetadata: () => true,
    setMetadataAsync: async (metadata: unknown) => { second.metadata = metadata; return true },
  }
  let current = first
  let sourceListener: (() => void) | null = null
  const source = {
    getSnapshot: () => ({
      tabs: [{ tabId: 1, pinned: false, metadata: {} }],
      tabGroups: [],
      getWebContentsById: () => current,
    } as unknown as NativeBrowserShellTabsSourceSnapshot),
    subscribe: (listener: () => void) => {
      sourceListener = listener
      return () => {}
    },
  }
  const timers: Array<() => void> = []
  const observedHandleIds: number[] = []
  const service = new RendererTabMetadataSyncService({
    extras,
    isClosing: () => false,
    timers: {
      clearTimeout: () => {},
      setTimeout: (callback) => {
        timers.push(callback)
        return callback
      },
    },
    warn: () => {},
  })
  const owner = {}
  service.bind(owner, source, {
    updateObservedState: (handle) => { observedHandleIds.push(handle.id) },
  })
  current = second
  sourceListener?.()
  resolveFirst?.(true)
  await Promise.resolve()
  for (const callback of timers) callback()

  assert.equal(observedHandleIds.filter((id) => id === 1).length, 0)
  assert.equal(observedHandleIds.some((id) => id === 2), true)
  assert.equal(service.release(owner), true)
})

test('metadata sync serializes writes, coalesces edits, and does not import its stale echo', async () => {
  const extras = extrasSource({ 1: { projectPath: '/worktree', worktreeStatus: 'creating' } })
  const writes: Array<{ metadata: unknown; resolve: (value: boolean) => void }> = []
  let notify = () => {}
  const handle = {
    id: 1, isDestroyed: false, metadata: {} as unknown,
    setMetadata: () => { assert.fail('must use the non-blocking native mutation') },
    setMetadataAsync: (metadata: unknown) => new Promise<boolean>(resolve => writes.push({ metadata, resolve })),
  }
  const tab = { tabId: 1, pinned: false, metadata: {} as unknown }
  const source = {
    getSnapshot: () => ({ tabs: [tab], tabGroups: [], getWebContentsById: () => handle } as unknown as NativeBrowserShellTabsSourceSnapshot),
    subscribe: (listener: () => void) => { notify = listener; return () => { notify = () => {} } },
  }
  const service = new RendererTabMetadataSyncService({ extras, warn: () => {} })
  const owner = {}
  service.bind(owner, source, { updateObservedState: (_handle, state) => { tab.metadata = state.metadata } })
  assert.equal(writes.length, 1)
  extras.publish({ 1: { projectPath: '/worktree', worktreeStatus: 'ready' } })
  extras.publish({ 1: { projectPath: '/worktree', worktreeStatus: 'ready', projectLabel: 'Finished' } })
  assert.equal(writes.length, 1, 'edits coalesce while the first native write is pending')

  handle.metadata = writes[0].metadata
  notify()
  assert.equal(extras.getSnapshot()[1].worktreeStatus, 'ready', 'an old creating echo cannot undo the local completion')
  // A lifecycle transaction can publish ready before the older metadata
  // write's delayed acknowledgement replays creating. Its notification may
  // be coalesced, so completion must also recognize that second old echo.
  handle.metadata = { radius: { tabExtras: { projectPath: '/worktree', worktreeStatus: 'ready', projectLabel: 'Finished' } } }
  notify()
  handle.metadata = writes[0].metadata
  writes[0].resolve(true)
  await Promise.resolve()
  assert.equal(extras.getSnapshot()[1].worktreeStatus, 'ready', 'a delayed acknowledgement is still part of the same write')
  assert.equal(writes.length, 2)
  handle.metadata = writes[1].metadata
  notify()
  writes[1].resolve(true)
  await Promise.resolve()
  for (let i = 0; i < 100; i += 1) notify()
  assert.equal(writes.length, 2, 'the replicas converge without a feedback loop')
  assert.equal(extras.getSnapshot()[1].projectLabel, 'Finished')

  // A new native lifecycle operation is not an echo of our ready write.
  handle.metadata = { electronPersistentTab: { kind: 'project' },
    radius: { tabExtras: { projectPath: '/worktree', worktreeStatus: 'creating' } } }
  notify()
  assert.equal(extras.getSnapshot()[1].worktreeStatus, 'creating', 'legitimate retries remain possible')
  assert.equal(writes.length, 2)

  // Completing a later native operation may revisit our earlier value. A
  // consumed echo must not suppress that independent lifecycle transition.
  handle.metadata = writes[1].metadata
  notify()
  assert.equal(extras.getSnapshot()[1].worktreeStatus, 'ready')
  handle.metadata = { radius: { tabExtras: { projectPath: '/worktree', worktreeStatus: 'creating' } } }
  notify()
  extras.publish({ 1: { projectPath: '/worktree', worktreeStatus: 'ready', projectLabel: 'Finished' } })
  assert.equal(writes.length, 3, 'a previously accepted payload can be written again after an external change')
  service.release(owner)
})

test('a failed native metadata write permits a later reconciliation to retry', async () => {
  const extras = extrasSource({ 1: { projectPath: '/worktree' } })
  let writes = 0
  const handle = {
    id: 1, isDestroyed: false, metadata: {}, setMetadata: () => true,
    setMetadataAsync: async () => { writes += 1; return false },
  }
  const source = {
    getSnapshot: () => ({ tabs: [{ tabId: 1, metadata: {}, pinned: false }], tabGroups: [], getWebContentsById: () => handle } as unknown as NativeBrowserShellTabsSourceSnapshot),
    subscribe: () => () => {},
  }
  const owner = {}
  const manager = { updateObservedState: () => {} }
  const service = new RendererTabMetadataSyncService({ extras })
  service.bind(owner, source, manager)
  await Promise.resolve()
  assert.equal(writes, 1, 'failure must not spin an immediate retry loop')
  service.bind(owner, source, manager)
  await Promise.resolve()
  assert.equal(writes, 2)
  service.release(owner)
})

test('new split workspace survives profile bootstrap before a persistent tab id exists', () => {
  const extras = extrasSource({ 1: { profileId: 'profile' } })
  const workspace = { profileId: 'profile', projectPath: '/repo/worktree', projectLabel: 'Worktree',
    workspaceKind: 'worktree' as const, workspaceId: 'worktree-1', sourceProjectPath: '/repo',
    persistenceRootPath: '/repo/worktree' }
  const metadata = { electronPersistentTab: { kind: 'project' }, radius: { tabExtras: workspace } }
  let writes = 0
  const handle = { id: 1, isDestroyed: false, metadata,
    setMetadata: () => { writes++; return true } }
  const source = {
    getSnapshot: () => ({ tabs: [{ tabId: 1, pinned: false, metadata }], tabGroups: [],
      getWebContentsById: () => handle } as unknown as NativeBrowserShellTabsSourceSnapshot),
    subscribe: () => () => {},
  }
  const service = new RendererTabMetadataSyncService({ extras, warn: () => {} })
  const owner = {}
  const events: unknown[] = []
  const restore = setChatDeliveryReporter((stage, context) => events.push({ stage, context }))
  try {
    service.bind(owner, source, { updateObservedState: () => {} })
    assert.deepEqual(extras.getSnapshot()[1], workspace)
    assert.equal(writes, 0, 'must not overwrite the native creation seed with profile-only extras')
    assert.deepEqual(events, [{ stage: 'workspace.resolved', context: { browserTabId: 1,
      entryPoint: 'tab-metadata-sync', workspaceSource: 'native', workspaceKind: 'worktree',
      reason: 'initial-workspace-seed', metadataMatches: true } }])
  } finally { service.release(owner); restore() }
})

function chatMetadataFixture() {
  const extras = extrasSource({ 7: { profileId: 'profile' } })
  const original = { electronPersistentTab: { id: 'native-id', kind: 'pinned' }, opaque: ['keep', 42],
    radius: { tabExtras: { profileId: 'profile' }, chat: { conversationId: 'saved', scopeId: 'saved-scope' } } }
  const pending: Array<{ metadata: unknown; settle: (accepted: boolean) => void }> = []
  const observed: unknown[] = []
  const handle = { id: 7, isDestroyed: false, metadata: original as unknown,
    setMetadata: () => { throw Error('must use the existing asynchronous writer') },
    setMetadataAsync: (metadata: unknown) => new Promise<boolean>(resolve => {
      pending.push({ metadata, settle: accepted => { if (accepted) handle.metadata = metadata; resolve(accepted) } })
    }) }
  const source = {
    getSnapshot: () => ({ tabs: [{ tabId: 7, url: 'radius://chat/?id=saved', pinned: true, metadata: handle.metadata }],
      tabGroups: [], getWebContentsById: () => handle } as unknown as NativeBrowserShellTabsSourceSnapshot),
    subscribe: () => () => {},
  }
  const warnings: unknown[] = []
  const service = new RendererTabMetadataSyncService({ extras,
    warn: (_message, error) => { warnings.push(error) },
    timers: { setTimeout: () => 1, clearTimeout: () => {} } })
  const owner = {}, manager = { updateObservedState: (_handle: unknown, state: { metadata?: unknown }) => { observed.push(state.metadata) } }
  return { service, owner, source, manager, handle, pending, original, observed, extras, warnings,
    bind(getTabChatRestoreMetadata?: (tab: { tabId: number }) => PersistedTabChatRestoreMetadata | null | undefined) {
      service.bind(owner, source, manager, { getTabChatRestoreMetadata })
    } }
}

test('chat-page restore annotations commit with extras through the one native metadata writer', async () => {
  const f = chatMetadataFixture()
  const chat = { conversationId: 'current', scopeId: 'scope', profileId: 'profile', projectPath: '/project',
    projectLabel: 'Project', workspaceKind: 'worktree' as const, workspaceId: 'workspace',
    sourceProjectPath: '/source', browsingSessionId: 'browser-session', persistenceRootPath: '/worktree' }
  f.bind(tab => { assert.equal(tab.tabId, 7); return chat })
  assert.equal(f.pending.length, 1)
  assert.deepEqual(f.pending[0].metadata, { ...f.original, radius: { ...f.original.radius, chat } })
  assert.deepEqual(f.handle.metadata, f.original, 'desired annotations are not authoritative before native acknowledgement')
  f.pending.shift()!.settle(true)
  await Promise.resolve()
  assert.deepEqual((f.handle.metadata as typeof f.original).radius.chat, chat)
  assert.equal(f.pending.length, 0)
  f.service.release(f.owner)
})

test('absent or not-ready chat policy preserves native restore metadata; explicit unbind removes only chat', async () => {
  const f = chatMetadataFixture()
  f.bind()
  f.bind(() => undefined)
  assert.equal(f.pending.length, 0)
  assert.deepEqual(f.handle.metadata, f.original)
  f.bind(() => null)
  assert.deepEqual(f.pending[0].metadata, { ...f.original, radius: { tabExtras: f.original.radius.tabExtras } })
  f.pending.shift()!.settle(true)
  await Promise.resolve()
  assert.equal(f.pending.length, 0)
  f.service.release(f.owner)
})

test('a binding change during an in-flight commit coalesces to the latest chat-page identity', async () => {
  const f = chatMetadataFixture()
  let chat = { conversationId: 'first' }
  f.bind(() => chat)
  assert.equal(f.pending.length, 1)
  chat = { conversationId: 'latest' }
  f.extras.publish({ 7: { profileId: 'profile', activeConversationId: 'latest' } })
  assert.equal(f.pending.length, 1, 'never run a second metadata write concurrently')
  f.pending.shift()!.settle(true)
  await Promise.resolve()
  assert.equal(f.pending.length, 1)
  assert.deepEqual((f.pending[0].metadata as typeof f.original).radius.chat, chat)
  f.pending.shift()!.settle(true)
  await Promise.resolve()
  assert.deepEqual((f.handle.metadata as typeof f.original).radius.chat, chat)
  assert.equal(f.pending.length, 0)
  f.service.release(f.owner)
})

test('rejected native annotations keep the previous accepted binding and do not spin retries', async () => {
  const f = chatMetadataFixture()
  f.bind(() => ({ conversationId: 'rejected' }))
  f.pending.shift()!.settle(false)
  await Promise.resolve()
  assert.deepEqual(f.handle.metadata, f.original)
  assert.equal(f.pending.length, 0)
  f.service.release(f.owner)
})

test('an unavailable chat context cannot erase accepted native annotations', () => {
  const f = chatMetadataFixture()
  const error = Error('application context not ready')
  f.bind(() => { throw error })
  assert.deepEqual(f.warnings, [error])
  assert.equal(f.pending.length, 0)
  assert.deepEqual(f.handle.metadata, f.original)
  f.service.release(f.owner)
})

function metadataLifetimeFixture() {
  const extras = extrasSource({}), owner = {}, manager = { updateObservedState() {} }
  let reads = 0
  const snapshot = () => {
    reads++
    return { tabs: [], tabGroups: [], getWebContentsById: () => null } as unknown as NativeBrowserShellTabsSourceSnapshot
  }
  const service = new RendererTabMetadataSyncService({ extras, mainOwned: () => true })
  return { extras, owner, manager, service, snapshot, reads: () => reads }
}

test('metadata cleanup revokes ownership and drains both subscriptions even when one release throws', () => {
  const f = metadataLifetimeFixture(), failure = Error('source cleanup failed')
  let notify = () => {}, releases = 0
  const source = { getSnapshot: f.snapshot, subscribe(listener: () => void) {
    notify = listener
    return () => { releases++; throw failure }
  } }
  f.service.bind(f.owner, source, f.manager)
  const reads = f.reads()
  assert.throws(() => f.service.release(f.owner), error => error === failure)
  assert.equal(f.extras.listenerCount(), 0, 'the second cleanup cannot be skipped')
  assert.equal(f.service.release(f.owner), false, 'a failed cleanup cannot retain write authority')
  notify()
  assert.equal(f.reads(), reads)
  assert.equal(releases, 1)
})

test('metadata cleanup cannot erase a replacement installed by a release callback', () => {
  const f = metadataLifetimeFixture(), replacement = {}, cleanups: string[] = []
  const nextSource = { getSnapshot: f.snapshot, subscribe: () => () => { cleanups.push('new') } }
  let entered = false
  const source = { getSnapshot: f.snapshot, subscribe: () => () => {
    cleanups.push('old')
    if (entered) return
    entered = true
    f.service.bind(replacement, nextSource, f.manager)
  } }
  f.service.bind(f.owner, source, f.manager)
  assert.equal(f.service.release(f.owner), true)
  assert.deepEqual(cleanups, ['old'])
  assert.equal(f.extras.listenerCount(), 1)
  assert.equal(f.service.release(replacement), true)
  assert.deepEqual(cleanups, ['old', 'new'])
  assert.equal(f.extras.listenerCount(), 0)
})

test('synchronous release during metadata subscription retires its late handle without attaching another', () => {
  const f = metadataLifetimeFixture()
  let releases = 0
  const source = { getSnapshot: f.snapshot, subscribe: () => {
    assert.equal(f.service.release(f.owner), true)
    return () => { releases++ }
  } }
  f.service.bind(f.owner, source, f.manager)
  assert.equal(releases, 1)
  assert.equal(f.extras.listenerCount(), 0)
  assert.equal(f.reads(), 0)
})

test('a retired metadata observer cannot reconcile a later lifetime using the same owner', () => {
  const f = metadataLifetimeFixture(), observers: Array<() => void> = []
  const source = { getSnapshot: f.snapshot, subscribe: (listener: () => void) => { observers.push(listener); return () => {} } }
  f.service.bind(f.owner, source, f.manager)
  f.service.release(f.owner)
  f.service.bind(f.owner, source, f.manager)
  const reads = f.reads()
  observers[0]()
  assert.equal(f.reads(), reads, 'old deliveries must not do replacement work')
  observers[1]()
  assert.equal(f.reads(), reads + 1)
  f.service.release(f.owner)
})

test('an outer metadata bind cannot overwrite a newer bind installed during old cleanup', () => {
  const f = metadataLifetimeFixture(), newer = {}, outer = {}
  const newerSource = { getSnapshot: f.snapshot, subscribe: () => () => {} }
  const source = { getSnapshot: f.snapshot, subscribe: () => () => f.service.bind(newer, newerSource, f.manager) }
  f.service.bind(f.owner, source, f.manager)
  f.service.bind(outer, { getSnapshot: f.snapshot, subscribe: () => assert.fail('Superseded bind must not subscribe') }, f.manager)
  assert.equal(f.extras.listenerCount(), 1)
  assert.equal(f.service.release(outer), false)
  assert.equal(f.service.release(newer), true)
  assert.equal(f.extras.listenerCount(), 0)
})

test('metadata subscription failure drains already-acquired handles and preserves its error', () => {
  const f = metadataLifetimeFixture(), failure = Error('extras subscribe failed')
  let releases = 0, notify = () => {}
  const source = { getSnapshot: f.snapshot, subscribe: (listener: () => void) => {
    notify = listener
    return () => { releases++; throw Error('cleanup failed too') }
  } }
  f.extras.subscribe = () => { throw failure }
  assert.throws(() => f.service.bind(f.owner, source, f.manager), error => error === failure)
  assert.equal(releases, 1)
  assert.equal(f.service.release(f.owner), false)
  notify()
  assert.equal(f.reads(), 0)
})

test('release during extras subscription drains both old handles exactly once', () => {
  const f = metadataLifetimeFixture(), subscribe = f.extras.subscribe
  let sourceReleases = 0, extrasReleases = 0
  f.extras.subscribe = listener => {
    const release = subscribe(listener)
    f.service.release(f.owner)
    return () => { extrasReleases++; return release() }
  }
  f.service.bind(f.owner, { getSnapshot: f.snapshot, subscribe: () => () => { sourceReleases++ } }, f.manager)
  assert.equal(sourceReleases, 1)
  assert.equal(extrasReleases, 1)
  assert.equal(f.extras.listenerCount(), 0)
  assert.equal(f.reads(), 0)
})

test('release during chat metadata resolution cannot dispatch a stale native write', () => {
  const f = chatMetadataFixture()
  f.bind(() => {
    f.service.release(f.owner)
    return { conversationId: 'obsolete' }
  })
  assert.equal(f.pending.length, 0)
  assert.equal(f.extras.listenerCount(), 0)
})
