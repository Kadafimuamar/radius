import assert from 'node:assert/strict'
import { createHash, webcrypto } from 'node:crypto'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import { readChatSurfaceState, readChatAttachmentHashes, assertChatSurfaceRoundTrip, assertChatSurfaceColdUndo, chatSurfaceStateSeed } from './fixtures/chat-surface-state-probe.mjs'

test('the three runtime surfaces use distinct backward selections and historical scroll positions',()=>{
  const seeds=[0,1,2].map(chatSurfaceStateSeed)
  assert.deepEqual(seeds.map(seed=>seed.selection),[{anchor:120,focus:60},{anchor:160,focus:80},{anchor:200,focus:100}])
  assert.equal(new Set(seeds.map(seed=>seed.scrollFraction)).size,3)
  assert(seeds.every(seed=>seed.scrollFraction>0&&seed.scrollFraction<1))
  for(const index of [-1,3,0.5,NaN]) assert.throws(()=>chatSurfaceStateSeed(index))
})

function surface() {
  const dom = new JSDOM(`<div data-chat-input-shell><span data-attachment-card-title>state-fixture-a.txt</span>
    <div contenteditable="true">prefix<b>🌍 marked words</b> suffix</div></div>
    <div data-streaming-style-part="chat-scroll-container"><article data-message-key="original">Old output</article></div>`,
  { url:'https://fixture.test/?id=conversation&surfaceId=surface-a' })
  const { document, localStorage }=dom.window
  const editor=document.querySelector('[contenteditable]')!
  const node=editor.querySelector('b')!.firstChild!
  document.getSelection()!.setBaseAndExtent(node,10,node,3)
  const scroller=document.querySelector('[data-streaming-style-part]') as HTMLElement
  scroller.scrollTop=200
  Object.defineProperties(scroller,{scrollHeight:{value:1000},clientHeight:{value:300}})
  scroller.getBoundingClientRect=()=>({top:100,bottom:400}) as DOMRect
  const row=document.querySelector('[data-message-key]') as HTMLElement
  row.getBoundingClientRect=()=>({top:90,bottom:180}) as DOMRect
  localStorage.setItem('browser-shell.chat.page-state.v1:'+encodeURIComponent('surface-a\0conversation'),JSON.stringify({
    chatId:'conversation',composer:{draft:editor.textContent,imageAttachments:[{id:'file-a',originalName:'state-fixture-a.txt',mimeType:'text/plain',size:7}]},
  }))
  const capture=(anchorKey?:string)=>structuredClone(runInNewContext(`(${readChatSurfaceState.toString()})(input)`,{
    document,localStorage,location:dom.window.location,URL,performance:{timeOrigin:123},
    input:{conversationId:'conversation',surfaceId:'surface-a',anchorKey},
  }))
  return {dom,editor,node,scroller,row,capture}
}

test('serialized surface observation preserves a backward UTF-16 selection and reads without changing focus or scroll',()=>{
  const f=surface()
  try {
    const focused=f.dom.window.document.activeElement
    const actual=f.capture()
    assert.deepEqual(actual.selection,{anchor:16,focus:9})
    assert.equal(actual.draft,'prefix🌍 marked words suffix')
    assert.equal(actual.scroll.anchorKey,'original')
    assert.equal(actual.scroll.anchorOffset,-10)
    assert.deepEqual(actual.attachmentTitles,['state-fixture-a.txt'])
    assert.equal(actual.attachments[0].id,'file-a')
    assert.equal(f.dom.window.document.activeElement,focused)
    assert.equal(f.scroller.scrollTop,200)
    assert.deepEqual(f.capture().selection,actual.selection)
  } finally { f.dom.window.close() }
})

test('surface reader rejects foreign routing and does not replace an unmounted historical anchor',()=>{
  const f=surface()
  try {
    assert.throws(()=>f.capture('missing'),/not mounted/)
    f.dom.reconfigure({url:'https://fixture.test/?id=other&surfaceId=surface-a'})
    assert.throws(()=>f.capture(),/Wrong conversation/)
  } finally { f.dom.window.close() }
})

