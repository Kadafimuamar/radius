import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import type { IpcMainInvokeEvent } from 'electron'
import type { RadiusAutomationCommand } from '@sandbox-technologies/radius-cli/protocol'
import { APP_LIMITS, AppContractError, type AppBundle, type AppInstallation, type AppInstance, type AppManifest, type AppPrincipal, type AppRun, type JsonValue } from '../../src/shared/apps/contract'
import { createElectronAppHost, type ElectronAppHostOptions, type ElectronAppWindow } from '../../src/main/features/apps/electron-host'
import { RadiusAppViewHost, RADIUS_APPS_ADMIN_IPC, RADIUS_APP_VIEW_IPC, RADIUS_APP_VIEW_SCHEME, type AppViewElectronPorts, type NativeAppViewDescriptor, type NativeAppViewInfo } from '../../src/main/features/apps/app-view-host'
import { renderAppsManagementPage } from '../../src/main/features/apps/management-page'
import { RadiusAppRuntime } from '../../src/main/features/apps/runtime'

class SessionMock extends EventEmitter {
  storagePath: string | null = null
  preloads: string[] = []
  changes = 0
  cleared = 0
  closedConnections = 0
  protocolHandler?: (request: Request) => Response | Promise<Response>
  beforeRequest?: (details: Record<string, unknown>, cb: (reply: { cancel: boolean }) => void) => void
  permission?: (...args: unknown[]) => unknown
  permissionRequest?: (...args: unknown[]) => unknown
  device?: (...args: unknown[]) => unknown
  media?: (...args: unknown[]) => unknown
  cleanupError = false
  protocol = {
    handle: (_scheme: string, fn: SessionMock['protocolHandler']) => { this.changes++; this.protocolHandler = fn },
    unhandle: () => { this.changes++; this.protocolHandler = undefined },
  }
  webRequest = { onBeforeRequest: (_filter: unknown, fn: SessionMock['beforeRequest']) => { this.changes++; this.beforeRequest = fn } }
  setPreloads(value: string[]): void { this.changes++; this.preloads = value }
  setPermissionCheckHandler(fn: SessionMock['permission']): void { this.changes++; this.permission = fn }
  setPermissionRequestHandler(fn: SessionMock['permissionRequest']): void { this.changes++; this.permissionRequest = fn }
  setDevicePermissionHandler(fn: SessionMock['device']): void { this.changes++; this.device = fn }
  setDisplayMediaRequestHandler(fn: SessionMock['media']): void { this.changes++; this.media = fn }
  async clearStorageData(): Promise<void> { this.cleared++; if (this.cleanupError) throw new Error('cleanup failed') }
  async clearCache(): Promise<void> { this.cleared++ }
  async closeAllConnections(): Promise<void> { this.closedConnections++ }
  blocked(url: string, resourceType = 'script', method = 'GET'): boolean {
    let cancelled: boolean | undefined
    this.beforeRequest?.({ url, method, resourceType }, value => { cancelled = value.cancel })
    assert.notEqual(cancelled, undefined)
    return cancelled!
  }
}
class ContentsMock extends EventEmitter {
  destroyed = false
  stopped = false
  url = 'about:blank'
  title = 'Page title'
  mainFrame = { url: 'about:blank', detached: false, processId: 4, routingId: 6 }
  windowOpen?: () => { action: string }
  info: NativeAppViewInfo | null = null
  cleanupError = false
  handleId = 0
  documentLoads = 0
  deferDestruction = false
  revokeOnClose = true
  constructor(readonly id: number, public session: SessionMock, public prefs: Record<string, unknown> = {}) { super() }
  isDestroyed(): boolean { return this.destroyed }
  getURL(): string { return this.url }
  getTitle(): string { return this.title }
  getLastWebPreferences(): Record<string, unknown> { return this.prefs }
  getAppViewInfo(): NativeAppViewInfo | null { return this.info }
  setWindowOpenHandler(fn: ContentsMock['windowOpen']): void { this.windowOpen = fn }
  stop(): void { this.stopped = true }
  close(): void {
    if (this.info && this.revokeOnClose) this.info = { ...this.info, revoked: true }
    if (!this.destroyed && !this.deferDestruction) { this.destroyed = true; this.emit('destroyed') }
    if (this.cleanupError) throw new Error('cleanup failed')
  }
  navigate(url: string, replaceFrame = false): void {
    this.documentLoads++
    this.emit('did-start-navigation', {}, url, false, true)
    if (replaceFrame) this.mainFrame = { ...this.mainFrame, routingId: this.mainFrame.routingId + 1 }
    this.url = url; this.mainFrame.url = url
    this.emit('did-navigate', {}, url)
  }
}
const installation: AppInstallation = { id: 'install_one', appId: 'local:app', releaseDigest: 'digest',
  enabled: true, grants: [], epoch: 3, allowAgentInvocation: false, createdAt: '2026-11-16T00:00:00Z' }
