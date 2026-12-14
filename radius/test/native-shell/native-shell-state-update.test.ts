import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { nativeShellStateDelta, writeNativeShellState } from '../../src/main/features/native-shell/native-shell-state-update'
import { sanitizeNativeBrowserShellState } from '../../src/shared/native-shell/sanitize'

const schema = JSON.parse(readFileSync(new URL('../../src/shared/native-shell/protocol-schema.json', import.meta.url), 'utf8'))
const fixture = () => sanitizeNativeBrowserShellState(structuredClone(schema.stateFixture))

test('selection sends only changed rows, not background titles or icons', () => {
  const previous = fixture()
  previous.tabs = Array.from({ length: 500 }, (_, index) => ({
    ...previous.tabs[0], tabId: index + 1, active: index === 0,
    title: 'Background '.repeat(50) + index, favicons: ['data:image/png;base64,' + 'A'.repeat(4000)],
  }))
  previous.activeTabId = 1
  const next = { ...previous, revision: previous.revision + 1, activeTabId: 2,
    tabs: previous.tabs.map(tab => tab.tabId <= 2 ? { ...tab, active: tab.tabId === 2 } : tab) }
  const delta = nativeShellStateDelta(previous, next)!
  assert.deepEqual(delta.fields, { revision: next.revision, activeTabId: 2 })
  assert.deepEqual(delta.tabs.map(row => row.index), [0, 1])
  assert.equal(delta.order, undefined)
  assert.ok(JSON.stringify(delta).length < JSON.stringify(next).length / 100)
  assert.equal(previous.tabs[0].active, true)
})

test('insert, remove and reorder transmit order and only new or changed rows', () => {
  const previous = fixture()
  previous.tabs = [1, 2, 3].map(tabId => ({ ...previous.tabs[0], tabId }))
  const next = { ...previous, revision: previous.revision + 1,
    tabs: [previous.tabs[2], { ...previous.tabs[0], tabId: 4 }, previous.tabs[0]] }
  const delta = nativeShellStateDelta(previous, next)!
  assert.deepEqual(delta.order, [3, 4, 1])
  assert.deepEqual(delta.tabs, [{ index: 1, tab: next.tabs[1] }])
  assert.deepEqual(nativeShellStateDelta(next, { ...next, revision: next.revision + 1, tabs: [] })?.order, [])
})

test('absent optional fields explicitly reset to decoder defaults', () => {
  const previous = { ...fixture(), chatTextColor: '#123456', privateWindow: true }
  const next = { ...previous, revision: previous.revision + 1 }
  delete next.chatTextColor
  delete next.privateWindow
  assert.deepEqual(nativeShellStateDelta(previous, next)?.fields,
    { revision: next.revision, chatTextColor: null, privateWindow: null })
})

test('foreign identities, non-advancing revisions and unknown fields require a full snapshot', () => {
  const previous = fixture()
  const next = { ...previous, revision: previous.revision + 1 }
  for (const invalid of [
    { ...next, shellId: 'other' }, { ...next, revision: previous.revision },
    { ...next, nativeRevision: previous.nativeRevision - 1 },
    { ...next, nativeLayoutRevision: previous.nativeLayoutRevision - 1 },
    { ...next, futureField: true },
  ]) assert.equal(nativeShellStateDelta(previous, invalid), null)
})

test('failed delta recovers once, and failed recovery remains failed', () => {
  const previous = fixture(), next = { ...previous, revision: previous.revision + 1 }
  const writes: unknown[] = []
  const write = (json: string) => { writes.push(JSON.parse(json)); return writes.length === 2 }
  assert.equal(writeNativeShellState(write, next, previous), true)
  assert.equal((writes[0] as { updateType: string }).updateType, 'tab-delta-v1')
  assert.deepEqual(writes[1], JSON.parse(JSON.stringify(next)))
  let calls = 0
  assert.equal(writeNativeShellState(() => { calls++; return false }, next, previous), false)
  assert.equal(calls, 2)
})

test('successful delta has one write; initial state and same-revision registry refresh use full state', () => {
  const previous = fixture(), next = { ...previous, revision: previous.revision + 1 }
  const writes: Record<string, unknown>[] = []
  const write = (json: string) => { writes.push(JSON.parse(json)); return true }
  assert.equal(writeNativeShellState(write, next, previous), true)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].updateType, 'tab-delta-v1')
  writeNativeShellState(write, next)
  writeNativeShellState(write, previous, previous)
  assert.equal(writes[1].updateType, undefined)
  assert.equal(writes[2].updateType, undefined)
})
