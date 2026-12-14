import assert from 'node:assert/strict'
import test from 'node:test'
import type { BrowserWindowModel } from '@inspector/browser-runtime'
import { requireNativeTabMetadataContextWindow, WindowTabMetadataService, type WindowTabMetadataPort } from '../../src/main/browser-runtime/window-tab-metadata'

test('native context capability is required through a guarded boundary, including prototype methods', () => {
  for (const missing of [{}, { getBrowserTabContext: null }, { getBrowserTabContext: true }]) {
    assert.throws(() => requireNativeTabMetadataContextWindow(missing), /must provide.*getBrowserTabContext/)
  }
  class Window {
    id = 7
    getBrowserTabContext(tabId: number) { return { revision: 1, tab: { id: tabId, title: String(this.id) }, groupMetadataJson: '' } }
  }
  const candidate: object = new Window()
  const window = requireNativeTabMetadataContextWindow(candidate)
  assert.equal(window, candidate)
  assert.equal(window.getBrowserTabContext(8)?.tab.title, '7')
})

function fixture() {
  const model: BrowserWindowModel = { revision: 4, layoutRevision: 3, ids: [1], activeTabId: 1,
    states: [{ id: 1, title: 'Page', metadata: { opaque: 'kept', radius: { tabExtras: { projectPath: '/repo' } } } }],
    groups: [], layout: { slots: [], activeSlotId: null, focusedCellId: null } }
  const plans: Parameters<WindowTabMetadataPort['transaction']>[0][] = []
  let allowed = true
  const reads: number[] = []
  const port: WindowTabMetadataPort = { read: tabId => {
    reads.push(tabId)
    const tab = model.states.find(tab => tab.id === tabId)
    return tab && model.ids.includes(tabId) ? { revision: model.revision, tab: structuredClone(tab),
      groupMetadataJson: model.groups.find(group => group.id === tab.groupId)?.metadataJson ?? '' } : null
  }, authorize: () => () => allowed, profileId: () => 'owned',
    transaction: plan => { plans.push(plan); model.states[0].metadata = plan.operations[0].metadata; return { success: true, error: '' } } }
  return { model, port, reads, plans, service: new WindowTabMetadataService(port), revoke: () => { allowed = false } }
}

test('title policy normalizes and patches only current native metadata in one transaction', () => {
  const f = fixture()
  assert.deepEqual(f.service.execute('set-title', { tabId: 1, title: '  My   title ' }), { tabId: 1, accepted: true, title: 'My title' })
  assert.deepEqual(f.plans, [{ expectedRevision: 4, operations: [{ type: 'setTabMetadata', wcId: 1,
    metadata: { opaque: 'kept', radius: { tabExtras: { projectPath: '/repo' }, tab: { titleOverride: 'My title' } } } }] }])
  f.service.execute('set-title', { tabId: 1, title: 'My title' })
  assert.equal(f.plans.length, 1, 'identical title does not write')
  f.service.execute('set-title', { tabId: 1, title: null })
  assert.deepEqual(f.model.states[0].metadata, { opaque: 'kept', radius: { tabExtras: { projectPath: '/repo' } } })
  assert.equal(f.model.states[0].title, 'Page', 'page title is never replaced')
  assert.deepEqual(f.reads, [1, 1, 1], 'each command reads only its native target context')
})

test('single-tab context reads do not depend on unrelated tab or layout projections', () => {
  const f = fixture()
  f.port.read = id => {
    assert.equal(id, 1)
    return { revision: 23, tab: { id, metadata: { opaque: 'current' } }, groupMetadataJson: '' }
  }
  assert.deepEqual(f.service.execute('set-title', { tabId: 1, title: 'New', expectedRevision: 23 }),
    { tabId: 1, accepted: true, title: 'New' })
  assert.equal(f.plans[0].expectedRevision, 23)
  assert.throws(() => f.service.execute('set-title', { tabId: 1, title: 'Stale', expectedRevision: 22 }), /stale/)
  assert.equal(f.plans.length, 1)
})

test('foreign, malformed, stale, disposed and unauthorized title requests never mutate', () => {
  for (const argument of [null, [], { tabId: 2, title: 'x' }, { tabId: 1, title: 2 }, { tabId: 1, title: 'x', expectedRevision: 3 },
    { tabId: 1, title: 'x', metadata: {} }, { tabId: 1, title: 'x'.repeat(4097) }]) {
    const f = fixture(); assert.throws(() => f.service.execute('set-title', argument)); assert.equal(f.plans.length, 0)
  }
  for (const dispose of [true, false]) {
    const f = fixture(); if (dispose) f.service.dispose(); else f.revoke()
    assert.throws(() => f.service.execute('set-title', { tabId: 1, title: 'x' }), /authorized/)
    assert.equal(f.plans.length, 0)
  }
})

