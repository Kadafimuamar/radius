import assert from 'node:assert/strict'
import { log } from 'node:console'
import { performance } from 'node:perf_hooks'
import { startLoopbackMedia, readLoopbackMedia, stopLoopbackMedia, installNativePreparationObserver } from './packaged-combined-load-probe.mjs'

export function isolatedMediaProfile(name) {
  assert(['foreground', 'pip', 'spaces', 'background', 'background-spaces'].includes(name), 'Explicit isolated media profile required')
  return { name, pip: name !== 'foreground', switchSpaces: name === 'spaces' || name === 'background-spaces',
    keepMediaBackgrounded: name === 'background' || name === 'background-spaces',
    durationMs: 64000, switchCadenceMs: 2000, sampleCadenceMs: 8000 }
}

export function assertMediaSample(value, profile) {
  assert.equal(value.connection, 'connected')
  assert.equal(value.audioContext, 'running')
  assert.equal(value.pip, profile.pip)
  assert.equal(value.paused, false)
  assert.deepEqual(value.errors, [])
  assert(Number.isFinite(value.currentTime) && value.currentTime > 0)
  for (const kind of ['audio', 'video']) {
    const stream = value.inbound.find(s => s.kind === kind)
    assert(stream && Number.isFinite(stream.bytesReceived) && stream.bytesReceived > 0, kind + ' bytes must arrive')
    const progress = kind === 'audio' ? stream.totalSamplesReceived : stream.framesDecoded
    assert(Number.isFinite(progress) && progress > 0, kind + ' must decode actual media')
  }
}

