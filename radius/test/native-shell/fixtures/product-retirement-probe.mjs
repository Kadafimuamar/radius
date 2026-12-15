import assert from 'node:assert/strict';
import { log } from 'node:console';

/** Passive product state only. Do not clear pending submissions to qualify a host.
 * This function is also serialized into the isolated packaged renderer. */
export function exercisePassiveRetirementDraft(store, { profileId, tabId, initialize = false }) {
  if (typeof profileId !== 'string' || !profileId.trim() || !Number.isSafeInteger(tabId) || tabId <= 0)
    throw new Error('An authorized profile and native tab ID are required');
  const scopeId = `no-project:${profileId.trim()}:${tabId}`;
  const conversationId = 'chat:passive-retirement-fixture';
  const fields = ['pendingSeedByBrowserTabId', 'pendingSeedHtmlContentByBrowserTabId',
    'pendingSeedMentionContextsByBrowserTabId', 'pendingSeedImageAttachmentsByBrowserTabId'];
  const pendingCount = state => fields.reduce((count, key) => count +
    Object.values(state[key]).filter(value => Array.isArray(value) ? value.length > 0 : Boolean(value)).length, 0);
  const find = state => [state.conversationsByScopeId, state.conversationHistoryByScopeId]
    .flatMap(buckets => Object.values(buckets).flat()).filter(conversation => conversation.id === conversationId);
  if (initialize) {
    store.setState(previous => {
      if (pendingCount(previous)) throw new Error('Pending submission protects the host; fixture cannot consume it');
      if (find(previous).length || Object.hasOwn(previous.unavailableConversationsById ?? {}, conversationId))
        throw new Error('Retirement fixture must not overwrite an existing conversation');
      const conversation = { id: conversationId, label: 'Passive retirement fixture', createdAt: 1, lastUsedAt: 2,
        inputState: { inputValue: 'passive host draft 🌍', inputHtmlValue: '<b>passive host draft 🌍</b>' } };
      return { ...previous, conversationsByScopeId: { ...previous.conversationsByScopeId,
        [scopeId]: [...(previous.conversationsByScopeId[scopeId] ?? []), conversation] } };
    });
  }
  const state = store.getSnapshot(), matches = find(state);
  if (matches.length !== 1 || !state.conversationsByScopeId[scopeId]?.includes(matches[0]))
    throw new Error('Passive retirement fixture is missing, duplicated or in a different scope');
  return { scopeId, conversationId, inputState: matches[0].inputState, pendingCommandCount: pendingCount(state) };
}

/** Build exactly the expression used before and after the native cold lifetime. */
export function buildRetirementDraftExpression({ asset, exportName, tabId }, initialize) {
  if (!/^renderer-chat-host-store-[A-Za-z0-9_-]+\.js$/.test(asset)
    || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exportName) || !Number.isSafeInteger(tabId) || tabId <= 0)
    throw new Error('Invalid packaged owner identity');
  return `(async()=>{
    const scope=(await window.browserShell.profiles.getCurrentProfile()).hostCheckpointScope;
    if(!scope)throw Error('Product checkpoint scope is not authorized');
    const module=await import(new URL(${JSON.stringify('./assets/' + asset)},location.href).href);
    const draft=(${exercisePassiveRetirementDraft.toString()})(module[${JSON.stringify(exportName)}],
      {profileId:scope.profileId,tabId:${tabId},initialize:${Boolean(initialize)}});
    return {origin:performance.timeOrigin,draft,scope,recovery:window.browserShell.hostProductLifecycle.isRecovery,
      mounted:Boolean(document.querySelector("[data-native-browser-content-host]"))};
  })()`;
}


/** Order-independent, bounded observation of real native policy progress.
 * Each eligible host needs a shared memory sample, and ordinary tab reclaim can
 * precede host reclaim. Allow two extra two-minute sample periods, not a forced
 * discard or a shortened production visibility grace. */
