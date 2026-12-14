import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { resolveNativeCloseShortcut } from '../../src/main/browser-runtime/close-tab-shortcut'
import { createNativeUndoServiceLoader } from '../../src/main/features/tabs/native-undo-service-loader'
import type { BrowserWindowModel } from '../../src/shared/browser-runtime/window-session'

function model(ids: number[], activeTabId: number, pins = [activeTabId]): BrowserWindowModel {
  return { revision: 7, layoutRevision: 4, ids, activeTabId, groups: [],
    states: ids.map(id => ({ id, pinned: pins.includes(id) })),
    layout: { activeSlotId: String(activeTabId), focusedCellId: String(activeTabId),
      slots: ids.map(id => ({ id: String(id), root: { kind: 'leaf', id: String(id), tabId: id } })) } }
}
const neverRead = (): never => { throw Error('Ordinary close must not read the full model') }

test('ordinary close follows native selection at any tab count without reading the projection', () => {
  for (const count of [1, 30, 40, 70, 200, 500]) {
    let reads = 0
    const command = resolveNativeCloseShortcut({ getActiveBrowserTabId: () => count,
      getBrowserTab: id => { reads++; return { id, pinned: false } } }, neverRead)
    assert.deepEqual(command, { type: 'close', tabId: count })
    assert.equal(reads, 1)
  }
})

test('twenty closes capture twenty native successors before storage or observer delivery', async () => {
  let active = 21
  const targets: number[] = [], finish: Array<() => void> = []
  const loader = createNativeUndoServiceLoader(async () => ({
    close: id => {
      assert.equal(id, active); targets.push(id); active--
      return new Promise(resolve => finish.push(() => resolve({ closed: true })))
    }, closeTabs: async () => { throw Error('unexpected batch') }, execute: async () => {}, dispose: () => {},
  }))
  await loader.load()
  const window = { getActiveBrowserTabId: () => active, getBrowserTab: (id: number) => ({ id, pinned: false }) }
  const replies = Array.from({ length: 20 }, () => {
    const command = resolveNativeCloseShortcut(window, neverRead)
    assert(command?.type === 'close')
    return loader.close(command.tabId, () => true)
  })
  assert.equal(active, 1)
  assert.deepEqual(targets, Array.from({ length: 20 }, (_, index) => 21 - index))
  finish.forEach(resolve => resolve())
  assert((await Promise.all(replies)).every(receipt => receipt.closed))
})

test('empty, removed and invalid native identities never fall back to a cached selection', () => {
  assert.equal(resolveNativeCloseShortcut({ getActiveBrowserTabId: () => null,
    getBrowserTab: neverRead }, neverRead), null)
  assert.equal(resolveNativeCloseShortcut({ getActiveBrowserTabId: () => 1,
    getBrowserTab: () => null }, neverRead), null)
  assert.throws(() => resolveNativeCloseShortcut({ getActiveBrowserTabId: () => -1,
    getBrowserTab: neverRead }, neverRead), /identity/)
  assert.throws(() => resolveNativeCloseShortcut({ getActiveBrowserTabId: () => 1,
    getBrowserTab: () => ({ id: 2, pinned: false }) }, neverRead), /context/)
})

test('pinned shortcut uses one fresh native model and fences its neighbor selection', () => {
  let reads = 0
  assert.deepEqual(resolveNativeCloseShortcut({ getActiveBrowserTabId: () => 1,
    getBrowserTab: id => ({ id, pinned: true }) }, () => { reads++; return model([1, 2, 3], 1) }),
  { type: 'select', target: { kind: 'tab', tabId: 2 }, expectedRevision: 7 })
  assert.equal(reads, 1)
})

test('last pinned tab stays selected, and a pinned split leaf closes normally', () => {
  const window = { getActiveBrowserTabId: () => 1, getBrowserTab: (id: number) => ({ id, pinned: true }) }
  assert.equal(resolveNativeCloseShortcut(window, () => model([1], 1)), null)
  const split = model([1, 2], 1)
  split.layout.slots = [{ id: 'split', root: { kind: 'split', id: 'split', axis: 'horizontal',
    children: [{ kind: 'leaf', id: '1', tabId: 1 }, { kind: 'leaf', id: '2', tabId: 2 }] } }]
  assert.deepEqual(resolveNativeCloseShortcut(window, () => split), { type: 'close', tabId: 1 })
})

test('pinned synchronization never retargets a removed or concurrently changed active tab', () => {
  const window = { getActiveBrowserTabId: () => 1, getBrowserTab: (id: number) => ({ id, pinned: true }) }
  assert.equal(resolveNativeCloseShortcut(window, () => model([2], 2)), null)
  assert.equal(resolveNativeCloseShortcut(window, () => model([2], 1)), null)
  assert.deepEqual(resolveNativeCloseShortcut(window, () => model([1, 2], 1, [])), { type: 'close', tabId: 1 })
})

test('main shortcut calls native resolver, not the delayed observation snapshot', () => {
  const source = readFileSync(new URL('../../src/main/index.ts', import.meta.url), 'utf8')
  const start = source.indexOf("'tabs.close': (options) => {")
  assert(start > 0)
  const handler = source.slice(start, source.indexOf("'tabs.reopen-closed':", start))
  assert(handler.includes('resolveNativeCloseShortcut(window, () => runtime.session.synchronize().model)'))
  assert(!handler.includes('getSnapshot()'))
})
