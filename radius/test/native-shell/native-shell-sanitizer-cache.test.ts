import assert from 'node:assert/strict'
import test from 'node:test'
import { freezeAppKitProjection } from '../../src/shared/browser-runtime/appkit-projection'
import { NativeBrowserShellStateSanitizer, sanitizeNativeBrowserShellState } from '../../src/shared/native-shell/sanitize'
import { nativeShellStateDelta } from '../../src/main/features/native-shell/native-shell-state-update'

const row = (tabId: number) => freezeAppKitProjection({
  tabId, title: `Tab ${tabId}`, url: 'https://example.test/', active: tabId === 1,
  pinned: false, loading: false, canGoBack: false, canGoForward: false, audible: false, muted: false,
  favicons: ['data:image/png;base64,AAAA'],
  chatIndicators: { worktree: false, pullRequest: null, pullRequestCount: 0, tooltip: '' },
})

test('a 500-row selection reuses 498 sanitized rows and preserves the canonical delta', () => {
  const sanitizer = new NativeBrowserShellStateSanitizer()
  const tabs = Array.from({ length: 500 }, (_, i) => row(i + 1))
  const previousInput = { shellId: 'memo', revision: 1, tabs, activeTabId: 1 }
  const previous = sanitizer.sanitize(previousInput)
  const nextInput = { ...previousInput, revision: 2, activeTabId: 2,
    tabs: tabs.map(tab => tab.tabId <= 2 ? freezeAppKitProjection({ ...tab, active: tab.tabId === 2 }) : tab) }
  const next = sanitizer.sanitize(nextInput)
  assert.deepEqual(next, sanitizeNativeBrowserShellState(nextInput))
  assert.equal(next.tabs.filter((tab, index) => tab === previous.tabs[index]).length, 498)
  assert.deepEqual(nativeShellStateDelta(previous, next)?.tabs.map(change => change.index), [0, 1])
  assert.throws(() => { next.tabs[2].title = 'corrupt' }, TypeError)
  assert.throws(() => { next.tabs[2].favicons.push('corrupt') }, TypeError)
  assert.throws(() => { next.tabs[2].chatIndicators!.tooltip = 'corrupt' }, TypeError)
})

test('mutable input and shallow-frozen child data are never cached', () => {
  const sanitizer = new NativeBrowserShellStateSanitizer()
  const mutable = { ...row(1) }
  const icons = ['first'], indicators = { ...row(1).chatIndicators }
  const shallow = Object.freeze({ ...row(2), favicons: icons, chatIndicators: indicators })
  const first = sanitizer.sanitize({ tabs: [mutable, shallow] })
  mutable.title = 'new title'; icons[0] = 'second'; indicators.tooltip = 'changed'
  const second = sanitizer.sanitize({ tabs: [mutable, shallow] })
  assert.equal(second.tabs[0].title, 'new title')
  assert.equal(second.tabs[1].favicons[0], 'second')
  assert.equal(second.tabs[1].chatIndicators?.tooltip, 'changed')
  assert.notEqual(first.tabs[0], second.tabs[0])
  assert.notEqual(first.tabs[1], second.tabs[1])
})

test('frozen accessors, custom prototypes and coercible values are not immutable data', () => {
  const sanitizer = new NativeBrowserShellStateSanitizer()
  let title = 'before'
  const getter = Object.freeze({ ...row(1), get title() { return title } })
  const inherited = Object.freeze(Object.assign(Object.create({ get title() { return title } }), { tabId: 2 }))
  const coercible = Object.freeze({ ...row(3), title: Object.freeze({ toString: () => title }) })
  const symbolic = Object.freeze({ ...row(4), title: Object.freeze({ [Symbol.toPrimitive]: () => title }) })
  const input = { tabs: [getter, inherited, coercible, symbolic] }
  const first = sanitizer.sanitize(input)
  title = 'after'
  const second = sanitizer.sanitize(input)
  assert.deepEqual(second.tabs.map(tab => tab.title), ['after', 'after', 'after', 'after'])
  assert.ok(first.tabs.every((tab, i) => tab !== second.tabs[i]))
})

test('cached row activity never overrides the current authoritative selection', () => {
  const sanitizer = new NativeBrowserShellStateSanitizer()
  const tabs = [row(1), row(2), row(3)]
  const previous = sanitizer.sanitize({ tabs, activeTabId: 1 })
  const next = sanitizer.sanitize({ tabs, activeTabId: 2 })
  assert.deepEqual(previous.tabs.map(tab => tab.active), [true, false, false])
  assert.deepEqual(next.tabs.map(tab => tab.active), [false, true, false])
  assert.equal(previous.tabs[2], next.tabs[2])
  assert.ok(next.tabs.every(Object.isFrozen))
  const cleared = sanitizer.sanitize({ tabs, activeTabId: 99 })
  assert.equal(cleared.activeTabId, null)
  assert.ok(cleared.tabs.every(tab => !tab.active))
})

test('duplicate membership, truncation, invalid IDs and shell isolation are still checked', () => {
  const sanitizer = new NativeBrowserShellStateSanitizer()
  const one = row(1), two = row(2)
  const a = sanitizer.sanitize({ shellId: 'a', tabs: [one, two] })
  const input = { shellId: 'b', tabs: [two, two, { ...one, tabId: -1 }, one], activeTabId: 3 }
  const b = sanitizer.sanitize(input)
  assert.deepEqual(b, sanitizeNativeBrowserShellState(input))
  assert.deepEqual(b.tabs.map(tab => tab.tabId), [2, 1])
  assert.equal(b.activeTabId, null)
  assert.equal(b.tabs[0], a.tabs[1])
  assert.equal(sanitizer.sanitize({ tabs: Array.from({ length: 501 }, (_, i) => row(i + 1)) }).tabs.length, 500)
  // The default entry point retains the prior fresh/mutable return contract.
  const fresh = sanitizeNativeBrowserShellState({ tabs: [one] })
  fresh.tabs[0].title = 'allowed'
  assert.equal(sanitizer.sanitize({ tabs: [one] }).tabs[0].title, 'Tab 1')
})