test('warm state qualification rejects lost text, selection, attachment identity or content and scroll jumps',()=>{
  const f=surface()
  try {
    const before={...f.capture(),attachmentHashes:[{id:'file-a',bytes:7,sha256:'expected'}]}
    assert.doesNotThrow(()=>assertChatSurfaceRoundTrip(before,structuredClone(before)))
    for(const [key,value] of Object.entries({conversationId:'other',surfaceId:'other',origin:456,draft:'lost',storedDraft:'lost',
      selection:{anchor:16,focus:16},attachments:[],attachmentTitles:['state-fixture-b.txt'],
      attachmentHashes:[{id:'file-a',bytes:7,sha256:'wrong'}]}))
      assert.throws(()=>assertChatSurfaceRoundTrip(before,{...before,[key]:value}),/Surface state changed/)
    assert.throws(()=>assertChatSurfaceRoundTrip(before,{...before,scroll:{...before.scroll,anchorKey:'other'}}),/different message/)
    assert.throws(()=>assertChatSurfaceRoundTrip(before,{...before,scroll:{...before.scroll,anchorOffset:0}}),/two CSS pixels/)
    assert.throws(()=>assertChatSurfaceRoundTrip(before,{...before,scroll:{...before.scroll,anchorOffset:NaN}}))
    assert.doesNotThrow(()=>assertChatSurfaceRoundTrip(before,{...before,scroll:{...before.scroll,anchorOffset:-8.5,top:300}}))
    const collapsed={...before,selection:{anchor:1,focus:1}}
    assert.throws(()=>assertChatSurfaceRoundTrip(collapsed,collapsed),/noncollapsed/)
  } finally { f.dom.window.close() }
})

test('attachment reader uses only a readonly transaction and verifies the actual stored blob bytes',async()=>{
  type RecordValue={id:string;blob:Blob}
  type ReadRequest={result:RecordValue|undefined;onsuccess?:()=>void}
  type Transaction={objectStore:()=>{get:(id:string)=>ReadRequest};oncomplete?:()=>void}
  type Database={close:()=>void;transaction:(name:string,mode:string)=>Transaction}
  type OpenRequest={result:Database;onsuccess?:()=>void}
  const bytes='distinct attachment 🌍', reads:string[]=[]
  let closed=0
  const records=new Map([['file-a',{id:'file-a',blob:new Blob([bytes])}]])
  const indexedDB={databases:async()=>[{name:'browser-shell-chat-images'}],open:()=>{
    const request:OpenRequest={result:{close:()=>{closed++},transaction:(name:string,mode:string)=>{
      assert.equal(name,'attachments');assert.equal(mode,'readonly')
      const transaction:Transaction={objectStore:()=>({get:(id:string)=>{
        reads.push(id);const item:ReadRequest={result:records.get(id)}
        queueMicrotask(()=>{item.onsuccess!();transaction.oncomplete!()})
        return item
      }})}
      return transaction
    }}}
    queueMicrotask(()=>request.onsuccess!())
    return request
  }}
  const result=await runInNewContext(`(${readChatAttachmentHashes.toString()})(['file-a'])`,{indexedDB,crypto:webcrypto,setTimeout,clearTimeout})
  assert.deepEqual(structuredClone(result),[{id:'file-a',bytes:Buffer.byteLength(bytes),sha256:createHash('sha256').update(bytes).digest('hex')}])
  assert.deepEqual(reads,['file-a']);assert.equal(closed,1)
})

test('cold undo requires a new document without relaxing any draft, attachment, selection or scroll checks',()=>{
  const f=surface()
  try {
    const before={...f.capture(),attachmentHashes:[{id:'file-a',bytes:7,sha256:'expected'}]}
    const after={...structuredClone(before),origin:before.origin+1000}
    assert.doesNotThrow(()=>assertChatSurfaceColdUndo(before,after))
    assert.throws(()=>assertChatSurfaceColdUndo(before,before),/later document/)
    assert.throws(()=>assertChatSurfaceColdUndo(before,{...after,draft:''}),/Surface state changed/)
    assert.throws(()=>assertChatSurfaceColdUndo(before,{...after,selection:{anchor:null,focus:null}}),/Surface state changed/)
    assert.throws(()=>assertChatSurfaceColdUndo(before,{...after,attachments:[]}),/Surface state changed/)
    assert.throws(()=>assertChatSurfaceColdUndo(before,{...after,scroll:{...after.scroll,anchorOffset:99}}),/two CSS pixels/)
  } finally {f.dom.window.close()}
})

test('attachment reader refuses to create a missing cache or fabricate an attachment',async()=>{
  const indexedDB={databases:async()=>[],open:()=>{throw Error('Must not create database')}}
  await assert.rejects(runInNewContext(`(${readChatAttachmentHashes.toString()})(['missing'])`,{indexedDB}),/does not exist/)
})

test('timed-out attachment inspection closes a late database without starting a transaction',async()=>{
  let closed=0,cancelled=false
  const request:{result:{close:()=>void;transaction:()=>never};onsuccess?:()=>void}={result:{
    close:()=>{closed++},transaction:()=>{throw Error('Late read must not start a transaction')},
  }}
  const indexedDB={databases:async()=>[{name:'browser-shell-chat-images'}],open:()=>request}
  await assert.rejects(runInNewContext(`(${readChatAttachmentHashes.toString()})(['file-a'])`,{
    indexedDB,setTimeout:(callback:()=>void)=>{queueMicrotask(callback);return 7},
    clearTimeout:(id:number)=>{assert.equal(id,7);cancelled=true},
  }),/timed out/)
  request.onsuccess!()
  assert.equal(closed,1);assert(cancelled)
})