const user: AppPrincipal = { kind: 'user', id: 'trusted-user' }
const appPreload = fileURLToPath(new URL('../../src/preload/apps.ts', import.meta.url))
const adminPreload = fileURLToPath(new URL('../../src/preload/apps-admin.ts', import.meta.url))
const bundle = {
  digest: 'digest', source: { kind: 'local' },
  manifest: { provides: { views: { main: { title: 'App', entry: 'ui/index.html', placement: 'tab' } } } },
  files: { 'ui/index.html': Buffer.from('<script src="local.js"></script>').toString('base64'), 'ui/local.js': Buffer.from('window.loaded = true').toString('base64') },
} as unknown as AppBundle
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}
function fixture(custom: Partial<ElectronAppHostOptions> = {}) {
  const app = new EventEmitter()
  const handlers = new Map<string, (event: IpcMainInvokeEvent, request: unknown) => Promise<unknown>>()
  const sessions = new Map<string, SessionMock>()
  const contents = new Map<number, ContentsMock>()
  const profile = new SessionMock(); profile.storagePath = '/profile'
  const shells = new Map<string, ContentsMock>()
  const descriptors: NativeAppViewDescriptor[] = []
  const commands: { command: RadiusAutomationCommand; windowId?: string }[] = []
  const calls: { principal: AppPrincipal; operation: string; input: unknown }[] = []
  const controls = { event: true, badPreferences: false, nativeValid: true, wrongSession: false, missingInfo: false,
    info: {} as Partial<NativeAppViewInfo>, current: true, reusedContents: undefined as ContentsMock | undefined,
    preferences: {} as Record<string, unknown>, beforeEvent: undefined as ((wc: ContentsMock) => void) | undefined,
    nativeReply: undefined as unknown, onCreate: undefined as (() => void) | undefined,
    reply: undefined as Promise<JsonValue> | undefined, openReply: undefined as Promise<unknown> | undefined }
  const owner = (windowId: string): ElectronAppWindow => {
    const shell = shells.get(windowId) ?? new ContentsMock(shells.size + 1, profile)
    shells.set(windowId, shell)
    return { windowId, session: profile, webContents: shell, isCurrent: () => controls.current,
      createAppTab(input) {
        descriptors.push(input)
        controls.onCreate?.()
        const wc = controls.reusedContents ?? new ContentsMock(contents.size + 10, controls.wrongSession ? new SessionMock() : profile, {
          sandbox: true, nodeIntegration: false, contextIsolation: true, nodeIntegrationInSubFrames: false,
          nodeIntegrationInWorker: false, webviewTag: false, webSecurity: true, allowRunningInsecureContent: false,
          javascript: input.mode !== 'artifact', ...(controls.badPreferences ? { nodeIntegration: true } : {}), ...controls.preferences,
        })
        if (!controls.reusedContents) {
          wc.handleId = wc.id + 2000 // Holder IDs need not equal main WebContents or Chromium tab IDs.
          wc.info = controls.missingInfo ? null : { version: 1, revoked: false, viewId: input.id, mode: input.mode, url: input.url,
            ownerWebContentsId: shell.id, storageId: randomUUID(), storageDomain: 'radiusapps', inMemory: true, fixedPartition: true,
            preload: input.preload ?? null,
            preloadSha256: input.preload ? createHash('sha256').update(readFileSync(input.preload)).digest('hex') : null,
            sessionPreloads: false, contentViewPreloads: false, ...controls.info }
          contents.set(wc.id, wc)
        }
        controls.beforeEvent?.(wc)
        if (controls.event) app.emit('web-contents-created', {}, wc)
        if (!wc.destroyed && !controls.reusedContents) wc.navigate(input.url)
        return controls.nativeReply ?? { id: wc.id + 1000, webContentsHandleId: wc.handleId, webContents: wc }
      },
    }
  }
  const window = owner('window_1')
  const native = {
    app,
    ipcMain: { handle: (channel: string, fn: (event: IpcMainInvokeEvent, request: unknown) => Promise<unknown>) => {
      assert.equal(handlers.has(channel), false); handlers.set(channel, fn)
    }, removeHandler: (channel: string) => handlers.delete(channel) },
    session: { fromPartition: (partition: string) => {
      const session = new SessionMock(); sessions.set(partition, session); return session
    } },
    webContents: { fromId: (id: number) => contents.get(id) ?? [...shells.values()].find(shell => shell.id === id), getAllWebContents: () => [...shells.values(), ...contents.values()] },
  } as unknown as AppViewElectronPorts
  const host = createElectronAppHost({
    profileId: 'profile_one', preloadPath: appPreload, adminPreloadPath: adminPreload,
    electron: native, browserWindows: async () => [window],
    renderManagementPage: () => '<h1>Radius Apps</h1><script>window.management = true</script>',
    runtime: () => ({ dispatch: async (principal, operation, input) => {
      calls.push({ principal, operation, input }); return controls.reply ?? { operation }
    } }),
    sendToRenderer: async (command, windowId) => {
      commands.push({ command, windowId })
      if (command.verb === 'host.adoptView') return controls.openReply ?? { id: command.options!.tabId }
      if (command.verb === 'host.captureTarget') return { documentId: 'renderer_doc' }
      if (command.verb === 'host.validateTarget') return { valid: controls.nativeValid }
      return { split: true }
    },
    ...custom,
  })
  const invoke = async (wc: ContentsMock, request: unknown, channel = RADIUS_APP_VIEW_IPC, frame: unknown = wc.mainFrame) => {
    return await handlers.get(channel)!({ sender: wc, senderFrame: frame } as unknown as IpcMainInvokeEvent, request) as
      { ok: boolean; value?: Record<string, unknown>; error?: { code: string; message: string } }
  }
  const open = () => host.openView!({ bundle, installation, view: 'main' })
  const latest = () => [...contents.values()].at(-1)!
  const hello = async (wc = latest(), channel = RADIUS_APP_VIEW_IPC) => {
    const result = await invoke(wc, { method: 'hello' }, channel)
    assert.equal(result.ok, true, JSON.stringify(result)); return result.value!.nonce as string
  }
  return { host, native, app, handlers, sessions, contents, profile, commands, calls, controls, invoke, open, latest, hello, owner, window, descriptors }
}

test('app view identity uses the fixed native scheme', () => {
  assert.equal(RADIUS_APP_VIEW_SCHEME, 'radius-app-view')
})

test('main creates an attested native view and sends only holder adoption; profile Session is untouched', async () => {
  const f = fixture()
  try {
    const opened = await f.open() as { tabId: string }
    const wc = f.latest(), session = wc.session
    assert.equal(f.commands[0].windowId, 'window_1')
    assert.equal(f.commands[0].command.verb, 'host.adoptView')
    assert.deepEqual(f.commands[0].command.options, { tabId: `tab_${wc.handleId}`, url: wc.url, title: 'App' })
    assert.equal(opened.tabId, `tab_${wc.handleId}`)
    assert.equal(wc.windowOpen!().action, 'deny')
    assert.equal(session, f.profile)
    const descriptor = f.descriptors[0]
    assert.deepEqual(Object.keys(descriptor).sort(), ['assets', 'id', 'mode', 'preload', 'url'])
    assert.equal(descriptor.preload, appPreload)
    assert.equal(descriptor.mode, 'app')
    assert.equal(descriptor.assets[0].url, wc.url)
    assert.equal(descriptor.assets[0].mimeType, 'text/html; charset=utf-8')
    assert.equal(descriptor.assets[0].data.toString(), Buffer.from(bundle.files['ui/index.html'], 'base64').toString())
    assert.equal(wc.info?.preloadSha256, createHash('sha256').update(readFileSync(appPreload)).digest('hex'))
    assert.equal(f.sessions.size, 0)
    assert.equal(f.profile.changes, 0)
    assert.equal(f.profile.cleared, 0)
    await f.host.dispose()
    assert.equal(session.protocolHandler, undefined)
    assert.equal(wc.destroyed, true)
    assert.equal(session.cleared, 0)
    assert.equal(session.closedConnections, 0)
    assert.equal(f.app.listenerCount('web-contents-created'), 0)
    assert.equal(f.handlers.size, 0)
    assert.equal(f.profile.changes, 0)
  } finally { await f.host.dispose() }
})

test('bridge derives own principal, rejects forged namespace/session/frame/nonce/authority fields', async () => {
  const f = fixture()
  try {
    await f.open(); const wc = f.latest(); const nonce = await f.hello()
    assert.equal((await f.invoke(wc, { method: 'invoke', nonce, action: 'list', input: {} })).ok, true)
    assert.deepEqual(f.calls[0].principal, { kind: 'view', id: f.calls[0].principal.id,
      installationId: installation.id, epoch: 3, releaseDigest: 'digest' })
    assert.match(f.calls[0].principal.id, /^view_/)
    assert.equal(f.calls[0].operation, 'apps.invoke')
    assert.equal((f.calls[0].input as { installationId: string }).installationId, installation.id)
    for (const raw of [
      { method: 'invoke', nonce, installationId: 'other', action: 'list', input: {} },
      { method: 'invoke', nonce, principal: { kind: 'user' } },
      { method: 'call', nonce, operation: 'apps.install', input: {} },
      { method: 'describe', nonce: 'forged' },
      { method: 'describe' },
    ]) assert.equal((await f.invoke(wc, raw)).ok, false)
    assert.equal((await f.invoke(wc, { method: 'hello' }, RADIUS_APPS_ADMIN_IPC)).ok, false)
    assert.equal((await f.invoke(wc, { method: 'describe', nonce }, RADIUS_APP_VIEW_IPC, { ...wc.mainFrame })).ok, false)
    const stranger = new ContentsMock(666, f.profile)
    assert.equal((await f.invoke(stranger, { method: 'hello' })).ok, false)
    const sameSession = new ContentsMock(667, wc.session); sameSession.url = wc.url; sameSession.mainFrame.url = wc.url
    assert.equal((await f.invoke(sameSession, { method: 'hello' })).ok, false)
    wc.mainFrame.url = 'https://example.com'
    assert.equal((await f.invoke(wc, { method: 'describe', nonce })).ok, false)
    wc.mainFrame.url = wc.url
    const oldSession = wc.session; wc.session = new SessionMock()
    assert.equal((await f.invoke(wc, { method: 'describe', nonce })).ok, false); wc.session = oldSession
    assert.equal(wc.destroyed, true)
    assert.equal(f.calls.length, 1)
  } finally { await f.host.dispose() }
})

