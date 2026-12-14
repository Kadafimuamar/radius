import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

function load(name, dependencies = {}) {
  const exports = {}
  vm.runInNewContext(ts.transpileModule(readFileSync(new URL(`../../src/main/${name}.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, require: name => {
    assert(name in dependencies, `Unexpected dependency ${name}`)
    return dependencies[name]
  }, setTimeout, clearTimeout, AbortController, console })
  return exports
}

function fixture({ nativeAvailable = true, shown = true, answer = 1 } = {}) {
  const calls = { show: [], update: [], hide: [], fallback: [], suppressed: [], saves: 0, focus: 0 }
  let callback
  const parent = { id: 1, isDestroyed: () => false, isVisible: () => true,
    getNativeWindowHandle: () => new Uint8Array(), focus: () => { calls.focus++ },
    prepareBrowserWindowClose: () => assert.fail('Restart must not wait for Space votes') }
  const native = {
    showWorktreeDeleteDialog: (id, handle, payload, reply) => { calls.show.push(JSON.parse(payload)); callback = reply; return shown },
    updateWorktreeDialog: (...args) => { calls.update.push(args); return true },
    hideWorktreeDeleteDialog: id => { calls.hide.push(id); callback?.('dismiss'); return true },
  }
  const module = load('lib/updates/restart-modal', {
    'node:crypto': { randomUUID: () => 'fixture' },
    electron: { BrowserWindow: { getAllWindows: () => [parent], getFocusedWindow: () => parent },
      nativeTheme: { shouldUseDarkColors: true }, dialog: { showMessageBox: async (...args) => {
        calls.fallback.push(args.at(-1)); return { response: answer }
      } } },
    '@main/lib/native/load-native-module': { loadNativeModule: () => nativeAvailable ? native : null },
    '@main/features/profiles/window-manager/profile-space-presentation': { profileSpaceHost: w => w },
    './update-progress-window': { isUpdateProgressWindow: () => false, setUpdateProgressWindowSuppressed: v => calls.suppressed.push(v) },
    './restart-coordinator': load('lib/updates/restart-coordinator'),
  })
  const start = () => module.prepareGlobalRestart(async () => { calls.saves++ }, 'v2')
  const click = decision => callback(JSON.stringify({ decision, revision: module.globalRestart.snapshot().revision }))
  return { ...module, calls, start, click }
}

test('one concise restart warning covers interruptions and restore exceptions without implying tab deletion', async () => {
  const f = fixture()
  const pending = f.start()
  const first = JSON.stringify(f.calls.show[0])
  assert.equal(f.calls.show[0].title, 'Restart Radius to update?')
  assert.equal(f.calls.show[0].detail, 'Restarting will stop running tasks. Your saved workspace will reopen. Unsaved changes may be lost, and private tabs won’t be restored.')
  assert.equal(f.calls.show[0].primaryLabel, 'Restart Radius')
  assert.equal(f.calls.show[0].cancelLabel, 'Cancel')
  assert.equal(f.calls.show[0].defaultAction, 'primary')
  assert.equal(f.calls.show[0].acceptsReturnKey, true)
  assert.equal(await f.start(), false)
  assert.equal(f.calls.show.length, 1)
  f.click('accept')
  assert.equal(await pending, true)
  assert.equal(f.calls.saves, 1)
  assert.equal(f.calls.hide.length, 1)
  assert.equal(f.calls.update.length, 0)
  assert.equal(f.calls.fallback.length, 0)
  assert.equal(JSON.stringify(f.calls.show[0]), first)
  assert.equal(f.calls.suppressed.at(-1), true, 'No replacement progress window during handoff')
  f.globalRestart.dismiss()
})

test('Cancel dismisses the only warning without saving or showing a result modal', async () => {
  const f = fixture()
  const pending = f.start()
  f.click('cancel')
  assert.equal(await pending, false)
  assert.equal(f.calls.saves, 0)
  assert.equal(f.calls.show.length, 1)
  assert.equal(f.calls.hide.length, 1)
  assert.equal(f.calls.update.length, 0)
  assert.equal(f.calls.suppressed.at(-1), false)
})

for (const nativeAvailable of [false, true]) test(`native attach fallback uses the same sole warning (${nativeAvailable})`, async () => {
  const f = fixture({ nativeAvailable, shown: false, answer: 0 })
  assert.equal(await f.start(), true)
  assert.equal(f.calls.fallback.length, 1)
  const warning = f.calls.fallback[0]
  assert.equal(warning.defaultId, 0)
  assert.equal(warning.cancelId, 1)
  const payload = f.restartModalPayload(f.globalRestart.snapshot())
  assert.equal(warning.message, payload.title)
  assert.equal(warning.detail, payload.detail)
  assert.deepEqual(Array.from(warning.buttons), [payload.primaryLabel, payload.cancelLabel])
  assert.equal(f.calls.saves, 1)
  assert.equal(f.calls.update.length, 0)
  f.globalRestart.dismiss()
})

test('force closing bypasses close vetoes and completes for unresponsive Spaces', async () => {
  const { UpdateRestartWindowClose } = load('windows/update-restart-window-close')
  const destroyed = []
  const windows = [1, 2, 3].map(id => ({
    isDestroyed: () => destroyed.includes(id),
    close: () => assert.fail('Ordinary close may hang or show another warning'),
    destroy: () => { destroyed.push(id) },
  }))
  const closer = new UpdateRestartWindowClose(() => windows)
  assert.equal(await closer.closeAll({ force: true }), true)
  assert.deepEqual(destroyed, [3, 2, 1])
})

test('forced teardown includes a window created by a closed callback', async () => {
  const { UpdateRestartWindowClose } = load('windows/update-restart-window-close')
  let destroyed = false, replacementDestroyed = false
  const windows = [{ isDestroyed: () => destroyed, close() {}, destroy() {
    destroyed = true
    windows.push({ isDestroyed: () => replacementDestroyed, close() {}, destroy() { replacementDestroyed = true } })
  } }]
  const closer = new UpdateRestartWindowClose(() => windows)
  assert.equal(await closer.closeAll({ force: true }), true)
  assert.equal(replacementDestroyed, true)
})

test('broken destruction is bounded and releases the close guard for SDK failure recovery', async () => {
  const { UpdateRestartWindowClose } = load('windows/update-restart-window-close')
  let calls = 0
  const closer = new UpdateRestartWindowClose(() => [{ isDestroyed: () => false, close() {}, destroy() { calls++ } }])
  await assert.rejects(closer.closeAll({ force: true }), /kept reopening/)
  assert.equal(calls, 16)
  assert.equal(closer.allClosed(), false)
})
