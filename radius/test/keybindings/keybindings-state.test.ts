import assert from 'node:assert/strict'
import test from 'node:test'
import { getShortcut, normalizeAcceleratorForCompare, type BrowserKeybindingsSnapshot, type BrowserShortcutSnapshotEntry } from '../../src/shared/shortcuts/contracts.ts'

const timeout = { success: false, errorCode: 'HOST_NOT_READY', error: 'Corona host did not become ready before the deadline' }
let instance = 0

function snapshot(accelerator = 'F8'): BrowserKeybindingsSnapshot {
  return {
    version: 1,
    platform: 'darwin',
    commands: [{
      ...getShortcut('chat.model-picker')!,
      accelerator,
      display: accelerator,
      normalizedAccelerator: accelerator,
      normalizedAlternateAccelerators: [],
    }],
  } as BrowserKeybindingsSnapshot
}

async function fixture() {
  const store = await import(`../../src/renderer/lib/shortcuts/keybindings-state.ts?case=${instance++}`)
  const previous = globalThis.window
  let onUpdate: (value: unknown) => void = () => {}
  let resolveInitial!: (value: unknown) => void
  let rejectInitial!: (reason: unknown) => void
  const initial = new Promise((resolve, reject) => { resolveInitial = resolve; rejectInitial = reject })
  Object.assign(globalThis, { window: { browserShell: {
    getKeybindingsSnapshot: () => initial,
    onKeybindingsUpdated: (callback: typeof onUpdate) => { onUpdate = callback; return () => {} },
  } } })
  let notifications = 0
  const unsubscribe = store.subscribeKeybindings(() => { notifications++ })
  return {
    store,
    update: (value: unknown) => onUpdate(value),
    resolveInitial,
    rejectInitial,
    notifications: () => notifications,
    dispose: () => { unsubscribe(); Object.assign(globalThis, { window: previous }) },
  }
}

test('keybinding initialization rejects malformed responses and keeps default shortcuts usable', async () => {
  const invalidValues = [timeout, null, {}, [], { version: 1, platform: 'darwin', commands: {} },
    { ...snapshot(), version: 2 }, { ...snapshot(), commands: [null] },
    { ...snapshot(), commands: [{ ...snapshot().commands[0], normalizedAlternateAccelerators: null }] }]
  for (const value of invalidValues) {
    const f = await fixture()
    try {
      f.resolveInitial(value)
      await Promise.resolve()
      assert.equal(f.store.getKeybindingsSnapshot(), null)
      assert.equal(f.notifications(), 0)
      assert.equal(f.store.getShortcutEntry('chat.model-picker'), null)
      assert.equal(f.store.findWebsiteShortcutEntry('F8'), null)
      assert.ok(f.store.getShortcutDisplay('chat.model-picker'))
    } finally { f.dispose() }
  }
})

test('an invalid subscription event does not supersede a pending valid initial snapshot', async () => {
  const f = await fixture()
  try {
    f.update(timeout)
    const valid = snapshot()
    f.resolveInitial(valid)
    await Promise.resolve()
    assert.equal(f.store.getKeybindingsSnapshot(), valid)
    assert.equal(f.notifications(), 1)
  } finally { f.dispose() }
})

test('keybinding errors retain the last valid overrides and later valid updates still apply', async () => {
  const f = await fixture()
  try {
    const valid = snapshot()
    f.update(valid)
    f.resolveInitial(snapshot('F7'))
    await Promise.resolve()
    assert.equal(f.store.getKeybindingsSnapshot(), valid, 'initial read cannot overwrite a newer event')
    for (const invalid of [timeout, undefined, { ...valid, commands: [false] }]) f.update(invalid)
    assert.equal(f.store.getKeybindingsSnapshot(), valid)
    assert.equal(f.store.getShortcutDisplay('chat.model-picker'), 'F8')
    assert.equal(f.notifications(), 1)
    f.update(snapshot('F9'))
    assert.equal(f.store.getShortcutDisplay('chat.model-picker'), 'F9')
    assert.equal(f.notifications(), 2)
  } finally { f.dispose() }
})

test('a rejected initial read can recover through the live subscription', async () => {
  const f = await fixture()
  try {
    f.rejectInitial(new Error('host unavailable'))
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(f.store.getKeybindingsSnapshot(), null)
    f.update(snapshot())
    assert.equal(f.store.getShortcutDisplay('chat.model-picker'), 'F8')
  } finally { f.dispose() }
})

test('website-first Find uses one native menu fallback for Mac Command keys', async () => {
  const f = await fixture()
  try {
    for (const id of ['page.find', 'page.find-next', 'page.find-prev'] as const) {
      const shortcut = getShortcut(id)!
      const entry = {
        ...shortcut,
        conflictPolicy: 'website-first',
        display: shortcut.accelerator,
        normalizedAccelerator: normalizeAcceleratorForCompare(shortcut.accelerator, 'darwin'),
        normalizedAlternateAccelerators: [],
      } as unknown as BrowserShortcutSnapshotEntry
      f.update({ version: 1, platform: 'darwin', commands: [entry] })
      assert.equal(f.store.findWebsiteShortcutEntry(shortcut.accelerator!), null,
        `${id} must not run from both the main-frame preload and the native menu`)
      assert.equal(f.store.getShortcutEntry(id), entry, 'display/registry registration remains available')

      for (const policy of ['radius-first', 'prompt-after-website'] as const) {
        const overridden = { ...entry, conflictPolicy: policy }
        f.update({ version: 1, platform: 'darwin', commands: [overridden] })
        assert.equal(f.store.findWebsiteShortcutEntry(shortcut.accelerator!, true), overridden)
        assert.equal(f.store.findWebsiteShortcutEntry(shortcut.accelerator!, false),
          policy === 'radius-first' ? overridden : null)
      }
      const alternate = { ...entry, normalizedAlternateAccelerators: [normalizeAcceleratorForCompare('Command+Alt+F', 'darwin')!] }
      f.update({ version: 1, platform: 'darwin', commands: [alternate] })
      assert.equal(f.store.findWebsiteShortcutEntry('Command+Alt+F'), alternate)

      const remapped = { ...entry, accelerator: 'F8', normalizedAccelerator: 'f8' }
      f.update({ version: 1, platform: 'darwin', commands: [remapped] })
      assert.equal(f.store.findWebsiteShortcutEntry('F8'), remapped)

      for (const platform of ['win32', 'linux'] as const) {
        const other = { ...entry, normalizedAccelerator: normalizeAcceleratorForCompare(shortcut.accelerator, platform) }
        f.update({ version: 1, platform, commands: [other] })
        assert.equal(f.store.findWebsiteShortcutEntry(shortcut.accelerator!), other)
      }
    }
  } finally { f.dispose() }
})
