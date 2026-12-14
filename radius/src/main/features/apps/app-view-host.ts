import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { App, IpcMain, IpcMainInvokeEvent, Session, WebContents, WebFrameMain } from 'electron'
import { APP_LIMITS, AppContractError, type AppPrincipal, type JsonValue } from '../../../shared/apps/contract'

import { RADIUS_APP_VIEW_SCHEME } from '../../../shared/apps/view-scheme'
export { RADIUS_APP_VIEW_SCHEME } from '../../../shared/apps/view-scheme'
// Keep the sandbox preload's literal in sync; importing main code there would expose Node dependencies.
export const RADIUS_APP_VIEW_IPC = 'radius:apps:view'
export const RADIUS_APPS_ADMIN_IPC = 'radius:apps:admin'
const MAX_VIEWS = 32
const MAX_PENDING = 8
const MAX_DOCUMENT_CALLS = 4096
const MAX_WINDOW_CALLS = 120
const MAX_SOURCE_BYTES = 64 * 1024 * 1024

/** Identity only. App views must never mutate or clear their owning profile Session. */
export type AppViewSession = Pick<Session, 'storagePath'>
export interface NativeAppViewDescriptor {
  id: string
  mode: AppViewDocument['kind']
  url: string
  preload?: string
  inlineScriptHashes?: string[]
  assets: Array<{ url: string; mimeType: string; data: Buffer }>
}
export interface NativeAppViewInfo {
  version: 1
  viewId: string
  mode: AppViewDocument['kind']
  url: string
  ownerWebContentsId: number
  storageId: string
  storageDomain: 'radiusapps'
  inMemory: true
  fixedPartition: true
  preload: string | null
  preloadSha256: string | null
  sessionPreloads: false
  contentViewPreloads: false
  revoked: boolean
}
export type AppViewContents = Pick<WebContents, 'id' | 'isDestroyed' | 'getURL' | 'getTitle' |
  'mainFrame' | 'setWindowOpenHandler' | 'on' | 'removeListener' | 'stop' | 'close'> & {
  session: AppViewSession
  /** Native Electron method is absent from the published upstream TS surface. Fail closed without it. */
  getLastWebPreferences?: () => Electron.WebPreferences
  getAppViewInfo?: () => NativeAppViewInfo | null
}
export interface AppViewOwner {
  session: AppViewSession
  webContents: Pick<AppViewContents, 'id' | 'isDestroyed'>
  isCurrent(): boolean
  /** Synchronous main-process native creation; admission runs inside this call. */
  createAppTab(descriptor: NativeAppViewDescriptor): unknown
  /** Mirror an already committed native holder, never create or activate a tab. */
  adoptTab(input: { tabId: string; url: string; title: string }): Promise<unknown>
}
export interface AppViewElectronPorts {
  app: Pick<App, 'on' | 'removeListener'>
  ipcMain: Pick<IpcMain, 'handle' | 'removeHandler'>
  session: { fromPartition(partition: string, options?: { cache: boolean }): AppViewSession }
  webContents: {
    fromId(id: number): AppViewContents | undefined
    getAllWebContents?(): AppViewContents[]
  }
}
export interface AppViewDocument {
  kind: 'app' | 'artifact' | 'management'
  installationId: string
  instanceId?: string
  releaseDigest: string
  epoch?: number
  title: string
  entry: string
  /** Verified, immutable package/artifact bytes; never paths into an authoring directory. */
  files: ReadonlyMap<string, Buffer>
}
interface View {
  id: string
  input: AppViewDocument
  origin: string
  url: string
  owner?: AppViewOwner
  preload: string | null
  preloadSha256: string | null
  attestation?: NativeAppViewInfo
  contents?: AppViewContents
  contentsDestroyed: boolean
  frame?: WebFrameMain
  nonce?: string
  documentEpoch: number
  navigating: boolean
  revoked: boolean
  opening: boolean
  pending: number
  calls: number
  rateStart: number
  rateCalls: number
  cleanups: Array<() => void>
  cleanup?: Promise<void>
  sourceBytes: number
}
type Dispatcher = (principal: AppPrincipal, operation: string, input?: unknown) => Promise<JsonValue>
interface Options {
  electron: AppViewElectronPorts
  preloadPath: string
  adminPreloadPath: string
  dispatch: Dispatcher
  dispatchAdmin?: (operation: string, input: unknown) => Promise<JsonValue>
  selectOwner(): Promise<AppViewOwner>
}
type BridgeRequest = { method: string; nonce?: string; action?: string; input?: unknown; contextHandle?: string; runId?: string; artifactId?: string; after?: number; operation?: string }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
function fail(code: string, message: string): never { throw new AppContractError(code, message) }

