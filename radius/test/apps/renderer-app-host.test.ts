import assert from 'node:assert/strict'
import test from 'node:test'
import type { RadiusAutomationCommand } from '@sandbox-technologies/radius-cli/protocol'
import { APP_DRAFT_UNAVAILABLE, RendererAppHost } from '../../src/renderer/features/tabs/runtime/renderer-app-host'
import type { TabManager } from '../../src/renderer/features/tabs/runtime/tab-manager'
import { RendererTabAutomationService } from '../../src/renderer/features/tabs/runtime/renderer-tab-automation-service'
import type { RadiusAutomationRendererRequest, RadiusAutomationRendererResponse } from '@sandbox-technologies/radius-cli/protocol'
import type { TabWorkspaceModel } from '../../src/renderer/features/tabs/workspace/tab-workspace-model'

class Tab extends EventTarget {
  isDestroyed = false
  url = 'https://example.com'
  bound = true
  constructor(readonly id: number) { super() }
  ensureEventClientBinding(): boolean { return this.bound }
}
function fixture() {
  const tabs = [new Tab(11), new Tab(12)]
  const created: BrowserShellElectronWebContentsCreateTabOptions[] = []
  const splits: unknown[][] = []
  const adopted: unknown[][] = []
  let sequence = 0
  const state = { active: 11, complete: true, time: 1, syncs: 0, createError: undefined as Error | undefined }
  const snapshot = () => ({ ids: tabs.filter(tab => !tab.isDestroyed).map(tab => tab.id), membershipComplete: state.complete,
    activeTabId: state.active, revision: 2, layoutRevision: 2, layout: {} })
  const native = {
    getCurrentWindowSnapshot: snapshot,
    fromId: (id: number) => tabs.find(tab => tab.id === id),
    createTab: (options: BrowserShellElectronWebContentsCreateTabOptions) => {
      if (state.createError) throw state.createError
      created.push(options); const tab = new Tab(100 + created.length); tab.url = options.url!; tabs.push(tab); return tab
    },
  }
  const manager = {
    has: () => false,
    adopt: (...args: unknown[]) => { adopted.push(args) },
    foldNativeSnapshotOrder: () => { state.syncs++; return true },
    splitWithNewTab: (...args: unknown[]) => {
      splits.push(args); const tab = new Tab(40); tabs.push(tab); return { tab, snapshot: snapshot(), layout: {} }
    },
  } as unknown as TabManager
  const host = new RendererAppHost({ manager, native: () => native as unknown as ElectronWebContentsNamespace,
    now: () => state.time, newId: () => `doc_${++sequence}` })
  const execute = (verb: string, options: Record<string, unknown>, windowId = 1) => host.execute({ resource: 'apps', verb, options }, windowId)
  const capture = async (tabId = 'tab_11') => await execute('host.captureTarget', { tabId }) as { documentId: string }
  return { host, tabs, state, created, splits, adopted, execute, capture }
}
const viewOptions = {
  url: 'radius-app-view://aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/ui/index.html',
  tabId: 'tab_12', title: 'App',
}

test('private adoption refuses missing native membership without creating or focusing a tab', async () => {
  const f = fixture()
  try {
    await assert.rejects(f.execute('host.adoptView', { ...viewOptions, tabId: 'tab_99' }), { code: 'CAPABILITY_UNAVAILABLE' })
    assert.equal(f.adopted.length, 0)
    assert.equal(f.created.length, 0)
    assert.equal(f.state.active, 11)
  } finally { f.host.dispose() }
})

test('private adoptView only projects an already committed native holder without focus', async () => {
  const f = fixture()
  try {
    f.tabs[1].url = viewOptions.url
    assert.deepEqual(await f.execute('host.adoptView', viewOptions), { id: 'tab_12' })
    assert.deepEqual(f.adopted, [[f.tabs[1], { active: false, seedFromNative: true }]])
    assert.equal(f.created.length, 0)
    assert.equal(f.adopted.length, 1); assert.equal(f.state.syncs, 1)
    assert.equal(f.state.active, 11)
  } finally { f.host.dispose() }
})

test('renderer rejects old creation contract, creation authority, public verbs and remote URLs', async () => {
  const f = fixture()
  try {
    for (const options of [
      { ...viewOptions, url: 'https://example.com' }, { ...viewOptions, partition: 'persist:profile-one' },
      { ...viewOptions, preloadPath: 'relative.js' }, { ...viewOptions, webPreferences: 'nodeIntegration=yes' },
      { ...viewOptions, url: `${viewOptions.url}?other` }, { ...viewOptions, tabId: 'active' },
    ]) await assert.rejects(f.execute('host.adoptView', options))
    for (const verb of ['call', 'host.eval', 'host.install', 'apps.invoke', 'host.openView']) await assert.rejects(f.execute(verb, {}))
    await assert.rejects(f.host.execute({ resource: 'tab', verb: 'host.adoptView', options: viewOptions } as RadiusAutomationCommand, 1))
    assert.equal(f.created.length, 0)
  } finally { f.host.dispose() }
})

test('adoption rejects incomplete or destroyed native holders', async () => {
  const f = fixture()
  try {
    f.tabs[1].url = viewOptions.url
    f.state.complete = false
    await assert.rejects(f.execute('host.adoptView', viewOptions), /membership is not complete/)
    f.state.complete = true; f.tabs[1].isDestroyed = true
    await assert.rejects(f.execute('host.adoptView', viewOptions), /not committed/)
    assert.equal(f.adopted.length, 0)
    assert.equal(f.created.length, 0)
    assert.equal(f.state.syncs, 0)
  } finally { f.host.dispose() }
})