export function createAutomaticRetirementMonitor(windowIds, startedAt) {
  assert(windowIds.length >= 2 && new Set(windowIds).size === windowIds.length,
    'Automatic regression requires multiple distinct registered hosts');
  let eligibleAt;
  const hardDeadline = startedAt + 22 * 60000;
  const sampleAllowanceMs = (windowIds.length + 2) * 2 * 60000 + 60000;
  return (value, now) => {
    const hosts = windowIds.map(id => value.hosts.find(host => host.windowId === id));
    const checkpointed = hosts.filter(host => host?.state.phase === 'checkpointed' && host.state.checkpointBytes > 0);
    const eligible = hosts.every(host => host && (host.state.phase === 'checkpointed' ||
      (host.state.phase === 'ready' && host.state.retirementBlocker === '')));
    if (eligible && eligibleAt === undefined) eligibleAt = now;
    return { complete: checkpointed.length === windowIds.length,
      checkpointedWindowIds: checkpointed.map(host => host.windowId), eligibleAt,
      samples: value.budget.samples, evaluations: value.budget.evaluations,
      deadline: Math.min(hardDeadline, eligibleAt === undefined ? hardDeadline : eligibleAt + sampleAllowanceMs) };
  };
}

/** Diagnostic of real packaged Radius callbacks and production registration.
 * The native test request uses ordinary eligibility/protection
 * checks and visibility grace; no clock, discard reason or permission override.
 * The optional constrained-budget scenario instead waits for native automatic
 * reclamation. Neither mode is physical-input or default-budget memory-saving
 * acceptance. */
