import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { acceptanceWindowBounds, showAcceptanceWindow } from '../../scripts/apps-acceptance-window.mjs'

const display = { x: 3440, y: 0, width: 1920, height: 1080 }
const bounds = acceptanceWindowBounds(display)
function fixture(split = true) {
  const changes: string[] = []
  class Window {
    visible = false; focused = false; focusable = true; destroyed = false
    bounds = { x: 0, y: 0, width: 1280, height: 840 }
    presentation = { ownerWindowId: 1, hostWindowId: split ? 2 : 1, activeSourceWindowId: 1,
      active: true, mainRendererHosted: split, mainRendererInHost: split }
    constructor(readonly id: number) {}
    isDestroyed() { return this.destroyed }
    isVisible() { return this.visible }
    isFocused() { return this.focused }
    isFocusable() { return this.focusable }
    getBrowserViewportPresentation() { return { ...this.presentation } }
    setFocusable(value: boolean) { changes.push(`focusable:${this.id}`); this.focusable = value }
    setBounds(value: typeof this.bounds) { changes.push(`bounds:${this.id}`); this.bounds = { ...value } }
    getBounds() { return { ...this.bounds } }
    showInactive() { changes.push(`show:${this.id}`); this.visible = true }
  }
  const owner = new Window(1), host = split ? new Window(2) : owner
  const windows = new Map([[owner.id, owner], [host.id, host]])
  const BrowserWindow = { fromId: (id: number) => windows.get(id), getAllWindows: () => [...windows.values()] }
  return { owner, host, windows, BrowserWindow, changes }
}

for (const split of [true, false]) test(`acceptance prepares the exact native presentation host (separate=${split})`, () => {
  const f = fixture(split)
  // Exercise the actual serialization path, not a closure with hidden imports.
  const show = runInNewContext(`(${showAcceptanceWindow.toString()})`)
  const result = show(f.BrowserWindow, f.owner.id, bounds, display)
  assert.deepEqual(f.changes, [`focusable:${f.host.id}`, `bounds:${f.host.id}`, `show:${f.host.id}`])
  assert.equal(result.hostWindowId, f.host.id)
  assert.deepEqual(result.bounds, bounds)
  assert.equal(result.visible, true); assert.equal(result.focused, false)
  assert.equal(f.owner.visible, !split)
})

for (const invalid of ['inactive', 'wrong-owner', 'wrong-selection', 'missing-host', 'destroyed-host', 'viewport-only', 'detached-renderer', 'missing-api', 'already-visible'] as const) {
  test(`acceptance refuses ${invalid} before moving or showing any window`, () => {
    const f = fixture()
    if (invalid === 'inactive') f.owner.presentation.active = false
    if (invalid === 'wrong-owner') f.owner.presentation.ownerWindowId = 9
    if (invalid === 'wrong-selection') f.owner.presentation.activeSourceWindowId = 9
    if (invalid === 'missing-host') f.windows.delete(f.host.id)
    if (invalid === 'destroyed-host') f.host.destroyed = true
    if (invalid === 'viewport-only') f.owner.presentation.mainRendererHosted = false
    if (invalid === 'detached-renderer') f.owner.presentation.mainRendererInHost = false
    if (invalid === 'missing-api') Object.defineProperty(f.owner, 'getBrowserViewportPresentation', { value: undefined })
    if (invalid === 'already-visible') f.host.visible = true
    assert.throws(() => showAcceptanceWindow(f.BrowserWindow, f.owner.id, bounds, display))
    assert.deepEqual(f.changes, [])
  })
}

test('acceptance refuses invalid or out-of-display bounds before mutation', () => {
  for (const wrong of [{ ...bounds, x: 0 }, { ...bounds, width: Infinity }, { ...bounds, y: -1 }]) {
    const f = fixture()
    assert.throws(() => showAcceptanceWindow(f.BrowserWindow, 1, wrong, display))
    assert.deepEqual(f.changes, [])
  }
  assert.throws(() => acceptanceWindowBounds({ ...display, width: 800 }))
})

test('rejected native bounds never order the host onscreen', () => {
  const f = fixture()
  f.host.getBounds = () => ({ ...bounds, x: 0 })
  assert.throws(() => showAcceptanceWindow(f.BrowserWindow, 1, bounds, display), /bounds rejected/)
  assert.equal(f.host.visible, false)
  assert.ok(!f.changes.some(change => change.startsWith('show:')))
})