export function safeAppAssetPath(path: string): boolean {
  return path.length > 0 && path.length <= 2048 && !/[\\%?#:\p{Cc}]/u.test(path) &&
    path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}
// A view-host limitation of the experimental native loader, not a restriction
// on bundle/manifest paths. Percent-encoded aliases are deliberately unsupported.
function nativeAppAssetPath(path: string): boolean { return /^[A-Za-z0-9_./-]+$/.test(path) }
function encodePath(path: string): string { return path.split('/').map(encodeURIComponent).join('/') }
const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', json: 'application/json', txt: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2',
}
function request(value: unknown, admin: boolean): BridgeRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_ARGUMENT', 'Invalid app bridge request')
  const input = value as Record<string, unknown>
  const methods: Record<string, string[]> = admin ? { hello: [], call: ['nonce', 'operation', 'input'] } : {
    hello: [], describe: ['nonce'], invoke: ['nonce', 'action', 'input', 'contextHandle'],
    getRun: ['nonce', 'runId'], events: ['nonce', 'after'],
    getInstance: ['nonce'], listRuns: ['nonce'], cancelRun: ['nonce', 'runId'],
    listArtifacts: ['nonce'], openArtifact: ['nonce', 'artifactId'], listTriggers: ['nonce'],
  }
  if (typeof input.method !== 'string' || !Object.hasOwn(methods, input.method) ||
    Object.keys(input).some(key => key !== 'method' && !methods[input.method as string].includes(key))) {
    fail('PERMISSION_DENIED', 'App bridge method or argument is not exposed')
  }
  let bytes: number
  try { bytes = Buffer.byteLength(JSON.stringify(value)) } catch { return fail('INVALID_ARGUMENT', 'Request must be JSON') }
  if (bytes > APP_LIMITS.inputBytes) fail('LIMIT_EXCEEDED', 'App bridge request is too large')
  const parsed: BridgeRequest = { method: input.method }
  for (const key of ['nonce', 'action', 'contextHandle', 'runId', 'artifactId', 'operation'] as const) {
    const value = input[key]
    if (value !== undefined) {
      if (typeof value !== 'string') fail('INVALID_ARGUMENT', 'Invalid app bridge argument type')
      parsed[key] = value
    }
  }
  if (input.after !== undefined) {
    if (typeof input.after !== 'number' || !Number.isSafeInteger(input.after) || input.after < 0) fail('INVALID_ARGUMENT', 'Invalid event cursor')
    parsed.after = input.after
  }
  if (Object.hasOwn(input, 'input')) parsed.input = input.input
  return parsed
}

// A single IPC handler supports profile-scoped hosts without replacing another host's handler.
const routers = new WeakMap<AppViewElectronPorts['ipcMain'], Set<RadiusAppViewHost>>()
const issuedContents = new WeakSet<AppViewContents>()
// Retain native identities after close: a recycled partition must never be readmitted.
const issuedStorageIds = new Set<string>()

/** Native-isolated document ownership, not an execution lease. Close never cancels a run. */
export class RadiusAppViewHost {
  private readonly views = new Set<View>()
  private readonly contents = new Map<AppViewContents, View>()
  private creating?: View
  private readonly cleanupJobs = new Set<Promise<void>>()
  private readonly failures: unknown[] = []
  private disposed = false
  private disposal?: Promise<void>
  private sourceBytes = 0