const lifecycleRequests = [
  { method: 'getInstance' }, { method: 'listRuns' }, { method: 'cancelRun', runId: 'run_owned' },
  { method: 'listArtifacts' }, { method: 'openArtifact', artifactId: 'artifact_owned' }, { method: 'listTriggers' },
]

test('real view-host dispatch maps lifecycle methods to host-bound owners and runtime ID operations', async () => {
  const bound: AppInstance = { id: 'instance_owned', installationId: installation.id, configuration: {},
    configurationRevision: 1, stateSchemaVersion: 1, state: null, revision: 0, createdAt: installation.createdAt }
  for (const instance of [undefined, bound]) {
    const f = fixture()
    try {
      await f.host.openView!({ bundle, installation, instance, view: 'main' })
      const wc = f.latest(), nonce = await f.hello()
      const owner = { installationId: installation.id, ...(instance ? { instanceId: instance.id } : {}) }
      const expected = [
        { operation: instance ? 'instances.get' : 'apps.describe', input: owner },
        { operation: 'runs.list', input: owner },
        { operation: 'runs.cancel', input: { runId: 'run_owned' } },
        { operation: 'artifacts.list', input: owner },
        { operation: 'artifacts.open', input: { artifactId: 'artifact_owned' } },
        // The runtime accepts no instanceId here; its principal provides the scope.
        { operation: 'triggers.list', input: { installationId: installation.id } },
      ]
      for (const [index, request] of lifecycleRequests.entries()) {
        const reply = await f.invoke(wc, { ...request, nonce })
        assert.equal(reply.ok, true, JSON.stringify(reply))
        assert.deepEqual(reply.value, request.method === 'getInstance' && !instance ? null : { operation: expected[index].operation })
        const call = f.calls[index]
        assert.deepEqual({ operation: call.operation, input: call.input }, expected[index])
        assert.deepEqual(call.principal, { kind: 'view', id: call.principal.id, ...owner,
          epoch: installation.epoch, releaseDigest: installation.releaseDigest })
        assert.match(call.principal.id, /^view_[^/]+\/\d+$/)
      }
      assert.equal(f.calls.length, lifecycleRequests.length)
      assert.equal(new Set(f.calls.map(call => call.principal.id)).size, 1)
    } finally { await f.host.dispose() }
  }
})

test('every lifecycle request rejects forged identity, additional fields, missing nonce and non-owner frames', async () => {
  const f = fixture()
  try {
    await f.open(); const wc = f.latest(), nonce = await f.hello()
    const stranger = new ContentsMock(wc.id, f.profile)
    for (const request of lifecycleRequests) {
      for (const extra of [
        { installationId: 'other' }, { instanceId: 'other' }, { principal: { kind: 'user' } },
        { epoch: 99 }, { releaseDigest: 'forged' }, { input: {} }, { configuration: {} },
        { grants: [] }, { operation: 'triggers.configure' }, { after: 0 }, { action: 'generate' },
        { usageBudget: { maxTotalTokens: 1 } }, { contextHandle: 'forged' },
        { [request.method === 'openArtifact' ? 'runId' : 'artifactId']: 'unexposed' },
      ]) assert.equal((await f.invoke(wc, { ...request, nonce, ...extra })).error?.code, 'PERMISSION_DENIED')
      assert.equal((await f.invoke(wc, request)).error?.code, 'PERMISSION_DENIED')
      assert.equal((await f.invoke(wc, { ...request, nonce: 'forged' })).error?.code, 'TARGET_EXPIRED')
      assert.equal((await f.invoke(wc, { ...request, nonce }, RADIUS_APP_VIEW_IPC, { ...wc.mainFrame })).error?.code, 'TARGET_EXPIRED')
      assert.equal((await f.invoke(wc, { ...request, nonce }, RADIUS_APP_VIEW_IPC, null)).error?.code, 'TARGET_EXPIRED')
      assert.equal((await f.invoke(stranger, { ...request, nonce })).error?.code, 'PERMISSION_DENIED')
      assert.equal((await f.invoke(wc, { ...request, nonce }, RADIUS_APPS_ADMIN_IPC)).error?.code, 'PERMISSION_DENIED')
    }
    for (const method of ['call', 'instances.list', 'configure', 'schedule', 'grant', 'install', 'triggers.configure']) {
      assert.equal((await f.invoke(wc, { method, nonce })).error?.code, 'PERMISSION_DENIED')
    }
    for (const [method, key] of [['cancelRun', 'runId'], ['openArtifact', 'artifactId']]) {
      for (const value of [null, 1, {}, []]) {
        assert.equal((await f.invoke(wc, { method, nonce, [key]: value })).error?.code, 'INVALID_ARGUMENT')
      }
    }
    assert.deepEqual(f.calls, [])
  } finally { await f.host.dispose() }
})

test('all lifecycle replies, including unbound null, reject a replaced document and its old nonce', async () => {
  for (const request of lifecycleRequests) {
    const f = fixture()
    try {
      await f.open(); const wc = f.latest(), nonce = await f.hello()
      const reply = deferred<JsonValue>(); f.controls.reply = reply.promise
      const pending = f.invoke(wc, { ...request, nonce })
      wc.navigate(wc.url)
      const current = await f.hello()
      assert.notEqual(current, nonce)
      reply.resolve({ sensitive: true })
      assert.equal((await pending).error?.code, 'TARGET_EXPIRED')
      assert.equal((await f.invoke(wc, { ...request, nonce })).error?.code, 'TARGET_EXPIRED')
      assert.equal(f.calls.length, 1)
    } finally { await f.host.dispose() }
  }
})

test('reload rotates document nonce and rejects replies from same-frame old document', async () => {
  const f = fixture()
  try {
    await f.open(); const wc = f.latest(), firstNonce = await f.hello()
    const reply = deferred<JsonValue>(); f.controls.reply = reply.promise
    const old = f.invoke(wc, { method: 'describe', nonce: firstNonce })
    wc.emit('did-start-navigation', {}, wc.url, false, true)
    assert.equal((await f.invoke(wc, { method: 'hello' })).ok, false)
    wc.emit('did-navigate', {}, wc.url)
    const nextNonce = await f.hello()
    assert.notEqual(firstNonce, nextNonce)
    reply.resolve({ sensitive: true })
    assert.equal((await old).error?.code, 'TARGET_EXPIRED')
    assert.equal((await f.invoke(wc, { method: 'describe', nonce: firstNonce })).ok, false)
    assert.equal((await f.invoke(wc, { method: 'describe', nonce: nextNonce })).ok, true)
  } finally { await f.host.dispose() }
})

test('close/revoke releases bridges without dispatching run cancellation, rejects pending replies', async () => {
  const f = fixture()
  try {
    const opened = await f.open() as { viewId: string }; const wc = f.latest(), nonce = await f.hello()
    const reply = deferred<JsonValue>(); f.controls.reply = reply.promise
    const pending = f.invoke(wc, { method: 'invoke', action: 'work', input: {}, nonce })
    await assert.rejects(f.host.closeView('another-profile-view', user), (e: unknown) => (e as AppContractError).code === 'NOT_FOUND')
    await f.host.closeView(opened.viewId, user)
    reply.resolve({ runId: 'run_1' })
    assert.equal((await pending).ok, false)
    assert.deepEqual(f.calls.map(call => call.operation), ['apps.invoke'])
    assert.equal(wc.listenerCount('did-start-navigation'), 0)
    assert.equal((await f.invoke(wc, { method: 'describe', nonce })).ok, false)
    await f.open(); const second = f.latest()
    f.host.revokeViews!(installation.id)
    assert.equal(second.destroyed, true)
  } finally { await f.host.dispose() }
})

