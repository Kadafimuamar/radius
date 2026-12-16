import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { startLoopbackMedia, readLoopbackMedia, stopLoopbackMedia } from './packaged-combined-load-probe.mjs'
import { assertMediaSample } from './isolated-media-probe.mjs'
import { scheduleNativeSample } from './timed-native-sample.mjs'

/** Supplies the existing heavy-chat runner's media hooks without bulk browser load. */
export function createChatOnlyMediaLoad({ evaluate, until, pause, url, report, save, collectNativeSample, stun, timedMediaSample = false }) {
  assert(stun?.url, 'Missing explicit local STUN fixture')
  const result = report.chatOnlyMedia = { passed: false, samples: [],
    scope: 'Eight heavy chats plus one hidden synthetic WebRTC/PiP tab in one Space. No bulk website tabs, download, document edits or Space changes. Uses the unchanged 60-second heavy-chat replay and actual media counters; not full combined acceptance.' }
  const main = body => evaluate(`(async()=>{const {e,w}=globalThis.__memoryFixture;${body}})()`)
  let mediaPage, started, sampleController
  result.instrumented = timedMediaSample
  const page = script => main(`return e.webContents.fromId(${mediaPage}).executeJavaScript(${JSON.stringify(script)});`)
  const native = () => main(`const c=e.webContents.fromId(${mediaPage});if(!c)return null;
    const result={pid:c.getOSProcessId(),loading:c.isLoading(),loadingMainFrame:c.isLoadingMainFrame(),resource:c.getBrowserResourceState()};
    if(${timedMediaSample}){const t=w.getBrowserTabs().find(t=>t.webContents?.id===c.id);if(!t)throw Error('Missing owned media tab');
      result.policy=await w.webContents.executeJavaScript('(()=>{const d=window.webContents.fromId('+t.id+').getBrowserSurfaceDiagnostics();return {webContentsId:d.webContentsId,frozen:d.frozen,pageVisible:d.pageVisible,process:d.primaryMainFrameProcess,media:d.media,hiddenPriorityState:d.hiddenBackgroundPriorityBudgetState,hiddenPriorityApplies:d.hiddenBackgroundPriorityBudgetApplyCount,hiddenLifecycle:d.hiddenBackgroundLifecycle}})()');
      if(result.policy.process.osProcessId!==result.pid)throw Error('Priority diagnostics target the wrong process');}
    return result;`)
  const read = async () => {
    result.pendingRead = { at: new Date().toISOString(), native: await native() }; save()
    const value = await page(`(${readLoopbackMedia.toString()})()`)
    assertMediaSample(value, { pip: true })
    assert(result.pendingRead.native.resource.cannotDiscardReasons.some(r => /picture.in.picture/i.test(r)))
    if (result.mediaVisibility === 'hidden') assert(!result.pendingRead.native.resource.cannotDiscardReasons.includes('Tab is currently visible'))
    result.samples.push({ ...result.pendingRead, value }); delete result.pendingRead; save()
    return value
  }
  const click = async (selector, body, acknowledgment) => {
    const point = await page(`(()=>{const b=document.querySelector(${JSON.stringify(selector)});${body};const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,hit:b.contains(document.elementFromPoint(x,y))};})()`)
    assert(point.hit)
    await main(`const d=e.webContents.fromId(${mediaPage}).debugger;if(d.isAttached())throw Error('Existing debugger');d.attach('1.3');return true;`)
    try {
      await main(`const d=e.webContents.fromId(${mediaPage}).debugger;for(const type of ['mousePressed','mouseReleased'])await d.sendCommand('Input.dispatchMouseEvent',{type,x:${point.x},y:${point.y},button:'left',clickCount:1});return true;`)
      return await until('trusted media input acknowledgment', () => page(acknowledgment), 15000)
    } finally { await main(`const d=e.webContents.fromId(${mediaPage}).debugger;if(d.isAttached())d.detach();return true;`) }
  }
  return {
    async prepare() {
      result.cardinality = await main(`const tabs=w.getBrowserTabs();return {total:tabs.length,chats:tabs.filter(t=>t.url.startsWith('radius://chat/?id=heavy-fixture-')).length};`)
      assert.deepEqual(result.cardinality, { total: 9, chats: 8 })
      mediaPage = await main(`const t=w.getBrowserTabs().find(t=>t.url===${JSON.stringify(url)});if(!t?.webContents)throw Error('Missing original media tab');
        await w.webContents.executeJavaScript('window.__browserShellBenchmark.focusTab('+t.id+',{settleMs:0,forceFocus:true})');
        await t.webContents.loadURL(${JSON.stringify(url + 'combined?chat-media')});return t.webContents.id;`)
      result.pageId = mediaPage
      result.privacyPolicy = await main(`return e.webContents.fromId(${mediaPage}).session.getPrivacySecurityPrefs().webrtcIpHandlingPolicy;`)
      assert.equal(result.privacyPolicy, 'default_public_interface_only')
      result.start = await click('#media-start', `b.onclick=event=>{window.__mediaStart={trusted:event.isTrusted,active:navigator.userActivation.isActive};(${startLoopbackMedia.toString()})(${JSON.stringify(stun.url)}).then(()=>{window.__mediaStart.done=true},error=>{window.__mediaStart.error=String(error)});}`,
        'window.__mediaStart?.done&&window.__mediaStart')
      assert(result.start.trusted && result.start.active)
      await until('decoded audio/video', () => page(`(${readLoopbackMedia.toString()})().then(v=>v.connection==='connected'&&v.inbound.some(s=>s.kind==='audio'&&s.totalSamplesReceived>0)&&v.inbound.some(s=>s.kind==='video'&&s.framesDecoded>0))`), 15000)
      result.pipStart = await click('#pip-start', `b.onclick=event=>{window.__pipStart={trusted:event.isTrusted};document.querySelector('video').requestPictureInPicture().then(()=>{window.__pipStart.done=true},error=>{window.__pipStart.error=String(error)});}`,
        'window.__pipStart?.done&&window.__pipStart')
      assert(result.pipStart.trusted)
      await read()
      await main(`const t=w.getBrowserTabs().find(t=>t.url.startsWith('radius://chat/?id=heavy-fixture-'));return w.webContents.executeJavaScript('window.__browserShellBenchmark.focusTab('+t.id+',{settleMs:0,forceFocus:true})');`)
      result.mediaVisibility = await page('document.visibilityState')
      assert.equal(result.mediaVisibility, 'hidden'); save()
    },
    async interleave(iteration) {
      if (started === undefined) {
        started = performance.now()
        if (timedMediaSample) sampleController = scheduleNativeSample({ pid: result.samples[0].native.pid, delayMs: 35000,
          collect: collectNativeSample, publish: record => { result.timedNativeSample = record; save() } })
      }
      const remaining = started + iteration * 2000 - performance.now()
      if (remaining > 0) await pause(remaining)
      result.operation = 'interleave-' + iteration; save()
      if (iteration % 4 === 0) await read()
    },
    async verify() {
      const last = await read(), first = result.samples[0].value
      assert(last.currentTime > first.currentTime && last.presentedFrames > first.presentedFrames)
      for (const kind of ['audio', 'video']) assert(last.inbound.find(s => s.kind === kind).bytesReceived > first.inbound.find(s => s.kind === kind).bytesReceived)
      assert.equal(await main(`return e.webContents.fromId(${mediaPage}).session.getPrivacySecurityPrefs().webrtcIpHandlingPolicy;`), result.privacyPolicy)
      if (timedMediaSample) assert.equal(result.timedNativeSample?.status, 'collected', 'Instrumented run requires its timed native evidence')
      result.passed = true; save()
    },
    async diagnose() {
      if (!mediaPage) return
      result.nativeFailure = await native().catch(error => ({ error: String(error) }))
      if (result.nativeFailure?.pid > 0) result.nativeSample = await collectNativeSample(result.nativeFailure.pid).catch(error => ({ error: String(error) }))
      result.rendererDiagnostic = await main(`const c=e.webContents.fromId(${mediaPage});if(!c||c.isDestroyed())return {unavailable:'destroyed'};
        const d=c.debugger;if(d.isAttached())return {unavailable:'debugger-already-attached'};let timer;d.attach('1.3');
        try{return await Promise.race([d.sendCommand('Runtime.evaluate',{returnByValue:true,expression:'({visibility:document.visibilityState,phase:window.__combinedMedia?.phase,statsPhase:window.__combinedMedia?.lastStatsPhase})'}),new Promise(resolve=>{timer=setTimeout(()=>resolve({timeout:true}),2000)})]);}
        finally{clearTimeout(timer);if(d.isAttached())d.detach();}`).catch(error => ({ error: String(error) }))
      save()
    },
    async cleanup() {
      await sampleController?.cancel()
      if (!mediaPage) return
      try { await page(`(${stopLoopbackMedia.toString()})()`); result.cleanupSucceeded = true }
      // Let the parent finish removing replay handlers/debuggers, then enforce
      // this receipt at the guest boundary. A cleanup failure is never a pass.
      catch (error) { result.passed = false; result.cleanupError = String(error) }
      finally { save() }
    },
  }
}
