import assert from 'node:assert/strict';

// Main-world document-start instrumentation forwards Storage writes unchanged.
// Only disposable VM localStorage is seeded; no native tab state is fabricated.
function instrument({ count, liveIds, orphanIds }) {
  if (window !== window.top) return;
  const extrasKey = 'browser-shell.tab-extras.v1', hostKey = 'browser-shell.chat.host.v2';
  const set = Storage.prototype.setItem, get = Storage.prototype.getItem;
  const read = key => JSON.parse(get.call(localStorage, key) || '{}');
  const seeded = read(extrasKey);
  for (const id of liveIds) seeded[id] = { ...seeded[id], profileId: 'default' };
  for (const id of orphanIds) seeded[id] = { profileId: 'default' };
  set.call(localStorage, extrasKey, JSON.stringify(seeded));
  const host = read(hostKey);
  host.tabExtrasById = { ...host.tabExtrasById };
  for (const id of orphanIds) host.tabExtrasById[id] = { profileId: 'default' };
  set.call(localStorage, hostKey, JSON.stringify(host));
  const remaining = data => orphanIds.reduce((n, id) => n + Number(Object.hasOwn(data, id)), 0);
  const state = window.__orphanPruneProbe = { count, liveIds, orphanIds, seeded: remaining(seeded), writes: [], hostWrites: 0 };
  Storage.prototype.setItem = function(key, value) {
    const track = this === localStorage && key === extrasKey;
    const before = track ? remaining(read(extrasKey)) : null;
    const result = set.call(this, key, value);
    if (track) state.writes.push({ before, after: remaining(read(extrasKey)), bytes: new TextEncoder().encode(String(value)).byteLength });
    if (this === localStorage && key === hostKey) state.hostWrites++;
    return result;
  };
}

export async function exerciseOrphanPrune({ evaluate, until, report, save, expectedMode }) {
  assert.ok(['batch', 'per-entry'].includes(expectedMode));
  const rows = [];
  report.orphanPrune = { passed: false, expectedMode, rows,
    scope: 'Real packaged host reload with document-start storage instrumentation; synthetic stale product IDs, native live membership unchanged. Not latency or cold-retirement evidence.' };
  await evaluate(`(()=>{const {w}=globalThis.__memoryFixture;if(w.webContents.debugger.isAttached())throw Error('Debugger already owned');w.webContents.debugger.attach('1.3');})()`);
  try {
    await evaluate(`globalThis.__memoryFixture.w.webContents.debugger.sendCommand('Page.enable')`);
    for (const count of [1, 30, 70, 500]) {
      const membership = await evaluate(`(()=>{const {w}=globalThis.__memoryFixture;return {windowId:w.id,ids:w.getBrowserTabs().map(t=>t.id),active:w.getActiveBrowserTabId()};})()`);
      assert.ok(membership.ids.length > 0);
      const orphanIds = Array.from({ length: count }, (_, i) => 1000000000 + i);
      assert.ok(orphanIds.every(id => !membership.ids.includes(id)));
      const source = `(${instrument.toString()})(${JSON.stringify({ count, liveIds: membership.ids, orphanIds })})`;
      const installed = await evaluate(`globalThis.__memoryFixture.w.webContents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument',{source:${JSON.stringify(source)}})`);
      assert.ok(installed.identifier);
      try {
        await evaluate(`globalThis.__memoryFixture.w.webContents.reload()`);
        const row = await until('packaged orphan reconciliation at ' + count, () => evaluate(`(async()=>{
          const {w}=globalThis.__memoryFixture;
          const product=await w.webContents.executeJavaScript(${JSON.stringify(`(()=>{
            const p=window.__orphanPruneProbe;
            if(!p || p.count!==${count} || !document.querySelector('[data-native-browser-content-host]'))return false;
            const records=window.__radiusChatHostTabStatePrunes??[];
            const prune=records.find(r=>r.drop.filter(d=>p.orphanIds.includes(d.browserTabId)).length===p.count);
            if(!prune)return false;
            const extras=JSON.parse(localStorage.getItem('browser-shell.tab-extras.v1')||'{}');
            const host=JSON.parse(localStorage.getItem('browser-shell.chat.host.v2')||'{}');
            return {...p,records,remaining:p.orphanIds.filter(id=>Object.hasOwn(extras,id)),
              remainingHost:p.orphanIds.filter(id=>Object.hasOwn(host.tabExtrasById??{},id)),
              liveRetained:p.liveIds.every(id=>extras[id]?.profileId==='default')};
          })()`)});
          if(!product)return false;
          return {...product,nativeIds:w.getBrowserTabs().map(t=>t.id),nativeActive:w.getActiveBrowserTabId(),windowId:w.id};
        })()`), 60000);
        assert.equal(row.seeded, count);
        assert.deepEqual(row.remaining, []);
        assert.deepEqual(row.remainingHost, []);
        assert.equal(row.liveRetained, true);
        assert.deepEqual(row.nativeIds, membership.ids);
        assert.equal(row.nativeActive, membership.active);
        assert.equal(row.windowId, membership.windowId);
        row.pruneWrites = row.writes.filter(write => write.after < write.before).length;
        assert.equal(row.pruneWrites, expectedMode === 'batch' ? 1 : count);
        rows.push(row); save();
      } finally {
        await evaluate(`globalThis.__memoryFixture.w.webContents.debugger.sendCommand('Page.removeScriptToEvaluateOnNewDocument',{identifier:${JSON.stringify(installed.identifier)}})`);
      }
    }
    report.orphanPrune.passed = true;
    save();
  } finally {
    await evaluate(`globalThis.__memoryFixture.w.webContents.debugger.detach()`);
  }
}
