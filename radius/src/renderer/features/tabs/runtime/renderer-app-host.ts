import type { RadiusAutomationCommand } from '@sandbox-technologies/radius-cli/protocol'
import type { TabManager } from './tab-manager'

const SCHEME = 'radius-app-view'
const CONTEXT_TTL = 60_000
const MAX_TARGETS = 256
export const APP_DRAFT_UNAVAILABLE = 'chat.draft requires a destination-bound, create-if-empty mounted chat-page composer API. The current chat-command-bridge set-draft writes conversation state, not the surface-local draft; sidechat/global-chat fallback is forbidden.'
function fail(code: string, message: string): never { throw Object.assign(new Error(message), { code }) }
function options(command: RadiusAutomationCommand, keys: readonly string[]): Record<string, unknown> {
  if (command.subject !== undefined || !command.options || Object.keys(command.options).some(key => !keys.includes(key))) {
    fail('INVALID_ARGUMENT', 'Invalid private app host arguments')
  }
  return command.options
}
function nativeId(value: unknown): number {
  const match = typeof value === 'string' ? /^tab_([1-9]\d*)$/.exec(value) : null
  const id = match ? Number(match[1]) : NaN
  if (!Number.isSafeInteger(id)) fail('INVALID_ARGUMENT', 'Private app operation requires an explicit native tab ID')
  return id
}
type NativeNamespace = Pick<ElectronWebContentsNamespace, 'fromId' | 'getCurrentWindowSnapshot'>
interface Dependencies {
  manager: Pick<TabManager, 'adopt' | 'has' | 'foldNativeSnapshotOrder' | 'splitWithNewTab'>
  native?: () => NativeNamespace
  now?: () => number
  newId?: () => string
}
interface Target {
  tab: ElectronWebContents
  windowId: number
  expires: number
  valid: boolean
  url: string
  cleanup(): void
}
function getWebContentsNamespace(): NativeNamespace {
  const native = typeof window === 'undefined' ? undefined : window.webContents
  if (!native || typeof native.fromId !== 'function' ||
    typeof native.getCurrentWindowSnapshot !== 'function') fail('CAPABILITY_UNAVAILABLE', 'Required native Electron tab APIs are unavailable')
  return native
}

