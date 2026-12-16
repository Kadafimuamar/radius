import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { installSyntheticRuntime, installScopedRuntimeHandler, packagedExport } from './packaged-heavy-chat-probe.mjs'
import { readChatSurfaceState, readChatAttachmentHashes, assertChatSurfaceRoundTrip, assertChatSurfaceColdUndo, chatSurfaceStateSeed } from './chat-surface-state-probe.mjs'

/** Separate correctness experiment; never changes the hash-matched heavy workload. */
export async function exercisePackagedChatSurfaceState({ evaluate, until, pause, report, save, sample, coldUndo = false }) {
  const config = { conversationIds:['surface-state-a','surface-state-b'], historyTurnsPerConversation:64,
    hz:20, durationSeconds:60 }
  const result = report.chatSurfaceState = { passed:false, config, seeded:[], roundTrips:[],
    scope:'Three actual chat pages, two sharing a conversation, with distinct surface IDs, drafts, files, backward selections and historical scroll anchors during two synthetic streams. Warm tab switching only; no retirement, live provider, combined-load or physical-frame claim.' }
  if (coldUndo) {
    result.coldUndo = { passed:false, roundTrips:[], scope:'Normal product close and Undo command with native cache-pressure test request between them. No direct page destruction or DOM restoration. A focused cold-restore correctness test, not automatic memory-pressure qualification.' }
    result.scope += ' Also checks cold Undo after streams finish; draft, file bytes, selection and historical scroll requirements are unchanged.'
  }
  const main = body => evaluate(`(async()=>{const {e,w}=globalThis.__memoryFixture;${body}})()`)
  const host = code => main(`return w.webContents.executeJavaScript(${JSON.stringify(code)});`)
  const page = (id, code) => main(`return e.webContents.fromId(${id}).executeJavaScript(${JSON.stringify(code)});`)
  const targets = [], debuggers = new Set()
  const capture = async (target, anchorKey) => {
    const snapshot = await page(target.pageId, `(${readChatSurfaceState.toString()})(${JSON.stringify({conversationId:target.conversationId,surfaceId:target.surfaceId,anchorKey})})`)
    snapshot.attachmentHashes = await page(target.pageId,
      `(${readChatAttachmentHashes.toString()})(${JSON.stringify(snapshot.attachments.map(file=>file.id))})`)
    return snapshot
  }
  try {
    await until('chat seeding bridge',()=>host('Boolean(window.__browserShellBenchmark?.seedChatConversation)'))
    result.runtime = await evaluate(`(${installSyntheticRuntime.toString()})(${JSON.stringify(config)},(${installScopedRuntimeHandler.toString()}))`)
    const modules = await main(`const fs=process.mainModule.require('node:fs'),p=process.mainModule.require('node:path');
      const dir=p.join(e.app.getAppPath(),'out/renderer/assets');
      const select=(prefix,name)=>{const names=fs.readdirSync(dir).filter(n=>n.startsWith(prefix+'-')&&n.endsWith('.js'));
        if(names.length!==1)throw Error('Ambiguous '+prefix);return {file:names[0],exportName:(${packagedExport.toString()})(fs.readFileSync(p.join(dir,names[0]),'utf8'),name)}};
      return {${coldUndo ? "client:select('window-session','getMainWindowClient')," : ''}service:select('browser-shell-queued-messages-store','BrowserShellStreamingSessionService'),
        context:select('renderer-window-context-store','getBrowserShellChatContext'),store:select('renderer-chat-host-store','rendererChatHostStore')};`)
    await host(`(async()=>{window.__surfaceHost={failures:[]};for(const [key,value]of Object.entries(${JSON.stringify(modules)}))
      window.__surfaceHost[key]=(await import('./assets/'+value.file))[value.exportName];return true})()`)
    for (const id of config.conversationIds)
      assert.equal(await main(`return __heavyRuntime.seed(${JSON.stringify(id)});`),config.historyTurnsPerConversation)
    const histories = new Set()
    for (const [index, conversationId] of ['surface-state-a','surface-state-a','surface-state-b'].entries()) {
      const surfaceId = 'chat-page:state-fixture-' + index
      const url = 'radius://chat/?id=' + conversationId + '&surfaceId=' + encodeURIComponent(surfaceId)
      const tabId = await host(`(()=>{const tab=window.webContents.createTab({url:'about:blank',active:true,reusePrewarmed:false});
        window.__browserShellBenchmark.seedChatConversation({browserTabId:tab.id,conversationId:${JSON.stringify(conversationId)},label:'State fixture ${index}'});
        window.webContents.fromId(tab.id).loadURL(${JSON.stringify(url)});return tab.id})()`)
      const pageId = await until('state fixture page',()=>main(`return e.webContents.getAllWebContents().find(c=>c.getURL()===${JSON.stringify(url)})?.id;`))
      const target = { tabId,pageId,conversationId,surfaceId,url,...chatSurfaceStateSeed(index) }
      targets.push(target)
      if(coldUndo) await main(`globalThis.__stateFixtureSessions??=new Map();
        __stateFixtureSessions.set(${JSON.stringify(surfaceId)},e.webContents.fromId(${pageId}).session);return true;`)
      await until('state fixture composer',()=>page(pageId,'Boolean(document.querySelector(\'[contenteditable="true"]\'))'))
      target.scope = await until('state fixture conversation context',()=>host(`(()=>{const h=window.__surfaceHost;
        const entry=Object.entries(h.store.getSnapshot().conversationsByScopeId).find(([,cs])=>cs.some(c=>c.id===${JSON.stringify(conversationId)}));
        return entry&&h.context(entry[0],${JSON.stringify(conversationId)})&&entry[0]})()`))
      if (!histories.has(conversationId)) {
        const persisted = await host(`(async()=>{const h=window.__surfaceHost,id=${JSON.stringify(conversationId)},scope=${JSON.stringify(target.scope)};
          const messages=Array.from({length:128},(_,i)=>({id:id+'-message-'+i,
            role:i%2?'assistant':'user',metadata:{activeTurnIndex:i>>1,turnId:id+'-history-'+(i>>1)},
            parts:[{type:'text',text:i%2?'History '+(i>>1)+': '+'historical text '.repeat(260):'Question '+(i>>1)}]}));
          const request={scopeId:scope,sessionId:id,persistenceRootPath:h.context(scope,id).identity.persistenceRootPath};
          await window.browserShell.saveChatHistory({...request,state:{messages,persistence:{updatedAt:Date.now()}}});
          const loaded=await window.browserShell.loadChatHistory(request);
          h.historyRequests??=new Map();h.historyRequests.set(id,request);
          h.service.getOrCreateSession(scope,id);h.service.setMessages(scope,id,loaded.messages);
          return loaded.messages.map(message=>message.id)})()`)
        assert.deepEqual(persisted,Array.from({length:128},(_,i)=>conversationId+'-message-'+i),
          'Cold restoration requires real durable history, not renderer-only setMessages')
        histories.add(conversationId)
      }
      target.draft = `Surface ${index} 👩‍💻 selection and attachments ` + 'draft '.repeat(5500)
      await page(pageId,`(()=>{const input=document.querySelector('[contenteditable="true"]');input.focus();document.execCommand('selectAll');
        document.execCommand('insertText',false,${JSON.stringify(target.draft)});return true})()`)
      await until('state draft acknowledged',async()=>await page(pageId,'document.querySelector(\'[contenteditable="true"]\').textContent')===target.draft)
      const filename = `state-fixture-${index}.txt`, contents = `Synthetic attachment ${index}: no user data.\nGreek α, emoji 🌍, distinct surface ownership.\n`
      target.fileSha256 = createHash('sha256').update(contents).digest('hex')
      const path = await main(`const fs=process.mainModule.require('node:fs'),p=process.mainModule.require('node:path');
        const dir=p.join(e.app.getPath('userData'),'state-fixture-files');fs.mkdirSync(dir,{recursive:true});
        const file=p.join(dir,${JSON.stringify(filename)});fs.writeFileSync(file,${JSON.stringify(contents)},{flag:'wx'});return file;`)
      await main(`const d=e.webContents.fromId(${pageId}).debugger;if(d.isAttached())throw Error('Unexpected debugger');d.attach('1.3');return true;`)
      debuggers.add(pageId)
      try {
        await main(`const d=e.webContents.fromId(${pageId}).debugger;const {root}=await d.sendCommand('DOM.getDocument');
          const {nodeId}=await d.sendCommand('DOM.querySelector',{nodeId:root.nodeId,selector:'input[type="file"][aria-label="Attach files"]'});
          if(!nodeId)throw Error('Missing real file input');await d.sendCommand('DOM.setFileInputFiles',{nodeId,files:[${JSON.stringify(path)}]});return true;`)
      } finally { await main(`e.webContents.fromId(${pageId}).debugger.detach();return true;`); debuggers.delete(pageId) }
      await until('attachment is rendered',()=>page(pageId,`[...document.querySelectorAll('[data-chat-input-shell] [data-attachment-card-title]')].some(n=>n.textContent===${JSON.stringify(filename)})`))
      // Seed nontrivial user state once, before leaving. Returning never repairs
      // selection or scrolling, unlike the primary typing/output experiment.
      await page(pageId,`(()=>{const input=document.querySelector('[contenteditable="true"]');input.focus();
        const walker=document.createTreeWalker(input,NodeFilter.SHOW_TEXT),points=[];let offset=0,node;
        while(node=walker.nextNode()){for(const target of [${target.selection.focus},${target.selection.anchor}])if(target>=offset&&target<=offset+node.length)points.push([target,node,target-offset]);offset+=node.length}
        const anchor=points.find(p=>p[0]===${target.selection.anchor}),focus=points.find(p=>p[0]===${target.selection.focus});if(!anchor||!focus)throw Error('Missing selection points');
        getSelection().setBaseAndExtent(anchor[1],anchor[2],focus[1],focus[2]);
        const s=document.querySelector('[data-streaming-style-part="chat-scroll-container"]');s.scrollTop=(s.scrollHeight-s.clientHeight)*${target.scrollFraction};return true})()`)
      await pause(200)
      target.before = await capture(target)
      assert.equal(target.before.draft,target.draft)
      assert.deepEqual(target.before.selection,target.selection)
      assert.deepEqual(target.before.attachmentTitles,[filename])
      assert.equal(target.before.attachments.length,1)
      assert.equal(target.before.attachments[0].name,filename)
      assert.equal(target.before.attachmentHashes[0].sha256,target.fileSha256)
      assertChatSurfaceRoundTrip(target.before,target.before)
      result.seeded.push({tabId,pageId,before:target.before});save()
    }
    assert.equal(new Set(targets.map(target=>JSON.stringify(target.before.selection))).size,3,
      'Each surface needs distinct selection targets to expose state leakage')
    assert.notEqual(targets[0].before.scroll.anchorKey,targets[1].before.scroll.anchorKey,
      'Two surfaces sharing a conversation need distinct historical anchors')
    for(const conversationId of config.conversationIds) {
      const target=targets.find(target=>target.conversationId===conversationId)
      await host(`(()=>{const h=window.__surfaceHost;void h.service.sendMessage(${JSON.stringify(target.scope)},${JSON.stringify(conversationId)},
        {text:'Synthetic state-preservation replay; no model call.'}).catch(error=>h.failures.push(String(error)));return true})()`)
    }
    await until('two synthetic streams attached',()=>main('const s=__heavyRuntime.state();return s.count===2&&s.continued===2;'))
    await main('__heavyRuntime.start();return true;')
    for(let iteration=0;iteration<12;iteration++) {
      const target=targets[iteration%targets.length]
      assert.equal(await host(`window.webContents.activateTab(${target.tabId}).success`),true)
      await until('native state page selected',()=>host(`window.webContents.tabStripStore.getSnapshot().activeTabId===${target.tabId}`))
      await pause(150)
      const runtime=await main('return __heavyRuntime.state();')
      assert(runtime.active===2&&runtime.tick>0&&!runtime.finishedAt,'State checks must overlap both streams')
      const after=await capture(target,target.before.scroll.anchorKey)
      result.roundTrips.push({iteration,tabId:target.tabId,tick:runtime.tick,after});save()
      assertChatSurfaceRoundTrip(target.before,after)
    }
    await until('state replay completed',()=>main('return __heavyRuntime.state().finishedAt;'),90000)
    result.replay=await main('return __heavyRuntime.verify();')
    assert.equal(result.replay.turns.length,2)
    assert.equal(result.replay.tick,config.hz*config.durationSeconds)
    result.failures=await host('window.__surfaceHost.failures')
    assert.deepEqual(result.failures,[])
    await sample('surface-state-streams-finished')
    if (coldUndo) {
      result.coldUndo.persistedHistory=[]
      for(const id of config.conversationIds) {
        const ids=await host(`(async()=>{const h=window.__surfaceHost;
          return (await window.browserShell.loadChatHistory(h.historyRequests.get(${JSON.stringify(id)}))).messages.map(m=>m.id)})()`)
        result.coldUndo.persistedHistory.push({conversationId:id,messageIds:ids});save()
        for(let i=0;i<128;i++) assert(ids.includes(id+'-message-'+i),
          'Seeded history must still be durable after streaming, before cold Undo')
      }
      for (const target of targets) {
        const originalPageId=target.pageId, originalTabId=target.tabId
        const closed=await host(`window.__surfaceHost.client().execute({type:'close',tabId:${originalTabId}})`)
        assert.equal(closed.closed,true,'Normal close must be accepted')
        await until('closed surface absent from native model',()=>main(`return !w.getBrowserTabs().some(tab=>tab.id===${originalTabId});`))
        await main(`const request=process._linkedBinding('electron_browser_web_contents')._requestLiveRestoreCachePressureForTesting;
          if(typeof request!=='function')throw Error('Compiled live undo pressure probe missing');request();return true;`)
        await until('native pressure evicted the closed page',()=>main(`return !e.webContents.fromId(${originalPageId});`))
        const restored=await host(`window.__surfaceHost.client().execute({type:'capability',capability:'recently-closed',command:'restore'})`)
        assert.equal(restored.restored,true,'Product Undo must restore its saved ledger entry')
        const identity=await until('cold undo creates the same routed surface',()=>main(`const tab=w.getBrowserTabs().find(tab=>tab.url===${JSON.stringify(target.url)});
          return tab?.webContents&&!tab.webContents.isLoading()?{tabId:tab.id,pageId:tab.webContents.id}:false;`))
        target.tabId=identity.tabId;target.pageId=identity.pageId
        await until('cold undo composer hydrated',()=>page(target.pageId,'Boolean(document.querySelector(\'[contenteditable="true"]\'))'))
        // A newly mounted composer precedes asynchronous history and file-card
        // hydration. Wait for real product content, never repair selection or
        // scrolling in the fixture or mistake an initial empty shell for the
        // restored user state. Missing persisted data still times out/fails.
        await until('cold undo draft, file card and transcript hydrated',()=>page(target.pageId,`(()=>{
          const editor=document.querySelector('[contenteditable="true"]');
          return editor?.textContent===${JSON.stringify(target.before.draft)}&&
            Boolean(document.querySelector('[data-message-key]'))&&
            [...document.querySelectorAll('[data-chat-input-shell] [data-attachment-card-title]')]
              .some(node=>node.textContent===${JSON.stringify(target.before.attachmentTitles[0])});})()`))
        const after=await capture(target)
        result.coldUndo.roundTrips.push({originalPageId,originalTabId,...identity,after});save()
        assertChatSurfaceColdUndo(target.before,after)
      }
      result.coldUndo.passed=true
    }
    result.passed=true
  } catch(error) {
    // Read only after the primary assertion has failed. Do not repair state,
    // retry the close/restore, or erase the original error with diagnostics.
    result.failureObservations=[]
    for(const target of targets) {
      const observation=await page(target.pageId,`(()=>{
        const editor=document.querySelector('[contenteditable="true"]');
        const key='browser-shell.chat.page-state.v1:'+encodeURIComponent(${JSON.stringify(target.surfaceId+'\u0000'+target.conversationId)});
        let stored;try{stored=JSON.parse(localStorage.getItem(key)||'null')}catch{}
        return {url:location.href,readyState:document.readyState,origin:performance.timeOrigin,
          editorPresent:Boolean(editor),draftLength:editor?.textContent?.length??null,
          draftMatches:editor?.textContent===${JSON.stringify(target.draft)},
          storedStatePresent:Boolean(stored),storedDraftLength:stored?.composer?.draft?.length??null,
          storedDraftMatches:stored?.composer?.draft===${JSON.stringify(target.draft)},
          storedAttachmentIds:stored?.composer?.imageAttachments?.map(item=>item.id)??[],
          attachmentTitles:[...document.querySelectorAll('[data-chat-input-shell] [data-attachment-card-title]')].map(node=>node.textContent),
          messageKeys:[...document.querySelectorAll('[data-message-key]')].slice(0,20).map(node=>node.getAttribute('data-message-key')),
          bodyTail:document.body.innerText.slice(-400)};})()`)
        .catch(failure=>({error:String(failure)}))
      const sameSession=coldUndo?await main(`return e.webContents.fromId(${target.pageId})?.session===globalThis.__stateFixtureSessions?.get(${JSON.stringify(target.surfaceId)});`).catch(()=>null):null
      result.failureObservations.push({tabId:target.tabId,pageId:target.pageId,surfaceId:target.surfaceId,sameSession,observation})
    }
    save()
    throw error
  } finally {
    for(const id of debuggers) await main(`const d=e.webContents.fromId(${id})?.debugger;if(d?.isAttached())d.detach();return true;`).catch(()=>{})
    result.runtimeCleanupSucceeded=await main('globalThis.__heavyRuntime?.cleanup();return true;').catch(()=>false)
    if(coldUndo) await main('delete globalThis.__stateFixtureSessions;return true;').catch(()=>{})
    save()
  }
  assert(result.runtimeCleanupSucceeded)
}
