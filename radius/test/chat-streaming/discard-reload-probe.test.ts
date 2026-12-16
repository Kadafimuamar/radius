import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { activateDiscardProbeTab, assertColdDiscard, installDiscardReloadObserver, installHostDiscardCallObserver } from './fixtures/discard-reload-probe.mjs'

test('restoration and cleanup activation return cloneable success without exporting live handles',()=>{
  for(const success of [true,false]) {
    const nativeResult={success,handle:{id:23,loadURL:()=>{throw Error('Do not call the live handle')}}}
    assert.throws(()=>structuredClone(nativeResult))
    const calls:number[]=[]
    const context={window:{webContents:{activateTab:(id:number)=>{calls.push(id);return nativeResult}}}}
    const actual=runInNewContext(`(${activateDiscardProbeTab.toString()})(23)`,context)
    assert.equal(structuredClone(actual),success)
    assert.deepEqual(calls,[23])
  }
})

test('cold-discard qualification rejects callback suppression, transient reload and hidden load notifications',()=>{
  const valid={completed:true,cleanupSucceeded:true,hostObserverCleanupSucceeded:true,suppressSiteSearch:false,
    finalNative:{discarded:true,loading:false,crashed:false},observation:{events:[],overflow:false},
    mainCalls:{calls:[],overflow:false},hostCalls:{calls:[],overflow:false}}
  assert.doesNotThrow(()=>assertColdDiscard(valid))
  assert.throws(()=>assertColdDiscard({...valid,suppressSiteSearch:true}),/suppressed/)
  assert.throws(()=>assertColdDiscard({...valid,finalNative:{...valid.finalNative,discarded:false}}),/remain discarded/)
  for(const event of ['dom-ready','did-frame-finish-load','did-finish-load','did-start-navigation'])
    assert.throws(()=>assertColdDiscard({...valid,observation:{events:[{event}],overflow:false}}),/readiness event/)
  assert.throws(()=>assertColdDiscard({...valid,mainCalls:{calls:[{name:'executeJavaScriptInIsolatedWorld'}],overflow:false}}),/Incidental/)
})

test('host attribution forwards receiver/results without retaining payloads and restores prototype ownership',()=>{
  const prototype={executeJavaScript(code){assert.equal(this,candidate);return code.length}}
  const candidate=Object.create(prototype)
  const namespace={fromId:id=>id===1?candidate:null}
  const original=namespace.fromId
  const observer=installHostDiscardCallObserver(namespace,1)
  assert.equal(namespace.fromId(2),null)
  assert.equal(namespace.fromId(1),candidate)
  assert.equal(candidate.executeJavaScript('private payload'),15)
  assert.equal(observer.snapshot().calls.length,2)
  assert(!JSON.stringify(observer.snapshot()).includes('private payload'))
  observer.cleanup()
  assert.equal(namespace.fromId,original)
  assert(!Object.hasOwn(candidate,'executeJavaScript'))
})

test('discard observer records transient discard/reload without executing a renderer',()=>{
  const contents = Object.assign(new EventEmitter(),{getOSProcessId:()=>42})
  let state={discarded:false,loading:false,crashed:false,webContents:contents}
  let callback=()=>{},cancelled=false,clock=0
  const observer=installDiscardReloadObserver({getBrowserTab:()=>state,getActiveBrowserTabId:()=>2},1,
    ()=>++clock,fn=>{callback=fn;return 7},id=>{assert.equal(id,7);cancelled=true})
  state={...state,discarded:true};callback()
  state={...state,discarded:false,loading:true};contents.emit('did-start-navigation')
  state={...state,loading:false};contents.emit('did-finish-load')
  const result=observer.snapshot()
  assert.deepEqual(result.transitions.map(v=>v.state.discarded),[false,true,false,false])
  assert.equal(result.events.length,2)
  assert.equal(result.overflow,false)
  observer.cleanup();assert(cancelled);assert.equal(contents.eventNames().length,0)
})

test('isolated-world attribution forwards asynchronous calls and native execution without retaining scripts',async()=>{
  const scripts=[{code:'sensitive isolated script'}]
  const result={sentinel:true}
  const prototype={
    async executeJavaScriptInIsolatedWorld(worldId,code,gesture){
      assert.equal(this,candidate)
      await Promise.resolve()
      return this._executeJavaScript(worldId,code,gesture)
    },
    _executeJavaScript(worldId,code,gesture){
      assert.equal(this,candidate);assert.equal(worldId,1001);assert.equal(code,scripts);assert.equal(gesture,false)
      return result
    },
  }
  const candidate=Object.create(prototype)
  const observer=installHostDiscardCallObserver({fromId:()=>candidate},1)
  assert.equal(await candidate.executeJavaScriptInIsolatedWorld(1001,scripts,false),result)
  assert.deepEqual(observer.snapshot().calls.map(call=>call.name),['executeJavaScriptInIsolatedWorld','_executeJavaScript'])
  assert(!JSON.stringify(observer.snapshot()).includes(scripts[0].code))
  observer.cleanup()
  assert(!Object.hasOwn(candidate,'executeJavaScriptInIsolatedWorld'))
  assert(!Object.hasOwn(candidate,'_executeJavaScript'))
})

test('discard observer bounds evidence and reports overflow',()=>{
  const contents=Object.assign(new EventEmitter(),{getOSProcessId:()=>42})
  const observer=installDiscardReloadObserver({getBrowserTab:()=>({webContents:contents}),getActiveBrowserTabId:()=>2},1,
    ()=>0,()=>1,()=>{})
  for(let i=0;i<600;i++)contents.emit('did-start-navigation')
  assert.equal(observer.snapshot().events.length,512);assert(observer.snapshot().overflow)
  observer.cleanup()
})

test('explicit causal control rejects only candidate site-search execution and restores the method',async()=>{
  const called=[]
  const candidate={executeJavaScriptInIsolatedWorld:async(world)=>{called.push(world);return world}}
  const original=candidate.executeJavaScriptInIsolatedWorld
  const observer=installHostDiscardCallObserver({fromId:()=>candidate},1,{suppressSiteSearch:true})
  await assert.rejects(candidate.executeJavaScriptInIsolatedWorld(1001,[{code:'private'}]),/Diagnostic-only/)
  assert.equal(await candidate.executeJavaScriptInIsolatedWorld(42,[]),42)
  assert.deepEqual(called,[42])
  assert.equal(observer.snapshot().calls[0].suppressed,true)
  assert(!JSON.stringify(observer.snapshot()).includes('private'))
  observer.cleanup();assert.equal(candidate.executeJavaScriptInIsolatedWorld,original)
  assert.equal(await candidate.executeJavaScriptInIsolatedWorld(1001,[]),1001)
})

test('event-only control does not read native candidate state or schedule a poll after installation',()=>{
  const contents=Object.assign(new EventEmitter(),{getOSProcessId:()=>42})
  let reads=0
  const observer=installDiscardReloadObserver({getBrowserTab:()=>{reads++;return {webContents:contents}},getActiveBrowserTabId:()=>2},1,
    ()=>0,()=>{throw Error('Unexpected polling')},()=>{throw Error('No timer to cancel')},false)
  const before=reads
  for(const event of ['did-start-navigation','did-finish-load'])contents.emit(event)
  assert.equal(observer.snapshot().events.length,2)
  assert.equal(observer.snapshot().current,null)
  observer.cleanup();assert.equal(reads,before)
})