  constructor(private readonly options: Options) {
    let owners = routers.get(options.electron.ipcMain)
    if (!owners) {
      owners = new Set()
      routers.set(options.electron.ipcMain, owners)
      const activeOwners = owners
      for (const channel of [RADIUS_APP_VIEW_IPC, RADIUS_APPS_ADMIN_IPC]) options.electron.ipcMain.handle(channel, async (event, raw) => {
        try {
          const owner = [...activeOwners].find(candidate => candidate.contents.has(event.sender))
          if (!owner) fail('PERMISSION_DENIED', 'Sender is not an app view')
          return { ok: true, value: await owner.handle(event, raw, channel === RADIUS_APPS_ADMIN_IPC) }
        } catch (error) {
          return { ok: false, error: { code: error instanceof AppContractError ? error.code : 'INTERNAL_ERROR',
            message: error instanceof AppContractError ? error.message : 'App request failed' } }
        }
      })
    }
    owners.add(this)
    // Synchronous listener is installed before any isolated WebContents can be created.
    options.electron.app.on('web-contents-created', this.created)
  }

  private readonly created = (_event: Electron.Event, contents: WebContents): void => {
    // Only the synchronous, host-initiated native call may mint a view. A copied
    // URL, shared Session, or later creation event can never acquire authority.
    const view = this.creating
    if (!view) return
    if (issuedContents.has(contents)) { void this.release(view); return }
    issuedContents.add(contents)
    if (view.revoked || view.contents) {
      contents.close({ waitForBeforeUnload: false })
      void this.release(view)
      return
    }
    this.attach(view, contents)
  }

