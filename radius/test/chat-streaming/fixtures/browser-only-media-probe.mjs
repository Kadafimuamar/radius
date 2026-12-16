import assert from 'node:assert/strict'
import { log } from 'node:console'
import { createCombinedBrowserLoad } from './packaged-combined-load-probe.mjs'

/** Diagnostic subtraction control, not the complete heavy-multitasker profile. */
export async function runBrowserOnlyPhases(load, beforeObservation, afterInterleave) {
  await load.prepare()
  await beforeObservation()
  // interleave uses an absolute 2-second schedule: iterations 0..32 span 64s.
  for (let iteration = 0; iteration <= 32; iteration++) {
    await load.interleave(iteration)
    await afterInterleave(iteration)
  }
  await load.verify()
}

export async function exerciseBrowserOnlyMedia(options) {
  const { evaluate, until, report, save, collectNativeSample } = options
  const result = report.browserOnlyMedia = { passed: false, cycles: [],
    scope: 'Browser-only subtraction control: seven Spaces, 70 total materialized tabs, seven unsaved documents, 4-MiB native download, same synthetic WebRTC/PiP, no seeded conversations or replay streams. Not full multitasker, combined, memory lifecycle or physical audio/frame acceptance.' }
  const main = body => evaluate(`(async()=>{const {e,w}=globalThis.__memoryFixture;${body}})()`)
  const load = createCombinedBrowserLoad(options)
  let failure
  try {
    await until('native product host mounted', () => main(`return await w.webContents.executeJavaScript('Boolean(document.querySelector("[data-native-browser-content-host]")&&window.__browserShellBenchmark)');`))
    assert.equal(await main('return w.getBrowserTabs().length;'), 1, 'No seeded chat workload in this control')
    await runBrowserOnlyPhases(load, async () => {
      const browser = report.combinedBrowser, source = browser.spaces[0]
      const document = browser.documents.find(d => d.windowId === source.windowId)
      assert(document, 'Keep an edited document selected instead of the media source')
      await main(`return w.webContents.executeJavaScript('window.__browserShellBenchmark.focusTab(${document.tabId},{settleMs:0,forceFocus:true})');`)
      result.cardinality = await main(`const ids=${JSON.stringify(browser.spaces.map(s => s.windowId))};const tabs=ids.flatMap(id=>e.BrowserWindow.fromId(id).getBrowserTabs());
        return {total:tabs.length,materialized:tabs.filter(t=>t.materialized).length,websites:tabs.filter(t=>t.url.startsWith('http://127.0.0.1:')).length};`)
      assert.deepEqual(result.cardinality, { total: 70, materialized: 70, websites: 64 })
      result.mediaPageId = browser.mediaSamples.length && await main(`return w.getBrowserTabs().find(t=>t.url.endsWith('combined?media')).webContents.id;`)
      assert(result.mediaPageId > 0)
      assert.equal(await main(`return e.webContents.fromId(${result.mediaPageId}).executeJavaScript('document.visibilityState');`), 'hidden')
      result.mediaVisibility = 'hidden'
      log('browser-only: prepared; hidden media with 70 tabs'); save()
    }, async iteration => {
      const state = await main(`return e.webContents.fromId(${result.mediaPageId}).getBrowserResourceState();`)
      assert(!state.cannotDiscardReasons.includes('Tab is currently visible'))
      assert(state.cannotDiscardReasons.some(r => /picture.in.picture/i.test(r)))
      result.cycles.push({ iteration, state }); save()
      log('browser-only: cycle', iteration)
    })
    result.observationComplete = true
  } catch (error) {
    failure = error; result.error = String(error); save()
    await load.diagnose().catch(error => { result.diagnosticError = String(error) })
    const pid = report.combinedBrowser.mediaFailureState?.pid
    if (pid > 0) result.nativeSample = await collectNativeSample(pid).catch(error => ({ error: String(error) }))
  } finally {
    await load.cleanup()
    if (report.combinedBrowser.cleanupError) failure ??= Error(report.combinedBrowser.cleanupError)
    result.cleanupSucceeded = !report.combinedBrowser.cleanupError
    save()
  }
  if (failure) throw failure
  assert(result.observationComplete && result.cleanupSucceeded && report.combinedBrowser.passed)
  result.passed = true; save()
}
