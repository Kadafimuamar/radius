import assert from 'node:assert/strict'

// Serialized into the host renderer. Native activation includes live handles;
// only its scalar success flag may cross executeJavaScript's clone boundary.
export function activateDiscardProbeTab(tabId) {
  return globalThis.window.webContents.activateTab(tabId).success
}

// Second-stage attribution. Wrap only the owned candidate's calls, retain no
// script bodies, and restore property ownership exactly on cleanup.
export function installHostDiscardCallObserver(namespace, tabId, { suppressSiteSearch = false } = {}) {
  const candidate=namespace.fromId(tabId), calls=[], restore=[]
  if(!candidate)throw Error('Missing candidate renderer handle')
  let overflow=false
  const wrap=(object,name,filter=()=>true)=>{
    const original=object[name]
    if(typeof original!=='function')return
    const descriptor=Object.getOwnPropertyDescriptor(object,name)
    const replacement=function(...args){
      const suppressed=suppressSiteSearch && name==='executeJavaScriptInIsolatedWorld' && args[0]===1001
      if(filter(args)) {
        if(calls.length<256)calls.push({at:Date.now(),name,...(suppressed?{suppressed:true}:{}),stack:new Error().stack?.split('\n').slice(1,13).join('\n')})
        else overflow=true
      }
      // Explicit causal-control mode only, for the disposable candidate page.
      // Reject rather than inventing a successful discovery result. Default
      // observation forwards every call untouched.
      if(suppressed)return Promise.reject(new Error('Diagnostic-only site-search suppression'))
      return Reflect.apply(original,this,args)
    }
    Object.defineProperty(object,name,{value:replacement,writable:true,configurable:true})
    restore.push(()=>{if(object[name]!==replacement)throw Error('Diagnostic wrapper replaced unexpectedly');
      if(descriptor)Object.defineProperty(object,name,descriptor);else delete object[name]})
  }
  for(const name of ['loadURL','reload','reloadIgnoringCache','executeJavaScript','executeJavaScriptInIsolatedWorld','_executeJavaScript','setFrozen','setBackgroundRenderingActive','capturePage','captureLastFramePreview','getNavigationHistory'])wrap(candidate,name)
  for(const name of ['fromId','materializeTab','activateTab'])wrap(namespace,name,args=>args[0]===tabId||args[0]?.id===tabId)
  return {snapshot:()=>({calls:[...calls],overflow}),cleanup:()=>{for(const undo of restore.reverse())undo()}}
}

// Serialized into the main process. Never execute in the candidate page:
// doing so could itself wake the renderer whose retirement we are observing.
export function installDiscardReloadObserver(window, tabId, now = Date.now, schedule = globalThis.setInterval, cancel = globalThis.clearInterval, observeState = true) {
  const initial = window.getBrowserTab(tabId)
  if (!initial?.webContents) throw Error('Missing diagnostic candidate')
  const contents = initial.webContents, events = [], transitions = [], listeners = []
  let overflow = false, previous
  const read = () => {
    const tab = window.getBrowserTab(tabId)
    return tab && { discarded:tab.discarded, loading:tab.loading, crashed:tab.crashed,
      pid:tab.webContents?.getOSProcessId() ?? 0, activeTabId:window.getActiveBrowserTabId() }
  }
  const append = (list, value) => { if (list.length < 512) list.push(value); else overflow = true }
  const sample = () => {
    const state = read(), key = JSON.stringify(state)
    if (key !== previous) { previous = key; append(transitions,{ at:now(), state }) }
    return state
  }
  for (const event of ['did-start-navigation','did-start-loading','did-stop-loading','dom-ready','did-frame-finish-load','did-finish-load','render-process-gone','destroyed']) {
    const listener = () => { append(events,{ at:now(), event, ...(observeState?{state:read()}:{}) }); if(observeState)sample() }
    contents.on(event,listener); listeners.push([event,listener])
  }
  const initialState=sample()
  const timer = observeState?schedule(sample,20):undefined
  return {
    snapshot:() => ({ events:[...events], transitions:[...transitions], overflow, initialState, current:observeState?read():null }),
    cleanup:() => { if(timer!==undefined)cancel(timer); for (const [event,listener] of listeners) contents.removeListener(event,listener) },
  }
}