  async open(input: AppViewDocument): Promise<JsonValue> {
    if (this.disposed) fail('APP_DISABLED', 'App view host is disposed')
    if (!safeAppAssetPath(input.entry) || !input.files.has(input.entry)) fail('INVALID_ARGUMENT', 'Invalid view entry')
    if (!nativeAppAssetPath(input.entry)) fail('CAPABILITY_UNAVAILABLE', 'Native app views currently require ASCII asset paths using letters, numbers, underscore, hyphen, dot and slash')
    if (!input.title || input.title.length > 256 || /\p{Cc}/u.test(input.title)) fail('INVALID_ARGUMENT', 'Invalid view title')
    if (input.files.size > APP_LIMITS.bundleFiles) fail('LIMIT_EXCEEDED', 'Too many view resources')
    let bytes = 0
    const files = new Map<string, Buffer>()
    for (const [path, data] of input.files) {
      if (!safeAppAssetPath(path) || !Buffer.isBuffer(data)) fail('INVALID_ARGUMENT', 'Invalid view resource')
      if (!nativeAppAssetPath(path)) fail('CAPABILITY_UNAVAILABLE', 'Native app views currently require ASCII asset paths using letters, numbers, underscore, hyphen, dot and slash')
      bytes += data.byteLength
      if (data.byteLength > APP_LIMITS.bundleFileBytes || bytes > APP_LIMITS.bundleBytes) fail('LIMIT_EXCEEDED', 'View source limit exceeded')
      files.set(path, Buffer.from(data))
    }
    if (this.views.size >= MAX_VIEWS) fail('LIMIT_EXCEEDED', 'At most 32 app views may be open')
    if (this.sourceBytes + bytes > MAX_SOURCE_BYTES) fail('LIMIT_EXCEEDED', 'App view source memory quota exceeded')
    const id = randomUUID()
    const origin = `${RADIUS_APP_VIEW_SCHEME}://${id}`
    const preload = input.kind === 'artifact' ? null : input.kind === 'management' ? this.options.adminPreloadPath : this.options.preloadPath
    if (preload !== null && !isAbsolute(preload)) fail('INVALID_ARGUMENT', 'App preload must be an absolute host path')
    const view: View = { id, input: { ...input, files }, origin, url: `${origin}/${encodePath(input.entry)}`,
      preload, preloadSha256: null, documentEpoch: 0, navigating: false,
      revoked: false, contentsDestroyed: false, opening: true, pending: 0,
      calls: 0, rateStart: Date.now(), rateCalls: 0, cleanups: [], sourceBytes: bytes }
    this.sourceBytes += bytes
    this.views.add(view)
    try {
      const owner = await this.options.selectOwner()
      view.owner = owner
      if (this.disposed || view.revoked) fail('TARGET_EXPIRED', 'App view was revoked before creation')
      if (!owner.isCurrent() || owner.webContents.isDestroyed() || typeof owner.createAppTab !== 'function') {
        fail('CAPABILITY_UNAVAILABLE', 'Native app view owner is unavailable')
      }
      // Electron's fs reader is ASAR-aware. No await between this trusted byte
      // snapshot and native creation; native attests the bytes it actually serves.
      try { view.preloadSha256 = preload === null ? null : createHash('sha256').update(readFileSync(preload)).digest('hex') }
      catch { fail('CAPABILITY_UNAVAILABLE', 'Trusted app preload could not be read') }
      const entry = files.get(view.input.entry) ?? fail('INVALID_ARGUMENT', 'Missing immutable view entry')
      const descriptor: NativeAppViewDescriptor = { id, mode: view.input.kind, url: view.url,
        ...(preload === null ? {} : { preload }),
        ...(view.input.kind === 'management' ? { inlineScriptHashes: [...entry.toString('utf8')
          .matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)]
          .map(match => createHash('sha256').update(match[1]).digest('base64')) } : {}),
        assets: [...files].map(([path, data]) => ({ url: `${origin}/${encodePath(path)}`,
          mimeType: MIME[path.split('.').at(-1)?.toLowerCase() ?? ''] ?? 'application/octet-stream', data: Buffer.from(data) })),
      }
      let result: unknown
      this.creating = view
      try { result = owner.createAppTab(descriptor) }
      catch (error) {
        if (error instanceof AppContractError) throw error
        fail('CAPABILITY_UNAVAILABLE', 'Native isolated app tab creation failed')
      } finally { this.creating = undefined }
      const details = result as { webContentsHandleId?: unknown; webContents?: AppViewContents } | null
      const nativeId = details?.webContentsHandleId
      const contents = details?.webContents
      // Creation admission MUST have happened synchronously; never retrofit first-navigation guards.
      if (!Number.isSafeInteger(nativeId) || (nativeId as number) <= 0 || !contents || contents !== view.contents ||
        this.options.electron.webContents.fromId(contents.id) !== contents || !view.attestation ||
        !this.nativeAdmission(view, contents) || view.revoked) {
        // A missing creation event is never repaired after load. Close only a
        // positively attested result, not an ordinary tab in the shared Session.
        if (contents && !issuedContents.has(contents) && this.nativeAdmission(view, contents)) {
          issuedContents.add(contents)
          view.contents = contents
        }
        fail('CAPABILITY_UNAVAILABLE', 'Native app view was not admitted at WebContents creation')
      }
      const tabId = `tab_${nativeId}`
      const adopted = await owner.adoptTab({ tabId, url: view.url, title: view.input.title })
      if ((adopted as { id?: unknown } | null)?.id !== tabId || !this.nativeAdmission(view, contents)) {
        fail('CAPABILITY_UNAVAILABLE', 'Native app view adoption was not acknowledged by its owning window')
      }
      if (view.revoked || this.disposed) fail('TARGET_EXPIRED', 'App view was revoked during creation')
      return { viewId: view.id, tabId, url: view.url }
    } catch (error) {
      await this.release(view)
      throw error
    } finally {
      view.opening = false
      if (view.revoked) this.views.delete(view)
    }
  }

  private nativeAdmission(view: View, contents: AppViewContents): NativeAppViewInfo | null {
    try {
      const owner = view.owner
      const info = contents.getAppViewInfo?.()
      const prefs = contents.getLastWebPreferences?.()
      if (!owner || !owner.isCurrent() || owner.webContents.isDestroyed() || contents.isDestroyed() ||
        contents.session !== owner.session || !info || info.version !== 1 || info.revoked !== false ||
        info.viewId !== view.id || info.mode !== view.input.kind || info.url !== view.url ||
        info.ownerWebContentsId !== owner.webContents.id || typeof info.storageId !== 'string' || !UUID.test(info.storageId) ||
        info.storageDomain !== 'radiusapps' || info.inMemory !== true || info.fixedPartition !== true ||
        info.preload !== view.preload || info.preloadSha256 !== view.preloadSha256 ||
        info.sessionPreloads !== false || info.contentViewPreloads !== false ||
        (view.attestation ? info.storageId !== view.attestation.storageId : issuedStorageIds.has(info.storageId)) ||
        !prefs || prefs.sandbox !== true || prefs.nodeIntegration !== false || prefs.contextIsolation !== true ||
        prefs.nodeIntegrationInSubFrames !== false || prefs.nodeIntegrationInWorker !== false || prefs.webviewTag !== false ||
        prefs.webSecurity !== true || prefs.allowRunningInsecureContent !== false ||
        prefs.javascript !== (view.input.kind !== 'artifact')) return null
      return info
    } catch { return null }
  }

  private invalidate(view: View): void {
    view.nonce = undefined
    view.frame = undefined
    view.documentEpoch++
  }

  private attach(view: View, contents: AppViewContents): void {
    view.contents = contents
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    const info = this.nativeAdmission(view, contents)
    if (!info) {
      void this.release(view)
      return
    }
    issuedStorageIds.add(info.storageId)
    view.attestation = Object.freeze({ ...info })
    this.contents.set(contents, view)
    const navigation = (event: Electron.Event & { url?: string; isMainFrame?: boolean }, url?: string): void => {
      if (event.isMainFrame === false || view.revoked || (event.url ?? url) !== view.url) event.preventDefault()
    }
    const start = (_event: Electron.Event, _url: string, _inPlace: boolean, main: boolean): void => {
      if (main === false) return
      this.invalidate(view)
      view.navigating = true
    }
    const committed = (): void => {
      // A new document may obtain a new nonce, never reuse the old document's authority.
      view.navigating = false
      this.invalidate(view)
      if (contents.getURL() !== view.url) void this.release(view)
    }
    const destroyed = (): void => {
      // This exact contents' native event is teardown proof even when its
      // reachable wrapper reports isDestroyed() === false and has no policy.
      view.contentsDestroyed = true
      void this.release(view)
    }
    const renderProcessGone = (): void => { void this.release(view) }
    const prevent = (event: Electron.Event): void => event.preventDefault()
    contents.on('will-navigate', navigation)
    contents.on('will-frame-navigate', navigation)
    contents.on('will-redirect', navigation)
    contents.on('did-start-navigation', start)
    contents.on('did-navigate', committed)
    contents.on('did-navigate-in-page', committed)
    contents.on('will-attach-webview', prevent)
    contents.on('will-prevent-unload', prevent)
    contents.on('destroyed', destroyed)
    contents.on('render-process-gone', renderProcessGone)
    view.cleanups.push(() => {
      contents.removeListener('will-navigate', navigation)
      contents.removeListener('will-frame-navigate', navigation)
      contents.removeListener('will-redirect', navigation)
      contents.removeListener('did-start-navigation', start)
      contents.removeListener('did-navigate', committed)
      contents.removeListener('did-navigate-in-page', committed)
      contents.removeListener('will-attach-webview', prevent)
      contents.removeListener('will-prevent-unload', prevent)
      contents.removeListener('destroyed', destroyed)
      contents.removeListener('render-process-gone', renderProcessGone)
    })
  }

  private admitted(view: View, event: IpcMainInvokeEvent, nonce?: string): void {
    const contents = view.contents
    // A lost native/owner binding is terminal for this view, not a temporary
    // failure that could resurrect an old document nonce when a profile returns.
    if (contents && !view.revoked && !this.nativeAdmission(view, contents)) void this.release(view)
    if (this.disposed || view.revoked || view.input.kind === 'artifact' || view.navigating ||
      !contents || event.sender !== contents ||
      event.senderFrame !== contents.mainFrame || !event.senderFrame || event.senderFrame.detached ||
      event.senderFrame.url !== view.url || contents.getURL() !== view.url ||
      (nonce !== undefined && (!nonce || view.nonce !== nonce || view.frame !== event.senderFrame))) {
      fail('TARGET_EXPIRED', 'App document is not admitted or is no longer current')
    }
  }

  private async handle(event: IpcMainInvokeEvent, raw: unknown, admin: boolean): Promise<JsonValue> {
    const view = this.contents.get(event.sender) ?? fail('PERMISSION_DENIED', 'Sender is not an app view')
    if (admin !== (view.input.kind === 'management')) fail('PERMISSION_DENIED', 'Wrong app document bridge namespace')
    this.admitted(view, event)
    const input = request(raw, admin)
    if (Date.now() - view.rateStart >= 60_000) { view.rateStart = Date.now(); view.rateCalls = 0 }
    if (++view.calls > MAX_DOCUMENT_CALLS || ++view.rateCalls > MAX_WINDOW_CALLS || view.pending >= MAX_PENDING) {
      fail('LIMIT_EXCEEDED', 'App bridge call limit exceeded')
    }
    if (input.method === 'hello') {
      if (!view.nonce) { view.nonce = randomUUID(); view.frame = event.senderFrame ?? fail('TARGET_EXPIRED', 'App frame was detached') }
      return { nonce: view.nonce }
    }
    if (typeof input.nonce !== 'string') fail('PERMISSION_DENIED', 'Missing document nonce')
    this.admitted(view, event, input.nonce)
    const epoch = view.documentEpoch
    const principal: AppPrincipal = admin ? { kind: 'user', id: `management_${view.id}/${epoch}` } : {
      kind: 'view', id: `view_${view.id}/${epoch}`, installationId: view.input.installationId,
      ...(view.input.instanceId ? { instanceId: view.input.instanceId } : {}),
      epoch: view.input.epoch, releaseDigest: view.input.releaseDigest,
    }
    const owner = { installationId: view.input.installationId,
      ...(view.input.instanceId ? { instanceId: view.input.instanceId } : {}) }
    let operation: string
    let args: unknown
    switch (input.method) {
      case 'call':
        if (!admin || typeof input.operation !== 'string' || input.operation.length > 100) return fail('INVALID_ARGUMENT', 'Invalid management operation')
        operation = input.operation; args = input.input ?? {}; break
      case 'describe': operation = 'apps.describe'; args = owner; break
      case 'invoke': operation = 'apps.invoke'; args = { ...owner, action: input.action, input: input.input,
        ...(input.contextHandle !== undefined ? { contextHandle: input.contextHandle } : {}), idempotencyKey: randomUUID() }; break
      case 'getRun': operation = 'runs.get'; args = { runId: input.runId }; break
      case 'events': operation = 'events.list'; args = { ...owner, after: input.after ?? 0 }; break
      case 'getInstance':
        // An unbound root has no instance. Validate its installation authority,
        // but never discover or select an instance on the document's behalf.
        operation = owner.instanceId ? 'instances.get' : 'apps.describe'; args = owner; break
      case 'listRuns': operation = 'runs.list'; args = owner; break
      case 'cancelRun': operation = 'runs.cancel'; args = { runId: input.runId }; break
      case 'listArtifacts': operation = 'artifacts.list'; args = owner; break
      case 'openArtifact': operation = 'artifacts.open'; args = { artifactId: input.artifactId }; break
      // triggers.list accepts installationId only; runtime scopes by principal.instanceId.
      case 'listTriggers': operation = 'triggers.list'; args = { installationId: owner.installationId }; break
      default: return fail('PERMISSION_DENIED', 'App bridge method is not exposed')
    }
    view.pending++
    try {
      const value = admin && this.options.dispatchAdmin
        ? await this.options.dispatchAdmin(operation, args)
        : await this.options.dispatch(principal, operation, args)
      this.admitted(view, event, input.nonce)
      if (view.documentEpoch !== epoch) fail('TARGET_EXPIRED', 'App document changed while awaiting reply')
      if (Buffer.byteLength(JSON.stringify(value)) > APP_LIMITS.outputBytes) fail('LIMIT_EXCEEDED', 'App bridge reply exceeds output limit')
      return input.method === 'getInstance' && !owner.instanceId ? null : value
    } catch (error) {
      this.admitted(view, event, input.nonce)
      throw error
    } finally { view.pending-- }
  }

  revoke(installationId: string, instanceId?: string): void {
    for (const view of this.views) if (view.input.installationId === installationId &&
      (instanceId === undefined || view.input.instanceId === instanceId)) void this.release(view)
  }

  async close(viewId: string, principal: AppPrincipal): Promise<JsonValue> {
    const view = [...this.views].find(candidate => candidate.id === viewId && !candidate.revoked)
    if (!view) fail('NOT_FOUND', 'View does not belong to this profile host')
    if (principal?.kind !== 'user') {
      const wc = view.contents
      if (principal?.kind !== 'view' || view.input.kind !== 'app' ||
        principal.id !== `view_${view.id}/${view.documentEpoch}` ||
        principal.installationId !== view.input.installationId || principal.instanceId !== view.input.instanceId ||
        principal.epoch !== view.input.epoch || principal.releaseDigest !== view.input.releaseDigest ||
        !view.nonce || view.navigating || !wc || wc.isDestroyed() || wc.mainFrame !== view.frame ||
        view.frame.detached || wc.getURL() !== view.url || view.frame.url !== view.url) {
        fail('PERMISSION_DENIED', 'Only the current bound document may close its own view')
      }
    }
    const failuresBefore = this.failures.length
    await this.release(view)
    if (this.failures.length > failuresBefore) fail('INTERNAL_ERROR', 'View was revoked but native cleanup failed')
    return { closed: true, viewId }
  }

  private release(view: View): Promise<void> {
    if (view.revoked) return view.cleanup ?? Promise.resolve()
    view.revoked = true
    this.sourceBytes -= view.sourceBytes
    view.sourceBytes = 0
    view.input = { ...view.input, files: new Map() }
    this.invalidate(view)
    const cleanup = async (): Promise<void> => {
      const attempt = (fn: () => void): void => { try { fn() } catch (error) { this.failures.push(error) } }
      const contents = view.contents
      if (contents) this.contents.delete(contents)
      if (contents && !view.contentsDestroyed && !contents.isDestroyed()) {
        attempt(() => contents.stop())
        attempt(() => {
          if (!view.contentsDestroyed && !contents.isDestroyed()) contents.close({ waitForBeforeUnload: false })
        })
        attempt(() => {
          // Fast native close may defer actual WebContents destruction, but must
          // synchronously revoke its asset loader, preload and isolated storage.
          if (!view.contentsDestroyed && !contents.isDestroyed()) {
            const info = contents.getAppViewInfo?.()
            if (!info || info.viewId !== view.id || info.revoked !== true) {
              throw new Error('Native app view did not attest revocation after close')
            }
          }
        })
      }
      for (const detach of view.cleanups.splice(0)) attempt(detach)
      // Native close retires the isolated asset loader and storage partition.
      // The shared profile Session belongs to ordinary tabs and is never cleared.
      if (!view.opening) this.views.delete(view)
    }
    const job = cleanup()
    view.cleanup = job
    this.cleanupJobs.add(job)
    void job.then(() => this.cleanupJobs.delete(job))
    return view.cleanup
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.disposed = true
    this.disposal = (async () => {
      await Promise.all([...this.views].map(view => this.release(view)))
      await Promise.all([...this.cleanupJobs])
      this.options.electron.app.removeListener('web-contents-created', this.created)
      const owners = routers.get(this.options.electron.ipcMain)
      owners?.delete(this)
      if (owners?.size === 0) {
        this.options.electron.ipcMain.removeHandler(RADIUS_APP_VIEW_IPC)
        this.options.electron.ipcMain.removeHandler(RADIUS_APPS_ADMIN_IPC)
        routers.delete(this.options.electron.ipcMain)
      }
      this.contents.clear()
      this.views.clear()
      if (this.failures.length) throw new AggregateError(this.failures, 'App view cleanup failed')
    })()
    return this.disposal
  }
}