test('native title rejection is not replayed or accepted optimistically', () => {
  const f = fixture(), before = structuredClone(f.model); let attempts = 0
  f.port.transaction = () => { attempts++; return { success: false, error: 'native rejected' } }
  assert.throws(() => f.service.execute('set-title', { tabId: 1, title: 'x' }), /native rejected/)
  assert.equal(attempts, 1); assert.deepEqual(f.model, before)
})

test('context updates preserve a newer main title and opaque metadata', () => {
  const f = fixture()
  f.service.execute('set-title', { tabId: 1, title: 'New native title' })
  const result = f.service.execute('sync-context', { tabId: 1, baseExtras: { projectPath: '/repo' },
    extras: { projectPath: '/repo', browsingSessionId: 'session' } })
  assert.deepEqual(result, { tabId: 1, accepted: true })
  assert.deepEqual(f.model.states[0].metadata, { opaque: 'kept', electronPersistentTab: { kind: 'project' },
    radius: { tab: { titleOverride: 'New native title' }, tabExtras: { projectPath: '/repo', browsingSessionId: 'session', profileId: 'owned' } } })
  assert.equal(f.plans.length, 2)
})

test('a stale context cannot roll back a main workspace attachment', () => {
  const f = fixture()
  const before = structuredClone(f.model)
  assert.deepEqual(f.service.execute('sync-context', { tabId: 1, baseExtras: { projectPath: '/old' },
    extras: { projectPath: '/old', projectLabel: 'Old' } }), { tabId: 1, accepted: false, reason: 'context-changed' })
  assert.equal(f.plans.length, 0); assert.deepEqual(f.model, before)
})

test('chat bindings are field-fenced and omitted bindings preserve newer native values', () => {
  const f = fixture(), baseExtras = { projectPath: '/repo' }
  f.service.execute('sync-context', { tabId: 1, baseExtras, extras: baseExtras, baseChat: null, chat: { conversationId: 'current' } })
  const ownedExtras = { ...baseExtras, profileId: 'owned' }
  assert.equal(f.service.execute('sync-context', { tabId: 1, baseExtras: ownedExtras, extras: ownedExtras,
    baseChat: null, chat: { conversationId: 'stale' } }).accepted, false)
  assert.equal(f.plans.length, 1)
  f.service.execute('sync-context', { tabId: 1, baseExtras: ownedExtras, extras: { ...ownedExtras, browsingSessionId: 'changed' } })
  assert.equal((f.model.states[0].metadata as { radius: { chat: { conversationId: string } } }).radius.chat.conversationId, 'current')
})

test('malformed, oversized, opaque replacement and foreign-profile contexts never commit', () => {
  const base = { tabId: 1, baseExtras: { projectPath: '/repo' }, extras: { projectPath: '/repo' } }
  for (const argument of [{ ...base, extras: [] }, { ...base, extras: { profileId: 'foreign' } },
    { ...base, extras: { worktreeStatus: 'invalid' } }, { ...base, extras: { metadata: {} } },
    { ...base, metadata: {} }, { ...base, chat: null }, { ...base, baseChat: null },
    { ...base, baseChat: null, chat: { conversationId: 'c', profileId: 'foreign' } },
    { ...base, extras: { projectLabel: 'x'.repeat(65536) } }]) {
    const f = fixture(); assert.throws(() => f.service.execute('sync-context', argument)); assert.equal(f.plans.length, 0)
  }
})

test('context persistence derives pin and group markers from the current native model', () => {
  const f = fixture()
  f.model.states[0] = { id: 1, groupId: 9, metadata: { opaque: true, radius: { tabExtras: { profileId: 'owned' } } } }
  f.model.groups = [{ id: 9, collapsed: false, metadataJson: JSON.stringify({ radius: { group: { id: 'current-group', pinned: true } } }) }]
  const request = { tabId: 1, baseExtras: { profileId: 'owned' }, extras: { profileId: 'owned' } }
  f.service.execute('sync-context', request)
  assert.deepEqual(f.model.states[0].metadata, { opaque: true, radius: { tabExtras: { profileId: 'owned' } },
    electronPersistentTab: { kind: 'group', groupId: 'current-group' } })
  f.service.execute('sync-context', request)
  assert.equal(f.plans.length, 1)
})