/** Same media producer as combined stress; omit chat, tab bulk and downloads. */
export async function exerciseIsolatedMedia({ profile: profileName, evaluate, until, pause, url, report, save, sample, stun, collectNativeSample }) {
  const profile = isolatedMediaProfile(profileName)
  assert(stun?.url, 'Use the same isolated STUN helper without privacy overrides')
  const result = report.isolatedMedia = { profile, passed: false, samples: [], switches: [],
    scope: 'Short functional isolation control: real packaged Radius with same-VM synthetic WebRTC audio/video. No heavy chat, model calls, microphone/camera, download or bulk tabs. Not full workload acceptance or calibrated audio/frame performance.' }
  const main = body => evaluate(`(async()=>{const {e,w}=globalThis.__memoryFixture;${body}})()`)
  let mediaPage, current, source, alternate, failure
  const page = script => main(`return e.webContents.fromId(${mediaPage}).executeJavaScript(${JSON.stringify(script)});`)
  const operation = name => { result.operation = { name, at: new Date().toISOString() }; save(); log('isolated-media:', profile.name, name) }
  const native = () => main(`const c=e.webContents.fromId(${mediaPage});return c?{pid:c.getOSProcessId(),url:c.getURL(),loading:c.isLoading(),loadingMainFrame:c.isLoadingMainFrame(),resource:c.getBrowserResourceState()}:null;`)
  const select = async target => {
    if (current.windowId === target.windowId) return
    await main(`const source=e.BrowserWindow.fromId(${current.windowId});
      await e.ipcMain._invokeHandlers.get('browser-shell:spaces:switch')({sender:source.webContents,senderFrame:source.webContents.mainFrame},${JSON.stringify(target.spaceId)});
      if(source.getBrowserViewportPresentation().activeSourceWindowId!==${target.windowId})throw Error('Wrong native Space source');return true;`)
    current = target
    result.switches.push({ at: new Date().toISOString(), ...target })
  }
  const click = async (selector, install, acknowledgment) => {
    const point = await page(`(()=>{const b=document.querySelector(${JSON.stringify(selector)});if(!b)throw Error('Missing control');${install};const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,hit:b.contains(document.elementFromPoint(x,y)),width:innerWidth,height:innerHeight};})()`)
    result.inputTarget = { selector, ...point }; save()
    assert(point.hit, 'The real input target must occupy the sampled point')
    await main(`const d=e.webContents.fromId(${mediaPage}).debugger;if(d.isAttached())throw Error('Unexpected existing debugger');d.attach('1.3');return true;`)
    try {
      await main(`const d=e.webContents.fromId(${mediaPage}).debugger;for(const type of ['mousePressed','mouseReleased'])await d.sendCommand('Input.dispatchMouseEvent',{type,x:${point.x},y:${point.y},button:'left',clickCount:1});return true;`)
      return await until('trusted input acknowledgment: ' + selector, () => page(acknowledgment), 15000)
    } finally { await main(`const d=e.webContents.fromId(${mediaPage}).debugger;if(d.isAttached())d.detach();return true;`) }
  }
  const read = async () => {
    result.pendingRead = { at: new Date().toISOString(), pageId: mediaPage, native: await native() }; save()
    const before = performance.now()
    const value = await page(`(${readLoopbackMedia.toString()})()`)
    assertMediaSample(value, profile)
    if (profile.pip) assert(result.pendingRead.native.resource.cannotDiscardReasons.some(r => /picture.in.picture/i.test(r)))
    if (profile.keepMediaBackgrounded) assert(!result.pendingRead.native.resource.cannotDiscardReasons.includes('Tab is currently visible'), 'Media must remain hidden even when its Space is selected')
    result.samples.push({ ...result.pendingRead, automationRoundTripMs: performance.now() - before, value })
    delete result.pendingRead; save(); return value
  }
  try {
    operation('setup')
    await until('native product host mounted', () => main(`return await w.webContents.executeJavaScript('Boolean(document.querySelector("[data-native-browser-content-host]")&&window.__browserShellBenchmark)');`))
    source = await main(`const scope=await w.webContents.executeJavaScript('(async()=>(await window.browserShell.profiles.getCurrentProfile()).hostCheckpointScope)()');
      if(!scope?.spaceId)throw Error('Missing authorized initial Space');return {windowId:w.id,spaceId:scope.spaceId};`)
    current = source
    await main(`globalThis.__isolatedPreparationObserver=(${installNativePreparationObserver.toString()})(e);return true;`)
    if (profile.switchSpaces) {
      alternate = await main(`const created=await e.ipcMain._invokeHandlers.get('browser-shell:spaces:create')({sender:w.webContents,senderFrame:w.webContents.mainFrame},
        {profileId:'default',name:'Isolated media control',color:'blue'},'isolated-media-space');
        const windowId=w.getBrowserViewportPresentation().activeSourceWindowId;if(!windowId||windowId===w.id)throw Error('Space creation failed');return {spaceId:created.id,windowId};`)
      current = alternate
      await until('alternate Space host loaded', () => main(`return !e.BrowserWindow.fromId(${alternate.windowId}).webContents.isLoading();`))
      await select(source)
    }
    mediaPage = await main(`const t=w.getBrowserTabs().find(t=>t.url===${JSON.stringify(url)});if(!t?.webContents)throw Error('Missing original media tab');
      await w.webContents.executeJavaScript('window.__browserShellBenchmark.focusTab('+t.id+',{settleMs:0,forceFocus:true})');
      if(w.getActiveBrowserTabId()!==t.id)throw Error('Original media tab not selected');
      await t.webContents.loadURL(${JSON.stringify(url + 'combined?isolated-media')});return t.webContents.id;`)
    result.pageId = mediaPage
    result.privacyPolicy = await main(`return e.webContents.fromId(${mediaPage}).session.getPrivacySecurityPrefs().webrtcIpHandlingPolicy;`)
    assert.equal(result.privacyPolicy, 'default_public_interface_only')
    result.start = await click('#media-start', `b.onclick=event=>{window.__mediaStart={trusted:event.isTrusted,active:navigator.userActivation.isActive};
      (${startLoopbackMedia.toString()})(${JSON.stringify(stun.url)}).then(()=>{window.__mediaStart.done=true},error=>{window.__mediaStart.error=String(error)});}`,
    'window.__mediaStart?.done&&window.__mediaStart')
    assert.equal(result.start.trusted, true); assert.equal(result.start.active, true)
    await until('actual audio/video received', () => page(`(${readLoopbackMedia.toString()})().then(v=>v.connection==='connected'&&v.inbound.some(s=>s.kind==='audio'&&s.totalSamplesReceived>0)&&v.inbound.some(s=>s.kind==='video'&&s.framesDecoded>0))`), 15000)
    if (profile.pip) {
      result.pipStart = await click('#pip-start', `b.onclick=event=>{window.__pipStart={trusted:event.isTrusted};document.querySelector('video').requestPictureInPicture().then(()=>{window.__pipStart.done=true},error=>{window.__pipStart.error=String(error)});}`,
      'window.__pipStart?.done&&window.__pipStart')
      assert.equal(result.pipStart.trusted, true)
    }
    if (profile.keepMediaBackgrounded) {
      operation('background-media-tab')
      await until('product command subscription', () => main('return Boolean(globalThis.__commandObserver.token(w));'))
      result.foregroundTab = await main(`return globalThis.__commandObserver.command(w,{type:'capability',capability:'tab-creation',command:'open',argument:{url:${JSON.stringify(url + '?foreground-control')},active:true,focus:'page'}});`)
      assert(result.foregroundTab.tabId > 0)
      await until('non-media native tab selected and loaded', () => main(`const t=w.getBrowserTab(${result.foregroundTab.tabId});return t&&!t.loading&&t.webContents?.getOSProcessId()>0&&w.getActiveBrowserTabId()===t.id;`))
      result.mediaVisibility = await page('document.visibilityState')
      assert.equal(result.mediaVisibility, 'hidden')
    }
    result.nativeBefore = await native()
    await sample('isolated-media-ready')
    operation('observe-0')
    const first = await read(), started = performance.now()
    for (let iteration = 1; iteration <= profile.durationMs / profile.switchCadenceMs; iteration++) {
      const remaining = started + iteration * profile.switchCadenceMs - performance.now()
      if (remaining > 0) await pause(remaining)
      if (profile.switchSpaces) {
        operation('switch-' + iteration)
        await select(iteration % 2 ? alternate : source)
      }
      if (iteration * profile.switchCadenceMs % profile.sampleCadenceMs === 0) {
        operation('observe-' + iteration)
        await read()
      }
    }
    const last = result.samples.at(-1).value
    assert(last.currentTime > first.currentTime && last.presentedFrames > first.presentedFrames)
    for (const kind of ['audio', 'video']) assert(last.inbound.find(s => s.kind === kind).bytesReceived > first.inbound.find(s => s.kind === kind).bytesReceived)
    result.observationDurationMs = performance.now() - started
    result.privacyPolicyAfter = await main(`return e.webContents.fromId(${mediaPage}).session.getPrivacySecurityPrefs().webrtcIpHandlingPolicy;`)
    assert.equal(result.privacyPolicyAfter, result.privacyPolicy)
    result.observationComplete = true
    await sample('isolated-media-complete')
  } catch (error) {
    failure = error; result.error = String(error); save()
    if (mediaPage) {
      result.nativeFailure = await native().catch(error => ({ error: String(error) }))
      if (result.nativeFailure?.pid > 0) result.nativeSample = await collectNativeSample(result.nativeFailure.pid).catch(error => ({ error: String(error) }))
      result.rendererDiagnostic = await main(`const c=e.webContents.fromId(${mediaPage});if(!c||c.isDestroyed())return {unavailable:'destroyed'};
        const d=c.debugger;if(d.isAttached())return {unavailable:'debugger-already-attached'};let timer;d.attach('1.3');
        try{return await Promise.race([d.sendCommand('Runtime.evaluate',{returnByValue:true,expression:'(()=>{const m=window.__combinedMedia;return {start:window.__mediaStart,pipStart:window.__pipStart,phase:m?.phase,statsPhase:m?.lastStatsPhase,visibility:document.visibilityState,connection:m?.receiver?.connectionState,frames:m?.presentedFrames}})()'}),new Promise(resolve=>{timer=setTimeout(()=>resolve({timeout:true}),2000)})]);}
        finally{clearTimeout(timer);if(d.isAttached())d.detach();}`).catch(error => ({ error: String(error) }))
    }
    save()
  } finally {
    result.preparationTrace = await main('return globalThis.__isolatedPreparationObserver?.records;').catch(error => ({ error: String(error) }))
    await main('globalThis.__isolatedPreparationObserver?.dispose();return true;').catch(error => { result.observerCleanupError = String(error) })
    if (mediaPage) {
      try { await page(`(${stopLoopbackMedia.toString()})()`); result.mediaCleanupSucceeded = true }
      catch (error) { result.mediaCleanupError = String(error); failure ??= error }
    }
    result.stun = { ...stun.state }
    save()
  }
  if (failure) throw failure
  assert(result.mediaCleanupSucceeded && result.observationComplete)
  result.passed = true; save()
}