export async function exerciseProductRetirement({ evaluate, until, pause, url, report, save, automaticBudgetMB }) {
  assert(automaticBudgetMB === undefined || automaticBudgetMB === 32, 'Only the explicit 32 MiB constrained-budget scenario is supported');
  const result = report.productRetirement = { passed: false, observations: [],
    mode: automaticBudgetMB ? 'automatic-budget' : 'test-request',
    scope: automaticBudgetMB
      ? 'Actual packaged product lifecycle and automatic native budget with an explicit test-only 32 MiB soft limit. Normal protection/grace and real shared memory samples; not a default-limit RSS or physical-pressure benchmark.'
      : 'Actual packaged product lifecycle with a passive host draft and retained native guest. Normal native protections; test-requested admission, not automatic pressure qualification.' };
  save();
  assert.equal(await evaluate('typeof globalThis.__commandObserver?.command'), 'function', 'Fixture must install its non-owning command observer');
  await evaluate(`(()=>{
    const {e}=globalThis.__memoryFixture,p=e.BrowserWindow.prototype,original=p.prepareBrowserWindowPresentation;
    globalThis.__productPreparations=[];
    const describe=w=>({id:w.id,url:w.webContents.getURL(),loading:w.webContents.isLoading(),
      bounds:w.getMainWebContentsViewBounds(),presentation:w.getBrowserViewportPresentation()});
    p.prepareBrowserWindowPresentation=function(target){
      const record={host:describe(this),source:describe(target),at:Date.now()};
      globalThis.__productPreparations.push(record);
      return original.call(this,target).then(value=>{record.value=value;record.after=describe(target);return value});
    };
  })()`);
  // This scenario qualifies retirement of an initialized product, not commands
  // issued while the first host is still importing/authenticating. Preserve the
  // separately recorded early-switch cancellation; do not retry that operation.
  result.initialReady = await until('initial product services and authorized scope', () => evaluate(`(async()=>{
    const {w}=globalThis.__memoryFixture;
    if(w.webContents.isLoading())return false;
    return await w.webContents.executeJavaScript('(async()=>Boolean(document.querySelector("[data-native-browser-content-host]")&&(await window.browserShell.profiles.getCurrentProfile()).hostCheckpointScope))()');
  })()`));
  save();
  const createSpace = async name => evaluate(`(async()=>{
    const {e,w}=globalThis.__memoryFixture;
    const event={sender:w.webContents,senderFrame:w.webContents.mainFrame};
    const created=await e.ipcMain._invokeHandlers.get('browser-shell:spaces:create')(event,
      {profileId:'default',name:${JSON.stringify(name)},color:'blue'},${JSON.stringify('retirement-' + name)});
    const presentation=w.getBrowserViewportPresentation();
    const source=e.BrowserWindow.fromId(presentation.activeSourceWindowId);
    if(!source||source===w)throw Error('New Space did not select a distinct native source');
    globalThis.__memoryFixture.w=source;
    return {spaceId:created.id,windowId:source.id,presentation};
  })()`);
  result.source = await createSpace('checkpoint-source');
  await until('source product services mounted', () => evaluate(`(async()=>{
    const {w}=globalThis.__memoryFixture;
    return !w.webContents.isLoading() && await w.webContents.executeJavaScript(
      'Boolean(document.querySelector("[data-native-browser-content-host]"))');
  })()`));
  await until('source native session subscription', () => evaluate('Boolean(globalThis.__commandObserver.token(globalThis.__memoryFixture.w))'));
  result.fixture = await evaluate(`(async()=>{
    const {e,w}=globalThis.__memoryFixture;
    const created=await globalThis.__commandObserver.command(w,{type:'capability',capability:'tab-creation',command:'open',
      argument:{url:${JSON.stringify(url + '?retirement-guest')},active:true,focus:'page'}});
    const fs=process.mainModule.require('node:fs'),path=process.mainModule.require('node:path');
    const assets=path.join(e.app.getAppPath(),'out/renderer/assets');
    const files=fs.readdirSync(assets).filter(name=>/^renderer-chat-host-store-.*\\.js$/.test(name));
    if(files.length!==1)throw Error('Cannot identify exact packaged chat owner');
    const source=fs.readFileSync(path.join(assets,files[0]),'utf8');
    const match=source.match(/rendererChatHostStore as ([A-Za-z_$][A-Za-z0-9_$]*)/);
    if(!match)throw Error('Cannot identify packaged owner export');
    globalThis.__productRetirement={window:w,tabId:created.tabId,asset:files[0],exportName:match[1]};
    return {windowId:w.id,tabId:created.tabId,asset:files[0],exportName:match[1]};
  })()`);
  // Logging only: correlate main-to-host messages with lifecycle phases.
  // A message observed during restore is not necessarily its initiating wake.
  // Preserve exact arguments and return values.
  await evaluate(`(()=>{
    const target=globalThis.__productRetirement.window.webContents;
    for(const method of ['send','postMessage']){
      const original=target[method];
      target[method]=function(...args){
        const state=this.getRestorableHostState();
        if(state.phase!=='ready')console.info('[retirement-delivery-diagnostic]',JSON.stringify({method,
          channel:args[0],phase:state.phase,checkpointBytes:state.checkpointBytes,queued:state.queuedOperations}));
        return original.apply(this,args);
      };
    }
  })()`);
  await until('guest document ready', () => evaluate(`(async()=>{
    const {window:w,tabId}=globalThis.__productRetirement;
    const guest=w.getBrowserTab(tabId)?.webContents;
    if(!guest||guest.isLoading())return false;
    return guest.executeJavaScript('Boolean(document.querySelector("#draft"))');
  })()`));
  // Script-assigned input values are not Chromium user edits. Use native input
  // before hiding the Space so ordinary automatic tab reclamation must respect
  // the same form protection as a real unsent user draft.
  await evaluate(`(async()=>{
    const f=globalThis.__productRetirement,guest=f.window.getBrowserTab(f.tabId).webContents;
    await guest.executeJavaScript('document.querySelector("#draft").focus()');
    // Creation already requested focus:'page'. Do not issue a second native
    // focus request that can race the following Space switch.
    for(const keyCode of 'retained guest draft')guest.sendInputEvent({type:'char',keyCode});
  })()`);
  await until('native input establishes the guest draft', () => evaluate(`(async()=>{
    const f=globalThis.__productRetirement,guest=f.window.getBrowserTab(f.tabId).webContents;
    return await guest.executeJavaScript('document.querySelector("#draft").value')==='retained guest draft';
  })()`));
  result.before = await evaluate(`(async()=>{
    const f=globalThis.__productRetirement,w=f.window;
    const guest=w.getBrowserTab(f.tabId).webContents;
    const draft=await guest.executeJavaScript('({draft:document.querySelector("#draft").value,origin:performance.timeOrigin})');
    const host=await w.webContents.executeJavaScript(${JSON.stringify(buildRetirementDraftExpression(result.fixture, true))});
    return {guestId:guest.id,draft,host,tabIds:w.getBrowserTabs().map(tab=>tab.id),guestResource:guest.getBrowserResourceState(),
      notifications:{separateSessions:w.webContents.session!==guest.session,
        hostPermission:await w.webContents.executeJavaScript('Notification.permission'),
        hostDefaults:w.webContents.session.getContentSettingsPrefs().defaults,
        websitePrefs:guest.session.getContentSettingsPrefs()}};
  })()`);
  assert.equal(result.before.notifications.separateSessions, true);
  assert.equal(result.before.notifications.hostPermission, 'denied');
  assert.equal(result.before.notifications.hostDefaults.notifications, 'block');
  assert(result.before.guestResource.cannotDiscardReasons.includes("The user has edited the tab's content"),
    'The retained guest must have genuine native user-edit protection, not only a script-assigned draft');
  assert.equal(result.before.host.scope.spaceId, result.source.spaceId);
  assert.equal(result.before.host.draft.pendingCommandCount, 0);
  assert.equal(result.before.host.draft.inputState.inputValue, 'passive host draft 🌍');
  result.destination = await createSpace('checkpoint-destination');
  await until('destination mounted', () => evaluate(`(async()=>{
    const {w}=globalThis.__memoryFixture;
    return !w.webContents.isLoading() && await w.webContents.executeJavaScript(
      'Boolean(document.querySelector("[data-native-browser-content-host]"))');
  })()`));
  result.registration = await evaluate(`(()=>{
    const w=globalThis.__productRetirement.window;
    const state=w.webContents.getRestorableHostState();
    return {registered:state.registered,state,resource:w.webContents.getBrowserResourceState()};
  })()`);
  assert.equal(result.registration.registered, true, 'Production Radius must register its authorized native source without fixture assistance');
  save();
  const read = () => evaluate(`(()=>{
    const c=globalThis.__productRetirement.window.webContents;
    const e=globalThis.__memoryFixture.e;
    return {state:c.getRestorableHostState(),resource:c.getBrowserResourceState(),budget:e.app.getBrowserResourceBudget(),
      hosts:e.BrowserWindow.getAllWindows().map(w=>({windowId:w.id,state:w.webContents.getRestorableHostState(),
        resource:w.webContents.getBrowserResourceState()})).filter(w=>w.state.registered)};
  })()`);
  const settled = await until('native source preparation activity settles', async () => {
    const value = await read();
    if(value.resource.hasPendingHostActivity)return false;
    return value;
  }, 45000);
  result.observations.push({ at: new Date().toISOString(), ...settled }); save();
  assert.equal(settled.state.retirementBlocker, 'discard-policy', 'Unexpected native retirement prerequisite; do not bypass it');
  assert.deepEqual(settled.state.cannotDiscardReasons, ['Tab is recently visible'], 'A permission/media/other protection cannot be treated as just a clock');
  if (automaticBudgetMB) {
    result.budgetConfiguration = await evaluate(`(()=>{
      const app=globalThis.__memoryFixture.e.app,previous=app.getBrowserResourceBudget();
      app.setBrowserResourceBudget({memoryLimitMB:${automaticBudgetMB}});
      return {previous,current:app.getBrowserResourceBudget()};
    })()`);
    assert.equal(result.budgetConfiguration.current.enabled, true, 'Do not override a disabled native budget or Memory Saver preference');
    assert.equal(result.budgetConfiguration.current.memoryLimitMB, automaticBudgetMB);
    save();
  }
  const startedAt = Date.now();
  const deadline = startedAt + 710000;
  const automaticWindowIds = automaticBudgetMB ? settled.hosts
    .filter(host => host.windowId !== result.destination.windowId).map(host => host.windowId) : [];
  if (automaticBudgetMB) assert(automaticWindowIds.includes(result.source.windowId));
  const automaticMonitor = automaticBudgetMB ? createAutomaticRetirementMonitor(automaticWindowIds, startedAt) : null;
  result.automaticWindowIds = automaticWindowIds;
  let lastObservation = 0;
  let requestedAdmission = false;
  while (true) {
    const value = await read();
    const progress = automaticMonitor?.(value, Date.now());
    if (progress) result.automaticProgress = progress;
    if (progress ? progress.complete : value.state.phase === 'checkpointed') { result.checkpoint = value; save(); break; }
    if (!automaticBudgetMB && !requestedAdmission && value.state.phase === 'ready') {
      requestedAdmission = await evaluate('globalThis.__productRetirement.window.webContents._requestRestorableHostRetirementForTesting()');
      if (requestedAdmission) {
        result.admittedAt = new Date().toISOString(); save();
      }
    }
    if (Date.now() - lastObservation >= 60000) {
      result.observations.push({ at: new Date().toISOString(), ...value });
      save(); lastObservation = Date.now();
      log(JSON.stringify({ retirement: value.state, at: new Date().toISOString() }));
    }
    if (Date.now() > (progress?.deadline ?? deadline)) {
      save();
      throw Error('Actual product hosts did not reach the required cold state: ' + JSON.stringify({ progress, ...value }));
    }
    await pause(1000);
  }
  assert(result.checkpoint.state.checkpointBytes > 0);
  // A transient checkpoint immediately followed by incidental recovery is not
  // a cold host. This observation delay is not an input or animation delay.
  await pause(1000);
  result.stableCheckpoint = await read(); save();
  assert.equal(result.stableCheckpoint.state.phase, 'checkpointed', 'The inactive host must remain cold before an explicit wake');
  assert(result.stableCheckpoint.state.checkpointBytes > 0);
  if (automaticMonitor) assert(automaticMonitor(result.stableCheckpoint, Date.now()).complete,
    'Multiple inactive hosts must remain cold simultaneously before explicit wake');
  result.checkpointGuest = await evaluate(`(async()=>{
    const f=globalThis.__productRetirement,t=f.window.getBrowserTab(f.tabId),guest=t.webContents;
    return {guestId:guest.id,tabIds:f.window.getBrowserTabs().map(tab=>tab.id),
      draft:await guest.executeJavaScript('({draft:document.querySelector("#draft").value,origin:performance.timeOrigin})')};
  })()`);
  assert.equal(result.checkpointGuest.guestId, result.before.guestId);
  assert.deepEqual(result.checkpointGuest.draft, result.before.draft);
  assert.deepEqual(result.checkpointGuest.tabIds, result.before.tabIds);
  await evaluate(`(()=>{const f=globalThis.__productRetirement;f.wake={settled:false};
    f.window.webContents.wakeRestorableHost().then(()=>{f.wake={settled:true,success:true}},error=>{f.wake={settled:true,success:false,error:String(error)}});})()`);
  result.wake = await until('actual product restoration acknowledgement', () => evaluate('globalThis.__productRetirement.wake.settled?globalThis.__productRetirement.wake:false'), 90000);
  save(); assert.equal(result.wake.success, true, result.wake.error);
  result.after = await evaluate(`(async()=>{
    const f=globalThis.__productRetirement,w=f.window,guest=w.getBrowserTab(f.tabId).webContents;
    const host=await w.webContents.executeJavaScript(${JSON.stringify(buildRetirementDraftExpression(result.fixture, false))});
    return {host,state:w.webContents.getRestorableHostState(),guestId:guest.id,tabIds:w.getBrowserTabs().map(tab=>tab.id),
      notifications:{hostPermission:await w.webContents.executeJavaScript('Notification.permission'),
        websitePrefs:guest.session.getContentSettingsPrefs()},
      draft:await guest.executeJavaScript('({draft:document.querySelector("#draft").value,origin:performance.timeOrigin})')};
  })()`);
  assert.notEqual(result.after.host.origin, result.before.host.origin);
  assert.equal(result.after.host.recovery, true); assert.equal(result.after.host.mounted, true);
  for (const key of ['draft', 'scope']) assert.deepEqual(result.after.host[key], result.before.host[key], key);
  for (const key of ['guestId', 'draft', 'tabIds']) assert.deepEqual(result.after[key], result.before[key], key);
  assert.equal(result.after.state.phase, 'ready'); assert.equal(result.after.state.checkpointBytes, 0);
  assert.equal(result.after.notifications.hostPermission, 'denied');
  assert.deepEqual(result.after.notifications.websitePrefs, result.before.notifications.websitePrefs,
    'Website notification and other content settings must survive host retirement unchanged');
  if (automaticBudgetMB) {
    assert(result.checkpoint.budget.reclaimAttempts > result.budgetConfiguration.previous.reclaimAttempts,
      'Automatic retirement must follow fresh native budget evaluation');
    result.restoredBudget = await evaluate(`(()=>{
      const app=globalThis.__memoryFixture.e.app;
      app.setBrowserResourceBudget({memoryLimitMB:${result.budgetConfiguration.previous.automatic ? 0 : result.budgetConfiguration.previous.memoryLimitMB}});
      return app.getBrowserResourceBudget();
    })()`);
    assert.equal(result.restoredBudget.memoryLimitMB, result.budgetConfiguration.previous.memoryLimitMB);
    assert.equal(result.restoredBudget.automatic, result.budgetConfiguration.previous.automatic);
  }
  result.passed = true; save();
}
