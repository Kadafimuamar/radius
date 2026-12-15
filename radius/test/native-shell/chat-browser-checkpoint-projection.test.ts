import assert from 'node:assert/strict'
import test from 'node:test'
import { chatBrowserProjectionFromNativeSnapshot } from '../../src/renderer/features/tabs/runtime/renderer-chat-browser-projection'
import { observedTabState } from './fixtures/observed-tab-state'

function snapshot(): BrowserShellElectronWebContentsCurrentWindowSnapshot {
  return {
    revision: 8, layoutRevision: 4, ids: [52, 51], activeTabId: 52,
    membershipComplete: true, handles: [], groups: [], validation: { valid: true, issues: [] },
    states: [observedTabState({ id: 51, title: 'Page one', highlighted: true }),
      observedTabState({ id: 52, title: 'Native title', highlighted: true, url: 'https://example.test/current',
        metadata: { radius: { tab: { titleOverride: 'User title' } } } })],
    layout: { activeSlotId: 'native-split', focusedCellId: 'pane-52', slots: [{ id: 'native-split',
      root: { kind: 'split', id: 'native-node', axis: 'horizontal', children: [
        { kind: 'leaf', id: 'pane-51', tabId: 51 }, { kind: 'leaf', id: 'pane-52', tabId: 52 },
      ] } }] },
  }
}

test('checkpoint browser projection copies native order, singular selection and focused split context', () => {
  const native = snapshot(), before = JSON.stringify(native)
  const state = chatBrowserProjectionFromNativeSnapshot(native)
  assert.deepEqual(state.browserTabs.map(tab => tab.tabId), [52, 51])
  assert.deepEqual(state.browserTabs.map(tab => tab.active), [true, false])
  assert.equal(state.browserTabs[0].title, 'User title')
  assert.equal(state.browserTabs[0].url, 'https://example.test/current')
  assert.equal(state.activeBrowserTabId, 52)
  assert.deepEqual(state.activeBrowserViewContext, { id: 'tab-slot:native-split', slotId: 'native-split',
    focusedBrowserTabId: 52, visibleBrowserTabIds: [51, 52] })
  assert.equal(JSON.stringify(native), before)
})

test('empty native windows restore an empty browser projection, never checkpoint selection', () => {
  const state = chatBrowserProjectionFromNativeSnapshot({ ...snapshot(), ids: [], states: [], activeTabId: null,
    layout: { slots: [], activeSlotId: null, focusedCellId: null } })
  assert.deepEqual(state, { browserTabs: [], activeBrowserTabId: null, activeBrowserViewContext: null })
})

test('incomplete native membership or observations cannot authorize a cold browser projection', () => {
  assert.throws(() => chatBrowserProjectionFromNativeSnapshot({ ...snapshot(), membershipComplete: false }), /complete native membership/)
  assert.throws(() => chatBrowserProjectionFromNativeSnapshot({ ...snapshot(), states: [] }), /complete native tab observations/)
})

test('a 500-tab cold projection visits each native observation once and performs no handle calls', () => {
  let visits = 0
  const states = Array.from({ length: 500 }, (_, index) => observedTabState({ id: index + 1 }))
  for (const state of states) {
    const id = state.id
    Object.defineProperty(state, 'id', { get() { visits++; return id } })
  }
  const native = { ...snapshot(), ids: states.map((_, index) => index + 1), states, activeTabId: 500,
    layout: { slots: [], activeSlotId: null, focusedCellId: null } }
  Object.defineProperty(native, 'handles', { get() { assert.fail('Cold projection must not adopt native handles') } })
  const result = chatBrowserProjectionFromNativeSnapshot(native)
  assert.equal(visits, 500)
  assert.equal(result.browserTabs.length, 500)
  assert.equal(result.browserTabs[499].active, true)
})