test('artifact documents have no bridge/preload and script-disabled policy', async () => {
  const f = fixture()
  try {
    await f.host.openArtifact!({ id: 'artifact_one', installationId: installation.id, releaseDigest: 'digest', runId: 'run_one',
      title: 'Report', html: '<script>alert(1)</script>', createdAt: '2026-11-16T00:00:00Z' })
    const wc = f.latest()
    assert.equal(wc.prefs.preload, undefined)
    assert.equal(wc.prefs.javascript, false)
    assert.equal(wc.info?.preload, null)
    assert.equal(wc.info?.preloadSha256, null)
    assert.equal(Object.hasOwn(f.descriptors[0], 'preload'), false)
    assert.equal(Object.hasOwn(f.descriptors[0], 'inlineScriptHashes'), false)
    assert.equal(f.descriptors[0].mode, 'artifact')
    assert.equal((await f.invoke(wc, { method: 'hello' })).ok, false)
    assert.equal((await f.invoke(wc, { method: 'hello' }, RADIUS_APPS_ADMIN_IPC)).ok, false)
  } finally { await f.host.dispose() }
})

test('view destinations require current profile renderer readiness and retain registry order', async () => {
  const ready = new Set<string>(['window_99']) // A ready foreign window is not a destination.
  const windows: ElectronAppWindow[] = []
  const f = fixture({ rendererReady: id => ready.has(id), browserWindows: async () => windows as never })
  try {
    assert.equal(await f.host.artifactDeliveryReady!(), false)
    windows.push(f.owner('window_1'), f.owner('window_2'))
    assert.equal(await f.host.artifactDeliveryReady!(), false)
    const artifact = { id: 'artifact_ready', installationId: installation.id, releaseDigest: 'digest', runId: 'run_ready',
      title: 'Report', html: '<h1>Saved</h1>', createdAt: '2026-11-16T00:00:00Z' }
    for (const open of [f.open, () => f.host.openManagement(), () => f.host.openArtifact!(artifact)]) {
      await assert.rejects(open(), { code: 'CAPABILITY_UNAVAILABLE' })
    }
    assert.equal(f.commands.length, 0)
    assert.equal(f.contents.size, 0)
    assert.equal(f.sessions.size, 0)
    assert.equal(f.descriptors.length, 0)
    ready.add('window_2')
    assert.equal(await f.host.artifactDeliveryReady!(), true)
    await f.open()
    assert.equal(f.commands.at(-1)!.windowId, 'window_2')
    ready.add('window_1')
    await f.host.openManagement()
    assert.equal(f.commands.at(-1)!.windowId, 'window_1')
    ready.delete('window_1'); ready.delete('window_2') // Navigation/reload invalidates the callback.
    assert.equal(await f.host.artifactDeliveryReady!(), false)
    const attempts = f.commands.length
    await assert.rejects(f.host.openArtifact!(artifact), { code: 'CAPABILITY_UNAVAILABLE' })
    assert.equal(f.commands.length, attempts)
    ready.add('window_2')
    await f.host.openArtifact!(artifact)
    assert.equal(f.commands.at(-1)!.windowId, 'window_2')
    windows.length = 0 // Closing/removing the last profile window invalidates delivery too.
    assert.equal(await f.host.artifactDeliveryReady!(), false)
    assert.equal(f.profile.changes, 0)
  } finally { await f.host.dispose() }
})

for (const delivery of ['confirmed', 'unacknowledged', 'readiness-lost'] as const) {
  test(`runtime + Electron host defer headless artifacts; ${delivery} delivery never replays the worker`, async t => {
    let ready = false; let executed = 0; let deliveries = 0
    const f = fixture({ rendererReady: () => ready })
    const root = await mkdtemp(join(tmpdir(), 'radius-app-delivery-'))
    let closeRuntime = async (): Promise<void> => {}
    t.after(async () => { await closeRuntime(); await f.host.dispose(); await rm(root, { recursive: true, force: true }) })
    const source = join(root, 'source')
    await mkdir(source)
    const empty = { type: 'object', properties: {}, additionalProperties: false }
    const manifest: AppManifest = {
      schemaVersion: 2, apiVersion: 'radius.apps/1', id: 'dev.host-delivery', name: 'Delivery', version: '1.0.0',
      worker: { entry: 'worker.js' }, instances: { mode: 'multiple', stateSchemaVersion: 1 }, configurationSchema: empty,
      requires: { publish: { capability: 'artifacts.write', scope: { owner: 'self' } }, open: { capability: 'artifacts.open', scope: { owner: 'self' } } },
      provides: { actions: { report: { title: 'Report', contexts: ['app'], inputSchema: empty,
        outputSchema: { type: 'object', properties: { artifactId: { type: 'string' } }, required: ['artifactId'], additionalProperties: false },
        requires: ['publish'], implementation: { kind: 'handler', export: 'report' } } }, views: {}, events: {},
      triggers: { daily: { kind: 'schedule', action: 'report', input: {}, suggested: { localTime: '08:00' } } } },
    }
    await writeFile(join(source, 'radius-app.json'), JSON.stringify(manifest))
    await writeFile(join(source, 'worker.js'), 'export function report() {}')
    const runtime: RadiusAppRuntime = await RadiusAppRuntime.create({ root: join(root, 'runtime'), clock: () => Date.parse('2026-11-16T16:00:00Z'),
      worker: { execute: async (_input, call) => { executed++; return call('artifacts.publish', { title: 'Saved report', html: '<h1>Saved</h1>' }) } },
      host: { ...f.host, openArtifact: async artifact => {
        deliveries++
        const receipt = await runtime.dispatch(user, 'runs.get', { runId: artifact.runId }) as unknown as AppRun
        assert.equal(receipt.effects.find(effect => effect.method === 'artifacts.deliver')?.status, 'unknown', 'claim is durable before native dispatch')
        if (delivery === 'readiness-lost') ready = false
        return f.host.openArtifact!(artifact)
      } },
    })
    closeRuntime = () => runtime.close()
    const installed = await runtime.dispatch(user, 'apps.install', { path: source, grants: ['publish', 'open'] }) as unknown as AppInstallation
    const instance = await runtime.dispatch(user, 'instances.create', { installationId: installed.id, configuration: {} }) as unknown as AppInstance
    await runtime.dispatch(user, 'triggers.configure', { installationId: installed.id, instanceId: instance.id, trigger: 'daily', enabled: true, timeZone: 'UTC', delivery: 'background-tab' })
    await runtime.tick(); await runtime.idle(); await runtime.tick()
    const runs = await runtime.dispatch(user, 'runs.list', { installationId: installed.id }) as unknown as AppRun[]
    assert.equal(runs.length, 1)
    assert.equal(runs[0].status, 'succeeded')
    assert.equal(executed, 1)
    assert.equal(deliveries, 0)
    assert.equal(f.commands.length, 0)
    assert.equal(f.sessions.size, 0)
    assert.equal(runs[0].effects.some(effect => effect.method === 'artifacts.deliver'), false)

    // The native operation can have happened without a usable acknowledgement.
    if (delivery === 'unacknowledged') f.controls.openReply = Promise.resolve({})
    ready = true
    if (delivery === 'confirmed') await runtime.tick()
    else await assert.rejects(runtime.tick(), { code: 'CAPABILITY_UNAVAILABLE' })
    ready = true
    await Promise.all([runtime.tick(), runtime.tick()])
    await runtime.tick()
    const receipt = await runtime.dispatch(user, 'runs.get', { runId: runs[0].id }) as unknown as AppRun
    assert.equal(receipt.status, 'succeeded')
    assert.equal(receipt.effects.filter(effect => effect.method === 'artifacts.deliver').length, 1)
    assert.equal(receipt.effects.find(effect => effect.method === 'artifacts.deliver')?.status, delivery === 'confirmed' ? 'committed' : 'unknown')
    assert.equal(deliveries, 1)
    assert.equal(executed, 1)
    assert.equal(f.commands.length, delivery === 'readiness-lost' ? 0 : 1)
    assert.equal(f.profile.changes, 0)
  })
}

