/* eslint-disable @typescript-eslint/no-require-imports -- Owned Electron runtime fixture. */
/* global require, process, console */
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { ProfileSpacesController, StableProfileSpacePresentation, BrowserSurfaceRegistry } = require('./space-preparation-runtime.cjs')

if (!process.env.PERF_PROFILE || !process.env.PERF_OUTPUT) throw new Error('Owned profile and output are required')
app.setPath('userData', process.env.PERF_PROFILE)
app.on('window-all-closed', event => event.preventDefault())

app.whenReady().then(async () => {
  app.dock?.hide()
  const windows = [], loads = new Map(), ids = new Map(), chrome = [], selected = [], focus = []
  const registry = new BrowserSurfaceRegistry()
  let rejectChrome = false, veto = false
  let recovered, rejectRecovery
  const create = id => {
    const window = new BrowserWindow({ show: false, width: 640, height: 480 })
    windows.push(window); ids.set(window.id, id)
    loads.set(window.id, window.loadURL(`data:text/html,<textarea id="draft">draft-${id}</textarea>`))
    return window
  }
  const host = create('physical'), initial = create('a')
  const stable = new StableProfileSpacePresentation({
    present: (from, to) => { if (rejectChrome) return false; chrome.push([ids.get(from.id), ids.get(to.id)]); return true },
    focus: window => focus.push(window.id),
  }, {
    cancelSwitches: window => controller.cancelPending(window.id),
    ready: window => loads.get(window.id),
    requestClose: async window => {
      if (veto) return false
      window.destroy()
      const closed = stable.closed(window.id)
      controller.forget(window.id, { activeWindow: closed?.active, preserveSurface: closed?.preserveSurface })
      return true
    },
    hide: () => {}, show: () => {}, selected: (window, persistSelection) => {
      controller.activate(window, { persistSelection })
      recovered?.(window)
    }, rehost: () => {},
    reportError: error => { if (rejectRecovery) rejectRecovery(error); else throw error },
  }, registry)
  stable.createSurface(host, initial)
  const controller = new ProfileSpacesController({
    spaceId: window => ids.get(window.id), hasSpace: id => ['a', 'b', 'c'].includes(id),
    create: (id, source) => { const target = create(id); stable.attach(source, target); return target },
    ready: window => loads.get(window.id),
    preparePresentation: (from, to) => stable.prepare(from, to),
    present: async (from, to) => stable.present(from, to),
    selected: id => selected.push(id),
  }, registry)
  try {
    await Promise.all(loads.values())
    let current = initial
    const documents = new Map()
    for (let i = 0; i < 36; i++) {
      const id = ['b', 'c', 'a'][i % 3]
      current = (await controller.switchTo(current, id)).window
      assert.equal(stable.active(host), current)
      assert.equal(controller.activeWindowFor(initial), current)
      assert.equal(current.getBrowserViewportPresentation().active, true)
      assert.equal(focus.at(-1), current.id)
      const state = await current.webContents.executeJavaScript('({origin:performance.timeOrigin,draft:document.querySelector("textarea").value})')
      if (documents.has(id)) assert.deepEqual(state, documents.get(id), 'A warm switch must preserve the document and draft')
      else documents.set(id, state)
      assert.equal(host.isVisible(), false)
      assert(windows.every(window => !window.isVisible()), 'Fixture never exposes a physical window')
    }
    assert.equal(documents.size, 3)
    assert.equal(chrome.length, 36)
    assert.equal(selected.length, 36)
    const original = current
    rejectChrome = true
    await assert.rejects(controller.switchTo(original, 'b'), /Native chrome rejected/)
    assert.equal(stable.active(host), original)
    assert.equal(original.getBrowserViewportPresentation().active, true)
    assert.equal(chrome.length, 36)
    rejectChrome = false
    veto = true
    assert.equal(await stable.closeMember(original), false)
    assert.equal(stable.active(host), original)
    assert.equal(original.getBrowserViewportPresentation().active, true)
    assert.equal(original.isDestroyed(), false)
    veto = false
    assert.equal(await stable.closeMember(original), true)
    assert.equal(original.isDestroyed(), true)
    assert.equal(stable.active(host).getBrowserViewportPresentation().active, true)
    const unexpectedlyClosed = stable.active(host)
    const recovery = new Promise((resolve, reject) => { recovered = resolve; rejectRecovery = reject })
    unexpectedlyClosed.destroy()
    const closed = stable.closed(unexpectedlyClosed.id)
    controller.forget(unexpectedlyClosed.id, { activeWindow: closed?.active, preserveSurface: closed?.preserveSurface })
    const survivor = await recovery
    assert.equal(stable.active(host), survivor)
    assert.equal(controller.activeWindowFor(survivor), survivor)
    assert.equal(survivor.getBrowserViewportPresentation().active, true)
    assert.equal(focus.at(-1), survivor.id)
    const retained = await survivor.webContents.executeJavaScript('({origin:performance.timeOrigin,draft:document.querySelector("textarea").value})')
    assert.deepEqual(retained, documents.get(ids.get(survivor.id)))
    const result = { passed: true, warmSwitches: 36, distinctRetainedDocuments: documents.size,
      rollbackPassed: true, closeVetoPassed: true, replacementPassed: true, unexpectedClosureRecoveryPassed: true, versions: process.versions,
      scope: 'Production controller and stable presentation with real Electron windows, hidden only, test chrome/focus callbacks; not full AppKit, cold restoration, typing or physical-frame evidence.' }
    writeFileSync(join(process.env.PERF_OUTPUT, 'space-preparation-consumer.json'), JSON.stringify(result, null, 2))
    console.log('SPACE_PREPARATION_CONSUMER passed', JSON.stringify(result))
  } finally {
    for (const window of windows.reverse()) if (!window.isDestroyed()) window.destroy()
  }
  app.exit(0)
}).catch(error => { console.error(error); app.exit(1) })
