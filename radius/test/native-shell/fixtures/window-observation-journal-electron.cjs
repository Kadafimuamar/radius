const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { BrowserWindowSession, electronWindowDriver, MainAppKitAdapter } = require('./switch-runtime.cjs');
if (!process.env.PERF_PROFILE || !process.env.PERF_OUTPUT) throw Error('Isolated profile/output required');
if (!/^VirtualMac/.test(execFileSync('/usr/sbin/sysctl', ['-n', 'hw.model'], { encoding: 'utf8' }).trim())) {
  throw Error('This runtime qualification requires the dedicated Tart VM');
}
app.setPath('userData', process.env.PERF_PROFILE);
app.on('window-all-closed', event => event.preventDefault());
app.whenReady().then(async () => {
  app.dock?.hide();
  const window = new BrowserWindow({ show: false,
    browserTabSessionWindow: { version: 3, activeTabId: '0', groups: [],
      tabs: Array.from({ length: 70 }, (_, i) => ({ id: String(i), url: 'about:blank' })) },
    browserTabSessionOptions: { partition: 'journal-radius-consumer', maxTabs: 70, deferUntilWindowActivation: true },
  });
  const ids = window.getBrowserTabIds();
  // Warm the two target pages before measuring observation cardinality.
  for (const id of ids.slice(0, 2)) {
    assert.equal(window.selectBrowserTab({ kind: 'tab', tabId: id }).success, true);
    await delay(150);
  }
  const driver = electronWindowDriver(window, { newTabOptions: () => ({}), confirmBeforeUnload: async () => false });
  let reads = 0, writes = 0, state;
  const observations = [];
  driver.read = () => { throw Error('The journal consumer must not use a full-model driver read'); };
  const observe = window.getBrowserTabObservation.bind(window);
  window.getBrowserTabObservation = (...args) => {
    const value = observe(...args);
    reads++;
    observations.push({ kind: value.kind, states: value.states?.map(row => row.id), layout: Boolean(value.layout) });
    return value;
  };
  const session = new BrowserWindowSession(driver);
  session.start();
  const publish = next => { JSON.stringify(next); state = next; writes++; return true; };
  const adapter = new MainAppKitAdapter(session, { show: publish, update: publish, hide: () => true },
    () => ({ shellId: 'journal-consumer', profileName: 'Test', dark: false, privateWindow: false, accentColor: '#4285f4' }));
  adapter.start();
  adapter.present(structuredClone(state));
  assert.equal(session.getSnapshot().model.ids.length, 70);
  const selectionStart = observations.length;
  for (let i = 0; i < 20; i++) {
    const target = ids[i % 2];
    await session.execute({ type: 'select', target: { kind: 'tab', tabId: target }, focus: 'preserve' });
    assert.deepEqual(session.getSnapshot().model, window.getBrowserTabModelSnapshot());
    assert.equal(state.activeTabId, target);
    const beforeEchoWrite = writes;
    adapter.present({ ...structuredClone(state), revision: 1000 + i });
    assert.equal(writes, beforeEchoWrite, 'Renderer echoes must not repeat native bridge writes');
  }
  const selection = observations.slice(selectionStart);
  assert.ok(selection.length >= 20);
  assert.ok(selection.every(value => value.kind === 'delta' && value.states.length <= 2),
    'Warm selection must not serialize unrelated records or recover full snapshots');
  await delay(200); session.synchronize();
  const beforeEcho = reads;
  for (let i = 0; i < 20; i++) window.emit('browser-tab-model-changed', {});
  assert.equal(reads, beforeEcho, 'Unchanged echoes must not query native observations');
  const before = session.getSnapshot().model;
  window.setBrowserTabMuted(ids[2], true);
  session.synchronize();
  assert.ok(reads > beforeEcho, 'Same-revision metadata must invalidate the observation token');
  assert.deepEqual(observations.at(-1), { kind: 'delta', states: [ids[2]], layout: false });
  assert.deepEqual(session.getSnapshot().model, window.getBrowserTabModelSnapshot());
  assert.equal(session.getSnapshot().model.states[69], before.states[69]);
  const retained = session.getSnapshot().model.states[69];
  assert.equal(window.closeBrowserTab(ids[4]), true);
  session.synchronize();
  assert.equal(observations.at(-1).kind, 'delta', 'Known close edges must not serialize the full window');
  assert.ok(observations.at(-1).states.length <= 2);
  assert.equal(session.getSnapshot().model.states.find(tab => tab.id === ids[69]), retained);
  assert.deepEqual(session.getSnapshot().model, window.getBrowserTabModelSnapshot());
  const created = window.createBrowserTab({ url: 'about:blank', partition: 'journal-radius-consumer', active: false });
  session.synchronize();
  assert.equal(observations.at(-1).kind, 'delta', 'Known create edges must use a structural envelope');
  assert.ok(observations.at(-1).states.includes(created.id));
  assert.ok(observations.at(-1).states.length <= 3);
  assert.equal(session.getSnapshot().model.states.find(tab => tab.id === ids[69]), retained);
  assert.deepEqual(session.getSnapshot().model, window.getBrowserTabModelSnapshot());
  assert.equal(window.applyBrowserTabModelTransaction({
    operations: [{ type: 'moveTabs', wcIds: [ids[69]], toIndex: 1 }]
  }).success, true);
  session.synchronize();
  assert.equal(observations.at(-1).kind, 'delta', 'Reordering must not force full metadata recovery');
  assert.equal(session.getSnapshot().model.ids[1], ids[69]);
  assert.equal(session.getSnapshot().model.states[1], retained);
  assert.deepEqual(session.getSnapshot().model, window.getBrowserTabModelSnapshot());
  // Exercise both delivery layers with the built-in fork store, not a mocked
  // projection: native command -> reentrant fresh read -> ordered AppKit events.
  const baseRevision = session.getSnapshot().revision;
  const reentrantRevisions = [];
  let reentrantActiveId, reentrantRan = false;
  const target = session.getSnapshot().model.activeTabId === ids[0] ? ids[1] : ids[0];
  const offCommand = session.subscribe(event => {
    if (event.type !== 'change' || reentrantRan) return;
    reentrantRan = true;
    assert.equal(window.selectBrowserTab({ kind: 'tab', tabId: target }).success, true);
    reentrantActiveId = session.synchronize().model.activeTabId;
  });
  const offOrder = session.subscribe(event => {
    if (event.type === 'change') reentrantRevisions.push(event.change.revision);
  });
  window.setBrowserTabMuted(ids[3], true);
  session.synchronize();
  assert.equal(reentrantActiveId, target, 'Subscriber synchronization must not return the pre-command native selection');
  assert.deepEqual(reentrantRevisions, [baseRevision + 1, baseRevision + 2]);
  assert.equal(state.activeTabId, target);
  assert.deepEqual(session.getSnapshot().model, window.getBrowserTabModelSnapshot());
  offCommand(); offOrder();
  adapter.dispose(); session.dispose(); window.destroy();
  writeFileSync(join(process.env.PERF_OUTPUT, 'switch-consumer.json'), JSON.stringify({ passed: true, reads, writes,
    observations, selectionDeltaCount: selection.length, echoReads: 0, reentrantActiveId, reentrantRevisions, versions: process.versions,
    radiusSource: process.env.PERF_RADIUS_SOURCE, scope: 'Native journal through Radius session and AppKit projection; no native AppKit paint measurement' }, null, 2));
  console.log('SWITCH_RADIUS_CONSUMER passed', JSON.stringify({ reads, writes }));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