test('only separate management document can call service-level admin; replies expire on reload', async () => {
  const admin: { operation: string; input: unknown }[] = []
  const reply = deferred<JsonValue>()
  const f = fixture({ dispatchAdmin: async (operation, input) => { admin.push({ operation, input }); return reply.promise } })
  try {
    await f.open(); const app = f.latest()
    await f.host.openManagement(); const wc = f.latest()
    assert.equal(app.session, wc.session)
    assert.notEqual(app.info?.storageId, wc.info?.storageId)
    assert.equal(wc.info?.preload, adminPreload)
    assert.equal((await f.invoke(wc, { method: 'hello' })).ok, false)
    const nonce = await f.hello(wc, RADIUS_APPS_ADMIN_IPC)
    assert.equal((await f.invoke(app, { method: 'call', nonce, operation: 'apps.catalog', input: {} }, RADIUS_APPS_ADMIN_IPC)).ok, false)
    assert.equal((await f.invoke(wc, { method: 'call', nonce, principal: 'user', operation: 'apps.catalog', input: {} }, RADIUS_APPS_ADMIN_IPC)).ok, false)
    const result = f.invoke(wc, { method: 'call', nonce, operation: 'apps.installFromCatalog', input: { id: 'catalog' } }, RADIUS_APPS_ADMIN_IPC)
    assert.deepEqual(admin, [{ operation: 'apps.installFromCatalog', input: { id: 'catalog' } }])
    wc.navigate(wc.url)
    reply.resolve({ installed: true })
    assert.equal((await result).ok, false)
    assert.deepEqual(f.descriptors[1].inlineScriptHashes, [createHash('sha256').update('window.management = true').digest('base64')])
    assert.equal(f.calls.length, 0)
  } finally { await f.host.dispose() }
})

test('management fallback dispatch receives a user principal, not app identity', async () => {
  const f = fixture()
  try {
    await f.host.openManagement(); const nonce = await f.hello(f.latest(), RADIUS_APPS_ADMIN_IPC)
    assert.equal((await f.invoke(f.latest(), { method: 'call', nonce, operation: 'apps.list', input: {} }, RADIUS_APPS_ADMIN_IPC)).ok, true)
    assert.equal(f.calls[0].principal.kind, 'user')
    assert.equal(f.calls[0].principal.installationId, undefined)
  } finally { await f.host.dispose() }
})

test('real static management page is passed to native with its exact inline script hash and separate preload', async () => {
  const f = fixture({ renderManagementPage: undefined })
  try {
    await f.host.openManagement()
    const wc = f.latest()
    const descriptor = f.descriptors[0]
    const html = descriptor.assets[0].data.toString()
    assert.equal(html, renderAppsManagementPage())
    const metaHash = /script-src ('sha256-[^']+')/.exec(html)?.[1]
    assert.ok(metaHash)
    assert.ok(descriptor.inlineScriptHashes!.some(hash => `'sha256-${hash}'` === metaHash))
    assert.equal(wc.info?.preload, adminPreload)
    assert.equal(f.profile.changes, 0)
  } finally { await f.host.dispose() }
})

test('wrong profile, missing attestation, insecure prefs and late creation admission fail closed', async () => {
  for (const kind of ['wrongSession', 'missingInfo', 'badPreferences', 'event'] as const) {
    const f = fixture(); f.controls[kind] = kind !== 'event'
    await assert.rejects(f.open(), (e: unknown) => (e as AppContractError).code === 'CAPABILITY_UNAVAILABLE')
    await f.host.dispose()
    assert.equal(f.profile.changes, 0); assert.equal(f.profile.cleared, 0)
  }
})

for (const [name, info] of Object.entries({
  'wrong owner': { ownerWebContentsId: 999 },
  'wrong view': { viewId: randomUUID() },
  'wrong mode': { mode: 'management' },
  'wrong URL': { url: 'radius-app-view://other/index.html' },
  'wrong version': { version: 2 },
  'revoked native registration': { revoked: true },
  'missing explicit revocation state': { revoked: undefined },
  'persistent storage': { inMemory: false },
  'unfixed partition': { fixedPartition: false },
  'profile storage domain': { storageDomain: 'profile' },
  'missing storage identity': { storageId: undefined },
  'unexpected preload': { preload: adminPreload },
  'missing preload identity': { preload: undefined },
  'preload byte mismatch': { preloadSha256: '0'.repeat(64) },
  'missing preload digest': { preloadSha256: undefined },
  'ambient Session preloads': { sessionPreloads: true },
  'ambient contentview preloads': { contentViewPreloads: true },
})) {
  test(`creation rejects ${name} before first load or renderer adoption`, async () => {
    const f = fixture(); f.controls.info = info as Partial<NativeAppViewInfo>
    try {
      await assert.rejects(f.open(), { code: 'CAPABILITY_UNAVAILABLE' })
      assert.equal(f.latest().destroyed, true)
      assert.equal(f.latest().documentLoads, 0)
      assert.equal(f.commands.length, 0)
      assert.equal((await f.invoke(f.latest(), { method: 'hello' })).ok, false)
      assert.equal(f.profile.changes + f.profile.cleared + f.profile.closedConnections, 0)
    } finally { await f.host.dispose() }
  })
}

for (const [name, value] of Object.entries({ sandbox: false, nodeIntegration: true, contextIsolation: false,
  nodeIntegrationInSubFrames: true, nodeIntegrationInWorker: true, webviewTag: true,
  webSecurity: false, allowRunningInsecureContent: true, javascript: false })) {
  test(`native attestation cannot replace effective ${name} preference validation`, async () => {
    const f = fixture(); f.controls.preferences[name] = value
    try {
      await assert.rejects(f.open(), { code: 'CAPABILITY_UNAVAILABLE' })
      assert.equal(f.latest().documentLoads, 0)
      assert.equal(f.commands.length, 0)
    } finally { await f.host.dispose() }
  })
}

for (const method of ['getAppViewInfo', 'getLastWebPreferences'] as const) {
  test(`missing ${method} fails closed at native creation`, async () => {
    const f = fixture()
    f.controls.beforeEvent = wc => { Object.defineProperty(wc, method, { value: undefined }) }
    try {
      await assert.rejects(f.open(), /not admitted/)
      assert.equal(f.latest().documentLoads, 0)
      assert.equal(f.commands.length, 0)
    } finally { await f.host.dispose() }
  })
}

for (const closed of [false, true]) {
  test(`native storage identity cannot be reused ${closed ? 'after close' : 'across live views'}`, async () => {
    const f = fixture()
    try {
      const first = await f.open() as { viewId: string }, wc = f.latest()
      if (closed) await f.host.closeView(first.viewId, user)
      f.controls.info.storageId = wc.info!.storageId
      await assert.rejects(f.open(), /not admitted/)
      assert.equal(wc.destroyed, closed)
      assert.equal(f.latest().destroyed, true)
      assert.equal(f.latest().documentLoads, 0)
      assert.equal(f.profile.changes + f.profile.cleared, 0)
    } finally { await f.host.dispose() }
  })
}

test('replayed native attestation or WebContents cannot acquire another view or close its original', async () => {
  const f = fixture()
  try {
    await f.open(); const original = f.latest()
    f.controls.info = { ...original.info! }
    await assert.rejects(f.open(), /not admitted/)
    assert.equal(f.latest().documentLoads, 0)
    f.controls.reusedContents = original
    await assert.rejects(f.open(), /not admitted/)
    assert.equal(original.destroyed, false)
    assert.equal(f.commands.length, 1)
  } finally { await f.host.dispose() }
})

