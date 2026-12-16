import assert from 'node:assert/strict'
import { log } from 'node:console'
import { startLoopbackMedia, stopLoopbackMedia } from './packaged-combined-load-probe.mjs'

export function pipPriorityViolations(state) {
  const violations = []
  if (!state.resource?.cannotDiscardReasons?.some(r => /picture.in.picture/i.test(r))) violations.push('missing-native-pip-protection')
  if (state.policy?.process?.osProcessId !== state.pid || !(state.pid > 0)) violations.push('wrong-process-identity')
  if (state.policy?.hiddenPriorityState !== 'off') violations.push('hidden-priority-budget-not-off')
  if (state.policy?.process?.hasPriorityOverride !== false) violations.push('process-priority-override')
  if (state.policy?.pageVisible !== false) violations.push('owner-not-hidden')
  return violations
}

/** Explicit Electron user-gesture API commands; not physical-input evidence. */
export async function exercisePiPPolicy({ evaluate, until, pause, url, report, save, stun }) {
  assert(stun?.url)
  const result = report.pipPolicy = { passed: false, phases: [],
    scope: 'Native PiP lifecycle/priority control in packaged Radius. Explicit executeJavaScript user-gesture commands, synthetic loopback tracks, no model calls or physical latency claim. No application resource-policy opt-out.' }
  const main = body => evaluate(`(async()=>{const {e,w}=globalThis.__memoryFixture;${body}})()`)
  let mediaPage, mediaTabId, failure
  const page = (script, gesture = false) => main(`return e.webContents.fromId(${mediaPage}).executeJavaScript(${JSON.stringify(script)},${gesture});`)
  const state = () => main(`const c=e.webContents.fromId(${mediaPage});
    const policy=await w.webContents.executeJavaScript('(()=>{const d=window.webContents.fromId(${mediaTabId}).getBrowserSurfaceDiagnostics();return {pageVisible:d.pageVisible,process:d.primaryMainFrameProcess,hiddenPriorityState:d.hiddenBackgroundPriorityBudgetState,hiddenLifecycle:d.hiddenBackgroundLifecycle}})()');
    return {pid:c.getOSProcessId(),resource:c.getBrowserResourceState(),policy};`)
  const protectedPhase = async name => {
    // Exceeds the normal freeze deadline and jitter; does not alter policy.
    await pause(3500)
    const native = await state()
    const entry = { name, at: new Date().toISOString(), native, violations: pipPriorityViolations(native) }
    result.phases.push(entry); save(); log('pip-policy:', name, JSON.stringify(entry.violations))
  }
  const eligiblePhase = async name => {
    const native = await until('ordinary background policy resumes', async () => {
      const value = await state()
      return value.policy.hiddenLifecycle.candidate && value
    }, 15000)
    assert.equal(native.policy.pageVisible, false)
    assert(!native.resource.cannotDiscardReasons.some(r => /picture.in.picture/i.test(r)))
    result.phases.push({ name, at: new Date().toISOString(), native, violations: [] }); save()
  }
  try {
    await until('product host mounted', () => main(`return w.webContents.executeJavaScript('Boolean(document.querySelector("[data-native-browser-content-host]")&&window.__browserShellBenchmark)');`))
    const media = await main(`const t=w.getBrowserTabs().find(t=>t.url===${JSON.stringify(url)});if(!t?.webContents)throw Error('Missing original media tab');
      await w.webContents.executeJavaScript('window.__browserShellBenchmark.focusTab('+t.id+',{settleMs:0,forceFocus:true})');
      await t.webContents.loadURL(${JSON.stringify(url + 'combined?pip-policy')});return {id:t.id,pageId:t.webContents.id};`)
    mediaPage = media.pageId; mediaTabId = media.id
    result.privacyPolicy = await main(`return e.webContents.fromId(${mediaPage}).session.getPrivacySecurityPrefs().webrtcIpHandlingPolicy;`)
    assert.equal(result.privacyPolicy, 'default_public_interface_only')
    await page(`(${startLoopbackMedia.toString()})(${JSON.stringify(stun.url)})`, true)
    await page('document.querySelector("video").requestPictureInPicture().then(()=>true)', true)
    await until('video PiP established', () => page('Boolean(document.pictureInPictureElement)'))
    await until('product command subscription', () => main('return Boolean(globalThis.__commandObserver.token(w));'))
    const opened = await main(`return globalThis.__commandObserver.command(w,{type:'capability',capability:'tab-creation',command:'open',argument:{url:${JSON.stringify(url + '?foreground-policy')},active:true,focus:'page'}});`)
    await until('foreground control selected', () => main(`const t=w.getBrowserTab(${opened.tabId});return t&&!t.loading&&w.getActiveBrowserTabId()===t.id;`))
    assert.equal(await page('document.visibilityState'), 'hidden')
    await protectedPhase('hidden-muted-video-pip')
    await page('document.querySelector("video").pause();true')
    await protectedPhase('hidden-paused-video-pip')
    await page('document.exitPictureInPicture().then(()=>true)')
    await eligiblePhase('video-pip-exited')
    await page('documentPictureInPicture.requestWindow({width:320,height:180}).then(w=>{window.__policyDocumentPiP=w;w.document.body.textContent="Synthetic document PiP";return true})', true)
    await protectedPhase('document-pip-entered-from-hidden-owner')
    await page('window.__policyDocumentPiP.close();delete window.__policyDocumentPiP;true')
    await eligiblePhase('document-pip-exited')
    assert.equal(await main(`return e.webContents.fromId(${mediaPage}).session.getPrivacySecurityPrefs().webrtcIpHandlingPolicy;`), result.privacyPolicy)
    result.observationComplete = true
  } catch (error) { failure = error; result.error = String(error) }
  finally {
    if (mediaPage) {
      try {
        await page('window.__policyDocumentPiP?.close();true')
        await page(`(${stopLoopbackMedia.toString()})()`)
        result.cleanupSucceeded = true
      } catch (error) { failure ??= error; result.cleanupError = String(error) }
    }
    save()
  }
  if (failure) throw failure
  assert(result.observationComplete && result.cleanupSucceeded)
  assert.equal(result.phases.length, 5)
  assert.deepEqual(result.phases.flatMap(p => p.violations), [], 'PiP must never retain a fork priority cap')
  result.passed = true; save()
}