export function assertColdDiscard(result) {
  assert(result.completed && result.cleanupSucceeded && result.hostObserverCleanupSucceeded)
  assert(!result.suppressSiteSearch,'A suppressed application callback cannot qualify production behavior')
  assert.equal(result.finalNative.discarded,true,'Candidate must remain discarded')
  assert.equal(result.finalNative.loading,false)
  assert.equal(result.finalNative.crashed,false)
  assert(!result.observation.overflow && !result.mainCalls.overflow && !result.hostCalls.overflow)
  const forbidden=['did-start-navigation','did-start-loading','dom-ready','did-frame-finish-load','did-finish-load']
  assert(!result.observation.events.some(entry=>forbidden.includes(entry.event)), 'Discard emitted a page load/readiness event')
  assert(!result.mainCalls.calls.some(call=>['executeJavaScript','executeJavaScriptInIsolatedWorld','_executeJavaScript'].includes(call.name)),
    'Incidental application script execution must not run during discard')
}

export async function exerciseDiscardReloadProbe({ evaluate, until, pause, url, report, save, trigger = 'manual', suppressSiteSearch = false, expectCold = false }) {
  assert(['manual','automatic'].includes(trigger))
  assert.equal(typeof suppressSiteSearch,'boolean')
  assert(!suppressSiteSearch || trigger==='manual','Suppression is a separate manual causal control')
  assert(!expectCold || !suppressSiteSearch,'Cold qualification must leave application behavior enabled')
  report.diagnosticOnly = true
  const result = report.discardReload = { completed:false, trigger, suppressSiteSearch, expectCold, nativeStatePolling:false, settleBeforeObservationMs:5000,
    scope:'Owned background HTTP fixture in the real packaged product. Event-only main-process observations after setup, no candidate renderer execution or native state polling. Manual trigger and automatic 32MiB soft-budget control are separate attribution modes; neither is full memory/performance acceptance. Automatic mode keeps production eligibility and visibility grace.' }
  const main = body => evaluate(`(async()=>{const {e,w}=globalThis.__memoryFixture;${body}})()`)
  await until('product command subscription',()=>main('return Boolean(globalThis.__commandObserver.token(w));'))
  const candidates = []
  for (let index=0;index<2;index++) {
    const target=url+'?discard-reload-'+index
    const opened=await main(`return __commandObserver.command(w,{type:'capability',capability:'tab-creation',command:'open',argument:{url:${JSON.stringify(target)},active:true,focus:'page'}});`)
    assert(opened.tabId>0)
    await until('diagnostic page loaded',()=>main(`const tab=w.getBrowserTab(${opened.tabId});return tab&&!tab.loading&&tab.webContents?.getOSProcessId()>0&&tab.url===${JSON.stringify(target)};`))
    candidates.push(opened.tabId)
  }
  result.candidateTabId=candidates[0];result.anchorTabId=candidates[1]
  // Do not confuse creation/presentation or in-flight preview work with a
  // steady background tab. No elapsed-time or eligibility override is used.
  await pause(result.settleBeforeObservationMs)
  result.initialBudget=await main('return e.app.getBrowserResourceBudget();')
  try {
    result.before=await main(`globalThis.__discardReloadObserver=(${installDiscardReloadObserver.toString()})(w,${candidates[0]},undefined,undefined,undefined,false);return __discardReloadObserver.snapshot();`)
    await main(`globalThis.__discardMainCalls=(${installHostDiscardCallObserver.toString()})(e.webContents,w.getBrowserTab(${candidates[0]}).webContents.id,{suppressSiteSearch:${suppressSiteSearch}});return true;`)
    await main(`return w.webContents.executeJavaScript(${JSON.stringify(`window.__discardCallObserver=(${installHostDiscardCallObserver.toString()})(window.webContents,${candidates[0]});true`)});`)
    assert.equal(result.before.initialState.activeTabId,candidates[1])
    result.requestedAt=new Date().toISOString();save()
    if(trigger==='manual')result.requestReturn=await main(`return w.webContents.executeJavaScript('window.webContents.fromId(${candidates[0]}).discard()');`)
    else {
      assert(result.initialBudget.automatic && result.initialBudget.enabled,'Automatic control requires the ordinary enabled baseline')
      await main('e.app.setBrowserResourceBudget({enabled:true,memoryLimitMB:32});return true;')
    }
    for(let second=0;second<(trigger==='automatic'?780:30);second++) {
      await pause(1000)
      result.observation=await main('return __discardReloadObserver.snapshot();')
      if(trigger==='automatic' && second%10===0)result.budget=await main('return e.app.getBrowserResourceBudget();')
      assert(!result.observation.overflow,'Discard observer overflow')
      save()
    }
    result.completed=true
  } finally {
    result.observation=await main('return __discardReloadObserver?.snapshot();').catch(error=>({error:String(error)}))
    result.hostCalls=await main(`return w.webContents.executeJavaScript('window.__discardCallObserver?.snapshot()');`).catch(error=>({error:String(error)}))
    result.mainCalls=await main('return __discardMainCalls?.snapshot();')
    assert.equal(await main('return w.getActiveBrowserTabId();'),candidates[1],'Diagnostic must not select the candidate')
    result.finalNative=await main(`const t=w.getBrowserTab(${candidates[0]});return {discarded:t.discarded,loading:t.loading,crashed:t.crashed};`)
    if(trigger==='automatic')await main('e.app.setBrowserResourceBudget({enabled:true,memoryLimitMB:0});return true;')
    await main('__discardMainCalls?.cleanup();delete globalThis.__discardMainCalls;return true;')
    result.hostObserverCleanupSucceeded=await main(`return w.webContents.executeJavaScript('window.__discardCallObserver?.cleanup();delete window.__discardCallObserver;true');`)
    result.cleanupSucceeded=await main('__discardReloadObserver?.cleanup();delete globalThis.__discardReloadObserver;return true;')
    save()
  }
  if(expectCold) {
    assertColdDiscard(result)
    result.restoration={passed:false,events:[]}
    try {
      await main(`const page=w.getBrowserTab(${candidates[0]}).webContents;
        const events=[],listeners=[];
        for(const name of ['dom-ready','did-frame-finish-load','did-finish-load']) {
          const fn=()=>events.push({name,at:Date.now()});page.on(name,fn);listeners.push([name,fn]);
        }
        globalThis.__discardRestoreObserver={page,events,cleanup:()=>{for(const [name,fn] of listeners)page.removeListener(name,fn)}};
        return true;`)
      result.restoration.activation=await main(`return w.webContents.executeJavaScript(${JSON.stringify(`(${activateDiscardProbeTab.toString()})(${candidates[0]})`)});`)
      assert.equal(result.restoration.activation,true)
      result.restoration.native=await until('discarded tab returns to a normally loaded document',()=>main(`const t=w.getBrowserTab(${candidates[0]});
        return t&&!t.discarded&&!t.loading&&w.getActiveBrowserTabId()===${candidates[0]}&&__discardRestoreObserver.events.some(e=>e.name==='did-finish-load')
          ?{discarded:t.discarded,loading:t.loading,activeTabId:w.getActiveBrowserTabId()}:false;`),30000)
      result.restoration.document=await main(`return __discardRestoreObserver.page.executeJavaScript('({title:document.title,hasDraft:Boolean(document.querySelector("#draft"))})');`)
      assert.equal(result.restoration.document.title,'Isolated memory fixture');assert(result.restoration.document.hasDraft)
      result.restoration.events=await main('return __discardRestoreObserver.events.slice();')
      for(const name of ['dom-ready','did-frame-finish-load','did-finish-load'])assert(result.restoration.events.some(e=>e.name===name),name)
      // loadURL's real-navigation promise must still resolve after recovery.
      await main(`await __discardRestoreObserver.page.loadURL(${JSON.stringify(url+'?explicit-after-discard')});return true;`)
      result.restoration.afterNavigation=await main('return {url:__discardRestoreObserver.page.getURL(),events:__discardRestoreObserver.events.slice()};')
      assert.equal(result.restoration.afterNavigation.url,url+'?explicit-after-discard')
      assert(result.restoration.afterNavigation.events.filter(e=>e.name==='did-finish-load').length>=2)
      result.restoration.passed=true
    } finally {
      result.restoration.cleanupSucceeded=await main(`__discardRestoreObserver?.cleanup();delete globalThis.__discardRestoreObserver;
        return w.webContents.executeJavaScript(${JSON.stringify(`(${activateDiscardProbeTab.toString()})(${candidates[1]})`)});`)
      save()
    }
    assert(result.restoration.cleanupSucceeded)
    result.coldLifecycleQualified=true;save()
  }
}