test('artifact admission requires explicit no-preload attestation, never mere omitted preferences', async () => {
  for (const info of [{ preload: undefined }, { preloadSha256: undefined },
    { preload: appPreload }, { preloadSha256: '0'.repeat(64) }, { sessionPreloads: true }]) {
    const f = fixture(); f.controls.info = info as Partial<NativeAppViewInfo>
    try {
      await assert.rejects(f.host.openArtifact!({ id: 'a', installationId: installation.id, releaseDigest: 'digest', runId: 'r',
        title: 'Report', html: '<script>evil()</script>', createdAt: '' }), /not admitted/)
      assert.equal(f.latest().documentLoads, 0)
      assert.equal(f.commands.length, 0)
    } finally { await f.host.dispose() }
  }
})

test('current native identity and owner are revalidated before each bridge call', async () => {
  for (const mutation of [{ storageId: randomUUID() }, { ownerWebContentsId: 2 }, { revoked: true }, { preload: adminPreload }, {}]) {
    const f = fixture()
    try {
      await f.open(); const wc = f.latest(), nonce = await f.hello()
      const original = { ...wc.info! }
      wc.info = { ...original, ...mutation }
      if (Object.keys(mutation).length === 0) f.controls.current = false
      assert.equal((await f.invoke(wc, { method: 'describe', nonce })).error?.code, 'TARGET_EXPIRED')
      wc.info = original; f.controls.current = true
      assert.equal((await f.invoke(wc, { method: 'describe', nonce })).ok, false)
      assert.equal(f.calls.length, 0)
      assert.equal(wc.destroyed, true)
    } finally { await f.host.dispose() }
  }
})

test('bridge routing uses exact WebContents across hosts sharing a Session, not first Session match', async () => {
  const f = fixture()
  const secondWindow = f.owner('window_2')
  const calls: AppPrincipal[] = []
  const second = createElectronAppHost({ profileId: 'profile_one', electron: f.native,
    preloadPath: appPreload, adminPreloadPath: adminPreload, browserWindows: async () => [secondWindow],
    runtime: () => ({ dispatch: async principal => { calls.push(principal); return { second: true } } }),
    sendToRenderer: async command => ({ id: command.options!.tabId }),
  })
  try {
    await f.open(); const first = f.latest(), firstNonce = await f.hello()
    await second.openView!({ bundle, installation: { ...installation, id: 'install_two' }, view: 'main' })
    const other = f.latest(), otherNonce = await f.hello()
    assert.equal(first.session, other.session)
    assert.notEqual(first.info!.storageId, other.info!.storageId)
    assert.equal((await f.invoke(other, { method: 'describe', nonce: otherNonce })).ok, true)
    assert.equal(calls[0].installationId, 'install_two')
    assert.equal(f.calls.length, 0)
    await second.dispose()
    assert.equal(first.destroyed, false)
    assert.equal((await f.invoke(first, { method: 'describe', nonce: firstNonce })).ok, true)
    assert.equal(f.calls[0].principal.installationId, installation.id)
    assert.equal(f.profile.changes + f.profile.cleared, 0)
  } finally { await second.dispose(); await f.host.dispose() }
})

test('trusted preload read failure happens before native creation, with no renderer fallback', async () => {
  const f = fixture({ preloadPath: '/nonexistent-radius-test/preload.js' })
  try {
    await assert.rejects(f.open(), /preload could not be read/)
    assert.equal(f.descriptors.length, 0)
    assert.equal(f.commands.length, 0)
    assert.equal(f.sessions.size, 0)
  } finally { await f.host.dispose() }
})

test('native experimental gate failure never invokes a renderer or legacy Session fallback', async () => {
  const f = fixture()
  f.window.createAppTab = () => { throw new Error('Isolated app tabs are experimental and disabled') }
  try {
    await assert.rejects(f.open(), { code: 'CAPABILITY_UNAVAILABLE' })
    assert.equal(f.sessions.size, 0)
    assert.equal(f.contents.size, 0)
    assert.equal(f.commands.length, 0)
  } finally { await f.host.dispose() }
})

test('asset bytes and management hashes are copied before asynchronous owner resolution', async () => {
  const f = fixture()
  const selected = deferred<import('../../src/main/features/apps/app-view-host').AppViewOwner>()
  const views = new RadiusAppViewHost({ electron: f.native, preloadPath: appPreload, adminPreloadPath: adminPreload,
    dispatch: async () => null, selectOwner: () => selected.promise })
  const html = Buffer.from('<script>original()</script>')
  const files = new Map([['index.html', html]])
  try {
    const opened = views.open({ kind: 'management', installationId: 'host', releaseDigest: 'host', title: 'Apps', entry: 'index.html', files })
    html.fill(0); files.set('index.html', Buffer.from('<script>replacement()</script>'))
    selected.resolve({ session: f.profile, webContents: f.window.webContents!, isCurrent: () => true,
      createAppTab: descriptor => f.window.createAppTab!(descriptor), adoptTab: async ({ tabId }) => ({ id: tabId }) })
    await opened
    const descriptor = f.descriptors[0]
    assert.equal(descriptor.assets[0].data.toString(), '<script>original()</script>')
    assert.deepEqual(descriptor.inlineScriptHashes, [createHash('sha256').update('original()').digest('base64')])
    assert.equal(descriptor.assets[0].url, `radius-app-view://${descriptor.id}/index.html`)
  } finally { await views.dispose(); await f.host.dispose() }
})

test('source, view-count, pending IPC and output quotas are bounded', async () => {
  const f = fixture()
  try {
    await assert.rejects(f.host.openArtifact!({ id: 'large', installationId: 'x', runId: 'r', releaseDigest: 'd',
      title: 'Large', createdAt: '', html: 'a'.repeat(APP_LIMITS.outputBytes + 1) }), /source limit/)
    for (let i = 0; i < 32; i++) await f.open()
    await assert.rejects(f.open(), /32 app views/)
    const wc = f.latest(), nonce = await f.hello()
    const reply = deferred<JsonValue>(); f.controls.reply = reply.promise
    const pending = Array.from({ length: 8 }, () => f.invoke(wc, { method: 'describe', nonce }))
    assert.equal((await f.invoke(wc, { method: 'describe', nonce })).error?.code, 'LIMIT_EXCEEDED')
    reply.resolve('a'.repeat(APP_LIMITS.outputBytes + 1))
    for (const result of await Promise.all(pending)) assert.equal(result.error?.code, 'LIMIT_EXCEEDED')
  } finally { await f.host.dispose() }
})

test('live browser capture is profile/window/native bound and navigation expires it before effects', async () => {
  const f = fixture()
  try {
    const wc = new ContentsMock(9, f.profile); wc.navigate('https://example.com/page'); f.contents.set(wc.id, wc)
    await assert.rejects(f.host.captureContext!({ tabId: 'active' }), /explicit native tab/)
    await assert.rejects(f.host.captureContext!({ tabId: 'tab_9', windowId: 'window_2' }), /profile browser namespace/)
    const context = await f.host.captureContext!({ tabId: 'tab_9', windowId: 'window_1' })
    assert.equal(context.title, wc.title); assert.equal(context.url, wc.url)
    assert.equal(await f.host.validateContext!(context), true)
    await f.host.splitTab!(context, 'right', new AbortController().signal)
    const command = f.commands.at(-1)!
    assert.deepEqual(command, { windowId: 'window_1', command: { resource: 'apps', verb: 'host.split',
      options: { tabId: 'tab_9', documentId: 'renderer_doc', direction: 'right' } } })
    wc.navigate(wc.url)
    assert.equal(await f.host.validateContext!(context), false)
    await assert.rejects(f.host.splitTab!(context, 'right', new AbortController().signal), /no longer current/)
    assert.equal(wc.listenerCount('did-start-navigation'), 0)
    const wrongSession = new ContentsMock(8, new SessionMock()); wrongSession.navigate('https://example.com'); f.contents.set(8, wrongSession)
    await assert.rejects(f.host.captureContext!({ tabId: 'tab_8' }), /profile browser namespace/)
    assert.equal(f.profile.changes, 0)
  } finally { await f.host.dispose() }
})