test('native holder adoption does not wait for first document navigation or create a replacement', async () => {
  const f = fixture()
  try {
    f.tabs[1].url = 'about:blank'
    assert.deepEqual(await f.execute('host.adoptView', viewOptions), { id: 'tab_12' })
    assert.equal(f.tabs[1].url, 'about:blank')
    assert.equal(f.adopted.length, 1)
    assert.equal(f.created.length, 0)
    assert.equal(f.state.active, 11)
  } finally { f.host.dispose() }
})

test('native capture requires complete membership and real event binding', async () => {
  const f = fixture()
  try {
    assert.deepEqual(await f.execute('host.captureTarget', { tabId: 'tab_99' }), { documentId: null })
    await assert.rejects(f.capture('active'), /explicit native tab ID/)
    f.state.complete = false; await assert.rejects(f.capture(), /membership is not complete/)
    f.state.complete = true; f.tabs[0].bound = false
    await assert.rejects(f.capture(), /lifecycle event binding is unavailable/)
  } finally { f.host.dispose() }
})

test('captured target refuses navigation/reload, wrong window, replacement wrapper and expired lifetime', async () => {
  const f = fixture()
  try {
    const first = await f.capture()
    const query = { tabId: 'tab_11', ...first }
    assert.deepEqual(await f.execute('host.validateTarget', query), { valid: true })
    assert.deepEqual(await f.execute('host.validateTarget', query, 2), { valid: false })
    f.tabs[0].dispatchEvent(new Event('did-start-navigation'))
    assert.deepEqual(await f.execute('host.validateTarget', query), { valid: false })
    await assert.rejects(f.execute('host.split', { ...query, direction: 'right' }), /no longer current/)
    const next = await f.capture()
    f.tabs[0] = new Tab(11)
    assert.deepEqual(await f.execute('host.validateTarget', { tabId: 'tab_11', ...next }), { valid: false })
    const expires = await f.capture(); f.state.time += 60_001
    assert.deepEqual(await f.execute('host.validateTarget', { tabId: 'tab_11', ...expires }), { valid: false })
    assert.equal(f.splits.length, 0)
  } finally { f.host.dispose() }
})

test('split uses exact captured native anchor and composite API without foreground focus', async () => {
  const f = fixture()
  try {
    const captured = await f.capture()
    const result = await f.execute('host.split', { tabId: 'tab_11', ...captured, direction: 'right' })
    assert.deepEqual(result, { tabId: 'tab_40', anchorTabId: 'tab_11', nativeRevision: 2 })
    assert.deepEqual(f.splits[0], [f.tabs[0], undefined, { direction: 'right', active: false, activeTab: 'anchor', expectedRevision: 2 }])
    f.state.active = 12
    await assert.rejects(f.execute('host.split', { tabId: 'tab_11', ...captured, direction: 'right' }), /foreground focus/)
    assert.equal(f.splits.length, 1)
    assert.equal(f.state.active, 12)
  } finally { f.host.dispose() }
})

test('draft creation fails explicitly without changing any global or unrelated conversation draft', async () => {
  const f = fixture()
  try {
    const captured = await f.capture()
    await assert.rejects(f.execute('host.createDraft', { tabId: 'tab_11', ...captured, text: 'hello' }),
      (error: unknown) => (error as { code: string }).code === 'CAPABILITY_UNAVAILABLE' && (error as Error).message === APP_DRAFT_UNAVAILABLE)
    assert.equal(f.created.length, 0); assert.equal(f.splits.length, 0); assert.equal(f.adopted.length, 0)
  } finally { f.host.dispose() }
})

test('dispose invalidates captured target leases and releases event listeners', async () => {
  const f = fixture(); const captured = await f.capture()
  f.host.dispose(); f.host.dispose()
  await assert.rejects(f.execute('host.split', { tabId: 'tab_11', ...captured, direction: 'right' }), /released/)
})

test('automation service routes apps only to private host and never falls through to general tab adapter', async () => {
  const responses: RadiusAutomationRendererResponse[] = []
  const requests = { listener: (request: RadiusAutomationRendererRequest): void => { void request } }
  const executed: string[] = []
  const service = new RendererTabAutomationService({
    createAdapter: () => ({ execute: async command => { executed.push(command.verb); return {} }, serializePublishedSnapshot: () => ({}) }),
    getTransport: () => ({ onRequest: listener => { requests.listener = listener; return () => {} },
      publish: () => {}, respond: response => { responses.push(response) } }),
  })
  const owner = {}
  service.bind(owner, {
    manager: {} as TabManager,
    workspaceModel: { getSnapshot: () => ({}), subscribe: () => () => {} } as unknown as TabWorkspaceModel,
    navigate: async () => {}, openTab: async () => null,
  })
  try {
    requests.listener({ windowId: 1, requestId: 'private', command: { resource: 'apps', verb: 'host.unknown', options: {} } })
    requests.listener({ windowId: 1, requestId: 'public', command: { resource: 'apps', verb: 'call', options: {} } })
    requests.listener({ windowId: 1, requestId: 'tab', command: { resource: 'tab', verb: 'list' } })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(executed, ['list'])
    assert.equal(responses.length, 3)
    assert.equal(responses[0].error?.code, 'PERMISSION_DENIED')
    assert.equal(responses[1].error?.code, 'PERMISSION_DENIED')
    assert.deepEqual(responses[2].value, {})
  } finally { service.release(owner) }
})