/** PRIVATE main-to-trusted-shell adapter. Never wire this to page IPC or public CLI dispatch. */
export class RendererAppHost {
  private readonly targets = new Map<string, Target>()
  private readonly native: () => NativeNamespace
  private readonly now: () => number
  private readonly newId: () => string
  private disposed = false
  constructor(private readonly dependencies: Dependencies) {
    this.native = dependencies.native ?? getWebContentsNamespace
    this.now = dependencies.now ?? Date.now
    this.newId = dependencies.newId ?? (() => crypto.randomUUID())
  }
  private prune(): void {
    for (const [id, target] of this.targets) if (!target.valid || target.expires <= this.now()) {
      target.cleanup()
      this.targets.delete(id)
    }
  }
  private member(id: number): ElectronWebContents | null {
    const native = this.native()
    const snapshot = native.getCurrentWindowSnapshot()
    if (!snapshot.membershipComplete) fail('CAPABILITY_UNAVAILABLE', 'Native window membership is not complete')
    if (!snapshot.ids.includes(id)) return null
    const tab = native.fromId(id, { adopt: true })
    return tab && !tab.isDestroyed ? tab : null
  }
  private target(input: Record<string, unknown>, windowId: number): Target {
    this.prune()
    const id = nativeId(input.tabId)
    const token = typeof input.documentId === 'string' ? input.documentId : ''
    const target = this.targets.get(token)
    if (!target || !target.valid || target.windowId !== windowId || target.tab.id !== id ||
      target.tab.isDestroyed || target.tab.url !== target.url || this.member(id) !== target.tab) {
      fail('TARGET_EXPIRED', 'Captured native tab document is no longer current in this window')
    }
    return target
  }
  async execute(command: RadiusAutomationCommand, windowId: number): Promise<unknown> {
    if (this.disposed) fail('TARGET_EXPIRED', 'App renderer host was released')
    if (command.resource !== 'apps' || !command.verb.startsWith('host.')) fail('PERMISSION_DENIED', 'Only private app host commands are supported')
    if (!Number.isSafeInteger(windowId) || windowId <= 0) fail('INVALID_ARGUMENT', 'Trusted window identity is required')
    switch (command.verb) {
      case 'host.adoptView': {
        const input = options(command, ['tabId', 'url', 'title'])
        const id = nativeId(input.tabId)
        let url: URL
        try { url = new URL(String(input.url)) } catch { return fail('INVALID_ARGUMENT', 'Invalid app view URL') }
        if (typeof input.url !== 'string' || url.href !== input.url || url.protocol !== `${SCHEME}:` ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(url.hostname) ||
          url.username || url.password || url.port || url.search || url.hash || url.pathname === '/' ||
          typeof input.title !== 'string' || !input.title || input.title.length > 256 || /\p{Cc}/u.test(input.title)) {
          fail('PERMISSION_DENIED', 'Invalid private app view adoption descriptor')
        }
        const tab = this.member(id)
        // The main process already admitted and inserted this holder. Membership
        // and native order are authoritative; no create, navigation, or focus fallback.
        // First navigation need not have committed yet. Document URL/nonce
        // admission belongs to the main-process bridge, not this UI projection.
        if (!tab) fail('CAPABILITY_UNAVAILABLE', 'Native app tab was not committed to the current window')
        if (!this.dependencies.manager.has(tab)) this.dependencies.manager.adopt(tab, { active: false, seedFromNative: true })
        this.dependencies.manager.foldNativeSnapshotOrder(this.native().getCurrentWindowSnapshot().ids, [tab])
        return { id: `tab_${tab.id}` }
      }
      case 'host.captureTarget': {
        const input = options(command, ['tabId'])
        this.prune()
        if (this.targets.size >= MAX_TARGETS) fail('LIMIT_EXCEEDED', 'Too many captured native targets')
        const tab = this.member(nativeId(input.tabId))
        if (!tab) return { documentId: null }
        if (!tab.ensureEventClientBinding()) fail('CAPABILITY_UNAVAILABLE', 'Native document lifecycle event binding is unavailable')
        const target: Target = { tab, windowId, expires: this.now() + CONTEXT_TTL, valid: true, url: tab.url, cleanup: () => {} }
        // Native holder emits these for primary-main-frame navigation, including same-URL reloads.
        const invalidate = (): void => { target.valid = false }
        const events = ['did-start-navigation', 'did-navigate', 'did-navigate-in-page', 'destroyed']
        for (const event of events) tab.addEventListener(event, invalidate)
        target.cleanup = () => { for (const event of events) tab.removeEventListener(event, invalidate) }
        const documentId = this.newId()
        this.targets.set(documentId, target)
        return { documentId }
      }
      case 'host.validateTarget': {
        const input = options(command, ['tabId', 'documentId'])
        try { this.target(input, windowId); return { valid: true } } catch { return { valid: false } }
      }
      case 'host.split': {
        const input = options(command, ['tabId', 'documentId', 'direction'])
        if (!['left', 'right', 'up', 'down'].includes(input.direction as string)) fail('INVALID_ARGUMENT', 'Unsupported native split direction')
        const target = this.target(input, windowId)
        const snapshot = this.native().getCurrentWindowSnapshot()
        // Current split primitive anchors native selection. It cannot silently focus a background tab.
        if (snapshot.activeTabId !== target.tab.id) fail('CAPABILITY_UNAVAILABLE', 'Native split cannot preserve foreground focus for a background anchor')
        if (typeof this.dependencies.manager.splitWithNewTab !== 'function') fail('CAPABILITY_UNAVAILABLE', 'Native composite split is unavailable')
        const result = this.dependencies.manager.splitWithNewTab(target.tab, undefined, {
          direction: input.direction as BrowserShellElectronWebContentsTabSplitDirection,
          active: false, activeTab: 'anchor', expectedRevision: snapshot.revision,
        })
        return { tabId: `tab_${result.tab.id}`, anchorTabId: `tab_${target.tab.id}`, nativeRevision: result.snapshot.revision }
      }
      case 'host.createDraft': {
        const input = options(command, ['tabId', 'documentId', 'text'])
        this.target(input, windowId)
        if (typeof input.text !== 'string' || input.text.length > 128 * 1024) fail('INVALID_ARGUMENT', 'Invalid draft text')
        // Do not call updateConversationInputState, setPendingSeedForBrowserTab or a global chat opener:
        // none offers a document/surface-bound create-if-empty commit for mounted local composers.
        return fail('CAPABILITY_UNAVAILABLE', APP_DRAFT_UNAVAILABLE)
      }
      default: return fail('PERMISSION_DENIED', 'Private app host verb is not exposed')
    }
  }
  dispose(): void {
    this.disposed = true
    for (const target of this.targets.values()) target.cleanup()
    this.targets.clear()
  }
}
