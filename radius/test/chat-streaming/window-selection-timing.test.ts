// Included by the ordinary test:chat-streaming command.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {performance} from 'node:perf_hooks'
import {installWindowSelectionTiming} from './fixtures/window-selection-timing.mjs'

const channel='browser-runtime:command'
function fixture(handler,select){
  const window={webContents:{},selectBrowserTab:select??function(target){return target}}
  const original=handler??function(event,token,command){assert.equal(token,'token');return window.selectBrowserTab(command.target)}
  const ipcMain={_invokeHandlers:new Map([[channel,original]])}
  return {window,ipcMain,original,invoke:(command,sender=window.webContents)=>ipcMain._invokeHandlers.get(channel)({sender},'token',command)}
}
test('observes only owned selection commands and restores original methods',async()=>{
  const f=fixture(),select=f.window.selectBrowserTab,p=installWindowSelectionTiming(f.ipcMain,f.window)
  const target={tabId:5};assert.equal(await f.invoke({type:'select',target}),target)
  assert.deepEqual(p.snapshot().events.map(e=>e.kind),['native-select-call','main-selection-handler'])
  assert.equal(p.snapshot().inFlight,0)
  assert(!JSON.stringify(p.snapshot()).includes('tabId'))
  assert.equal(p.cleanup().restored,true);assert.equal(f.window.selectBrowserTab,select)
  assert.equal(f.ipcMain._invokeHandlers.get(channel),f.original)
  assert.equal(p.cleanup().alreadyCleaned,true)
})
test('forwards unrelated calls untouched and preserves synchronous and asynchronous errors',async()=>{
  const failure=new Error('same error'),f=fixture((_event,_token,command)=>{
    if(command.mode==='sync')throw failure
    if(command.mode==='async')return Promise.reject(failure)
    return 9
  }),p=installWindowSelectionTiming(f.ipcMain,f.window)
  assert.equal(f.invoke({type:'other'}),9);assert.equal(f.invoke({type:'select'},{}),9)
  assert.equal(p.snapshot().count,0)
  assert.throws(()=>f.invoke({type:'select',mode:'sync'}),error=>error===failure)
  await assert.rejects(f.invoke({type:'select',mode:'async'}),error=>error===failure)
  assert.equal(p.snapshot().events.filter(e=>e.failed).length,2);assert.equal(p.snapshot().inFlight,0)
  p.cleanup()
})
test('bounds samples, preserves native errors and does not overwrite later observers',()=>{
  const failure=new Error('native'),f=fixture(undefined,()=>{throw failure}),p=installWindowSelectionTiming(f.ipcMain,f.window,1)
  assert.throws(()=>f.invoke({type:'select'}),e=>e===failure)
  assert.equal(p.snapshot().count,2);assert.equal(p.snapshot().omitted,1)
  const next=()=>{};f.window.selectBrowserTab=next;f.ipcMain._invokeHandlers.set(channel,next)
  assert.equal(p.cleanup().restored,false)
  assert.equal(p.cleanup().restored,false)
  assert.equal(f.window.selectBrowserTab,next);assert.equal(f.ipcMain._invokeHandlers.get(channel),next)
})
test('works serialized in the main-process global environment and removes inherited-method wrappers',async()=>{
  const f=fixture(),original=f.window.selectBrowserTab
  delete f.window.selectBrowserTab;Object.setPrototypeOf(f.window,{selectBrowserTab:original})
  const install=runInNewContext('('+installWindowSelectionTiming.toString()+')',{performance})
  const p=install(f.ipcMain,f.window)
  assert.equal(await f.invoke({type:'select',target:3}),3)
  assert.equal(p.cleanup().restored,true)
  assert.equal(Object.hasOwn(f.window,'selectBrowserTab'),false)
  assert.equal(f.window.selectBrowserTab,original)
})