test('cancellation and a changed native membership deny the effect', async () => {
  const f = fixture()
  try {
    const wc = new ContentsMock(9, f.profile); wc.navigate('https://example.com'); f.contents.set(9, wc)
    const context = await f.host.captureContext!({ tabId: 'tab_9' })
    const cancelled = new AbortController(); cancelled.abort()
    await assert.rejects(f.host.splitTab!(context, 'right', cancelled.signal), /cancelled/)
    f.controls.nativeValid = false
    assert.equal(await f.host.validateContext!(context), false)
    assert.equal(f.host.createDraft, undefined)
    assert.match(f.host.capabilityUnavailableReasons['chat.draft'], /surface-local draft/)
    assert.equal(f.commands.some(({ command }) => command.verb === 'host.split' || command.verb === 'host.createDraft'), false)
  } finally { await f.host.dispose() }
})

test('opening view revoked before renderer reply is cleaned without hanging disposal', async () => {
  const f = fixture(), reply = deferred<unknown>()
  f.controls.openReply = reply.promise
  const opening = f.open()
  await new Promise(resolve => setImmediate(resolve))
  const wc = f.latest()
  f.host.revokeViews!(installation.id)
  await f.host.dispose()
  assert.equal(wc.destroyed, true)
  assert.equal(wc.session.cleared, 0)
  reply.resolve({ id: `tab_${wc.id}` })
  await assert.rejects(opening)
  assert.equal(f.calls.length, 0)
})

test('mismatched native reply does not close or mutate a profile WebContents', async () => {
  const f = fixture()
  const profileTab = new ContentsMock(99, f.profile)
  f.contents.set(99, profileTab)
  f.controls.openReply = Promise.resolve({ id: 'tab_99' })
  await assert.rejects(f.open(), /adoption was not acknowledged/)
  assert.equal(profileTab.destroyed, false)
  assert.equal(f.profile.changes, 0)
  await f.host.dispose()
})

test('a native return value naming an ordinary profile WebContents cannot admit or close it', async () => {
  const f = fixture()
  const ordinary = new ContentsMock(99, f.profile)
  f.contents.set(99, ordinary)
  f.controls.nativeReply = { id: 1099, webContentsHandleId: 2099, webContents: ordinary }
  try {
    await assert.rejects(f.open(), /not admitted/)
    assert.equal(ordinary.destroyed, false)
    assert.equal(ordinary.windowOpen, undefined)
    assert.equal(f.latest().destroyed, true)
    assert.equal(f.commands.length, 0)
    assert.equal(f.profile.changes + f.profile.cleared, 0)
  } finally { await f.host.dispose() }
})

test('owner replacement during renderer adoption retires the original view, never chooses another window', async () => {
  const windows: ElectronAppWindow[] = []
  const reply = deferred<unknown>()
  const f = fixture({ browserWindows: async () => windows })
  windows.push(f.window)
  f.controls.openReply = reply.promise
  const opening = f.open()
  await new Promise(resolve => setImmediate(resolve))
  const wc = f.latest()
  windows.splice(0, 1, { ...f.window, webContents: new ContentsMock(444, f.profile) as never })
  reply.resolve({ id: `tab_${wc.handleId}` })
  try {
    await assert.rejects(opening, /owner changed during adoption/)
    assert.equal(wc.destroyed, true)
    assert.equal(f.commands.length, 1)
    assert.equal(f.commands[0].windowId, 'window_1')
    assert.equal(f.descriptors.length, 1)
  } finally { await f.host.dispose() }
})

test('closing the selected shell before creation prevents native work even when another window is ready', async () => {
  const f = fixture()
  f.window.webContents = new ContentsMock(555, f.profile) as never
  ;(f.window.webContents as unknown as ContentsMock).close()
  try {
    await assert.rejects(f.open(), { code: 'CAPABILITY_UNAVAILABLE' })
    assert.equal(f.descriptors.length, 0)
    assert.equal(f.commands.length, 0)
    assert.equal(await f.host.artifactDeliveryReady!(), false)
  } finally { await f.host.dispose() }
})

test('view source limits apply before native creation; late-admission result is closed, never bridged', async () => {
  const f = fixture()
  try {
    const large = { ...bundle, files: { ...bundle.files, 'large.txt': Buffer.alloc(APP_LIMITS.bundleFileBytes + 1).toString('base64') } }
    await assert.rejects(f.host.openView!({ bundle: large, installation, view: 'main' }), /source limit/)
    assert.equal(f.commands.length, 0)
    f.controls.event = false
    await assert.rejects(f.open(), /not admitted/)
    assert.equal(f.latest().destroyed, true)
    assert.equal((await f.invoke(f.latest(), { method: 'hello' })).ok, false)
  } finally { await f.host.dispose() }
})

test('missing native creation API is detected without a session or renderer creation fallback', async () => {
  const f = fixture()
  f.window.createAppTab = undefined
  await assert.rejects(f.open(), /createAppTab is unavailable/)
  assert.equal(f.sessions.size, 0)
  assert.equal(f.commands.length, 0)
  assert.equal(f.descriptors.length, 0)
  assert.equal(await f.host.artifactDeliveryReady!(), false)
  await f.host.dispose()
})

test('real runtime preflights Focus Layout draft capability before admitting a run or splitting', async t => {
  const f = fixture()
  const root = await mkdtemp(join(tmpdir(), 'radius-app-host-preflight-'))
  let workers = 0
  const runtime = await RadiusAppRuntime.create({ root, host: f.host, worker: { execute: async () => { workers++; return {} } } })
  t.after(async () => { await runtime.close(); await f.host.dispose(); await rm(root, { recursive: true, force: true }) })
  const installed = await runtime.dispatch(user, 'apps.install', {
    path: fileURLToPath(new URL('../../../examples/radius-apps-v2/focus-layout', import.meta.url)), grants: ['layout', 'draft'],
  }) as { id: string }
  const described = await runtime.dispatch(user, 'apps.describe', { installationId: installed.id }) as {
    actions: { split: { unavailable: string | null }; splitAndDraft: { unavailable: string } }
  }
  assert.equal(described.actions.split.unavailable, null)
  assert.match(described.actions.splitAndDraft.unavailable, /chat.draft/)
  await assert.rejects(runtime.dispatch(user, 'apps.invoke', {
    installationId: installed.id, action: 'splitAndDraft', input: { text: 'Unsent draft' }, idempotencyKey: 'preflight',
  }), (error: unknown) => (error as AppContractError).code === 'CAPABILITY_UNAVAILABLE')
  assert.equal(workers, 0)
  assert.equal(f.commands.length, 0)
  assert.deepEqual(await runtime.dispatch(user, 'runs.list', { installationId: installed.id }), [])
})

test('separate profile hosts share IPC router without accepting one another view IDs', async () => {
  const first = fixture()
  const second = createElectronAppHost({ profileId: 'two', electron: first.native,
    preloadPath: '/app/apps-preload.js', adminPreloadPath: '/app/apps-admin-preload.js', runtime: () => undefined,
    browserWindows: async () => [], sendToRenderer: async () => null })
  try {
    const view = await first.open() as { viewId: string }
    await assert.rejects(second.closeView(view.viewId, user), /this profile/)
    await second.dispose()
    const nonce = await first.hello()
    assert.equal((await first.invoke(first.latest(), { method: 'describe', nonce })).ok, true)
  } finally { await second.dispose(); await first.host.dispose() }
})

test('native close errors are surfaced at disposal without clearing profile storage', async () => {
  const f = fixture(); await f.open(); f.latest().cleanupError = true
  await assert.rejects(f.host.dispose(), /cleanup failed/)
  assert.equal(f.handlers.size, 0)
  assert.equal(f.latest().session.cleared, 0)
  assert.equal(f.latest().listenerCount('did-start-navigation'), 0)
})

for (const source of ['native teardown', 'host stop', 'host close'] as const) {
  test(`destroyed event proves ${source} before the wrapper reports destruction or exposes policy`, async () => {
    const f = fixture()
    try {
      const opened = await f.open() as { viewId: string }, wc = f.latest(), nonce = await f.hello()
      let closeCalls = 0, policyReads = 0, destroyedEvents = 0
      const destroyNativeContents = (): void => {
        // Native detaches its contents before emitting; a reachable cppgc
        // wrapper can still report isDestroyed() === false afterward.
        wc.info = null
        wc.emit('destroyed')
      }
      wc.stop = () => {
        wc.stopped = true
        if (source === 'host stop') destroyNativeContents()
      }
      wc.close = () => {
        closeCalls++
        if (source === 'host close') destroyNativeContents()
      }
      wc.getAppViewInfo = () => { policyReads++; return wc.info }
      wc.once('destroyed', () => {
        destroyedEvents++
        assert.equal(wc.isDestroyed(), false)
        assert.equal(wc.info, null)
      })
      if (source !== 'native teardown') await f.host.closeView(opened.viewId, user)
      else destroyNativeContents()
      assert.equal(destroyedEvents, 1)
      assert.equal(wc.isDestroyed(), false)
      assert.equal(closeCalls, source === 'host close' ? 1 : 0)
      assert.equal(wc.stopped, source !== 'native teardown')
      assert.equal(policyReads, 0)
      assert.equal(wc.listenerCount('destroyed'), 0)
      assert.equal(wc.listenerCount('render-process-gone'), 0)
      assert.equal(wc.listenerCount('did-start-navigation'), 0)
      assert.equal((await f.invoke(wc, { method: 'describe', nonce })).ok, false)
      assert.equal(f.calls.length, 0)
      await f.host.dispose()
      assert.equal(f.handlers.size, 0)
      assert.equal(f.profile.changes + f.profile.cleared + f.profile.closedConnections, 0)
    } finally { await f.host.dispose() }
  })
}

test('native deferred destruction must attest revocation synchronously on close', async () => {
  const f = fixture()
  try {
    const opened = await f.open() as { viewId: string }, wc = f.latest(), nonce = await f.hello()
    wc.deferDestruction = true
    await f.host.closeView(opened.viewId, user)
    assert.equal(wc.destroyed, false)
    assert.equal(wc.info?.revoked, true)
    assert.equal(wc.listenerCount('did-start-navigation'), 0)
    assert.equal((await f.invoke(wc, { method: 'describe', nonce })).ok, false)
    assert.equal(f.profile.changes + f.profile.cleared, 0)
    wc.deferDestruction = false; wc.close()
  } finally { await f.host.dispose() }
})

for (const source of ['host close', 'render-process-gone'] as const) {
  for (const policy of ['unrevoked', 'unavailable'] as const) {
    test(`${source} with ${policy} native policy and no destroyed event fails closed`, async () => {
      const f = fixture()
      const opened = await f.open() as { viewId: string }, wc = f.latest(), nonce = await f.hello()
      wc.deferDestruction = true; wc.revokeOnClose = false
      if (policy === 'unavailable') wc.info = null
      let destroyedEvents = 0
      wc.once('destroyed', () => { destroyedEvents++ })
      if (source === 'host close') await assert.rejects(f.host.closeView(opened.viewId, user), { code: 'INTERNAL_ERROR' })
      else wc.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
      assert.equal(wc.stopped, true)
      assert.equal(wc.isDestroyed(), false)
      assert.equal(destroyedEvents, 0)
      assert.equal(wc.info?.revoked, policy === 'unrevoked' ? false : undefined)
      assert.equal((await f.invoke(wc, { method: 'describe', nonce })).ok, false)
      assert.equal(wc.listenerCount('did-start-navigation'), 0)
      await assert.rejects(f.host.dispose(), (error: unknown) => error instanceof AggregateError &&
        error.errors.some(cause => cause.message === 'Native app view did not attest revocation after close'))
      wc.deferDestruction = false; wc.close()
      assert.equal(f.profile.changes + f.profile.cleared + f.profile.closedConnections, 0)
    })
  }
}

test('native view path limitations reject unsupported asset names without changing the bundle contract', async () => {
  const f = fixture()
  try {
    for (const path of ['ui/my script.js', 'ui/café.js']) {
      const files = { ...bundle.files, [path]: Buffer.from('unexecuted').toString('base64') }
      await assert.rejects(f.host.openView!({ bundle: { ...bundle, files }, installation, view: 'main' }),
        (error: unknown) => error instanceof AppContractError && error.code === 'CAPABILITY_UNAVAILABLE' && /ASCII asset paths/.test(error.message))
    }
    assert.equal(f.descriptors.length, 0)
    assert.equal(f.commands.length, 0)
  } finally { await f.host.dispose() }
})

test('closeView authorizes actual current document owner, denying stale, cross-view, agent and management closes', async () => {
  const f = fixture()
  try {
    const first = await f.open() as { viewId: string }, wc = f.latest(), nonce = await f.hello()
    await f.invoke(wc, { method: 'describe', nonce })
    const principal = f.calls[0].principal
    const second = await f.open() as { viewId: string }
    await assert.rejects(f.host.closeView(first.viewId, { kind: 'agent', id: 'agent' }), /bound document/)
    await assert.rejects(f.host.closeView(second.viewId, principal), /bound document/)
    const management = await f.host.openManagement() as { viewId: string }
    await assert.rejects(f.host.closeView(management.viewId, principal), /bound document/)
    await assert.rejects(f.host.closeView(first.viewId, { ...principal, epoch: 1 }), /bound document/)
    wc.navigate(wc.url)
    await assert.rejects(f.host.closeView(first.viewId, principal), /bound document/)
    const next = await f.hello(wc)
    await f.invoke(wc, { method: 'describe', nonce: next })
    await f.host.closeView(first.viewId, f.calls.at(-1)!.principal)
    assert.equal(wc.destroyed, true)
    await f.host.closeView(management.viewId, user)
  } finally { await f.host.dispose() }
})

test('preload sources are separate least-authority standalone bridges', async () => {
  const app = await readFile(new URL('../../src/preload/apps.ts', import.meta.url), 'utf8')
  const admin = await readFile(new URL('../../src/preload/apps-admin.ts', import.meta.url), 'utf8')
  assert.match(app, /const CHANNEL = 'radius:apps:view'/)
  assert.match(admin, /const CHANNEL = 'radius:apps:admin'/)
  assert.doesNotMatch(app, /radiusAppsAdmin|browserShell|exposeInMainWorld\('electron'/)
  for (const method of ['getInstance', 'listRuns', 'cancelRun', 'listArtifacts', 'openArtifact', 'listTriggers']) {
    assert.match(app, new RegExp(`${method}: .*call\\('${method}'`))
  }
  assert.doesNotMatch(app, /\b(?:call|install|grant|configure|schedule):/)
  for (const source of [app, admin]) {
    assert.match(source, /process\.isMainFrame/)
    assert.doesNotMatch(source, /from ['"](?:node:|.*main\/)/)
  }
})
