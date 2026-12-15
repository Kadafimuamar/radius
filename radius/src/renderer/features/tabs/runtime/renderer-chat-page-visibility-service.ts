import { isChatPageUrl } from '@shared/chat/chat-url'
import type { ChatPageVisibilityStatePayload } from '@shared/internal-pages/contracts/chat'
import type { NativeBrowserShellTabsSource } from '@renderer/features/native-shell/native-browser-shell-tabs-source'
import {
  fanOutInternalPageMessage,
  type NewtabHostWebContents,
} from '@renderer/features/tabs/internal-pages/newtab-host-bridge-helpers'
import {
  subscribeToNewtabReady,
  type NewtabReadyRequest,
} from '@renderer/features/tabs/internal-pages/newtab-events'
import type { BrowserTab } from './browser-tab-model'
import type { WebContentsHandle } from './tab-manager'

type ChatVisibilityWebContents = NewtabHostWebContents & {
  readonly boundToViewport?: boolean
  readonly viewportVisible?: boolean
  readonly pageVisible?: boolean
  readonly lifecycleVisibility?: string
  readonly loading?: boolean
}

type ChatVisibilitySource = Pick<NativeBrowserShellTabsSource, 'getSnapshot' | 'subscribe'>

interface RendererChatPageVisibilityEvents {
  available: () => boolean
  subscribeReady: (handler: (request: NewtabReadyRequest) => void) => () => void
}

interface RendererChatPageVisibilityScheduler {
  cancel: (timer: ReturnType<typeof setTimeout>) => void
  schedule: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
}

function isChatTab(tab: BrowserTab, wc: WebContentsHandle | null): boolean {
  return isChatPageUrl(wc?.url ?? null) || isChatPageUrl(tab.url)
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

export function buildChatPageVisibilityPayload(
  tab: BrowserTab,
  wc: ChatVisibilityWebContents,
  activeTabId: number | null,
  inSplitPane = false,
): ChatPageVisibilityStatePayload {
  const active = tab.tabId === activeTabId
  const nativePageVisible = readBoolean(wc.pageVisible)
  return {
    browserTabId: tab.tabId,
    inSplitPane,
    active,
    pageVisible: nativePageVisible ?? active,
    viewportVisible: readBoolean(wc.viewportVisible),
    boundToViewport: readBoolean(wc.boundToViewport),
    lifecycleVisibility: typeof wc.lifecycleVisibility === 'string'
      ? wc.lifecycleVisibility
      : active
        ? 'visible'
        : 'hidden',
    loading: readBoolean(wc.loading) ?? tab.loading,
    source: 'tab-runtime',
  }
}

function visibilityPayloadSignature(payload: ChatPageVisibilityStatePayload): string {
  return [
    payload.browserTabId,
    payload.inSplitPane,
    payload.active,
    payload.pageVisible,
    payload.viewportVisible,
    payload.boundToViewport,
    payload.lifecycleVisibility ?? '',
    payload.loading,
  ].join(':')
}

/** Publishes Chromium chat-page visibility from the authoritative tab source. */
export class RendererChatPageVisibilityService {
  private generation = 0
  private refreshRevision = 0
  private owner: object | null = null
  private source: ChatVisibilitySource | null = null
  private unsubscribeSource: (() => void) | null = null
  private unsubscribeReady: (() => void) | null = null
  private readonly lastSentSignatureByTabId = new Map<number, string>()
  private readonly readyWebContentsByTabId = new Map<number, ChatVisibilityWebContents>()
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>()

  constructor(
    private readonly events: RendererChatPageVisibilityEvents = {
      available: () => typeof window !== 'undefined',
      subscribeReady: subscribeToNewtabReady,
    },
    private readonly scheduler: RendererChatPageVisibilityScheduler = {
      cancel: (timer) => globalThis.clearTimeout(timer),
      schedule: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
    },
  ) {}

  bind(owner: object, source: ChatVisibilitySource): void {
    if (this.owner === owner && this.source === source) {
      this.refresh(this.generation)
      return
    }
    const generation = this.generation + 1
    this.stop()
    // Cleanup can synchronously install a newer binding. The older caller must
    // not replace it or store its late subscription handles on that lifetime.
    if (this.generation !== generation) return
    this.owner = owner
    this.source = source
    const retain = (key: 'unsubscribeSource' | 'unsubscribeReady', subscribe: () => () => void) => {
      const unsubscribe = subscribe()
      if (this.current(generation)) this[key] = unsubscribe
      else unsubscribe()
    }
    try {
      retain('unsubscribeSource', () => source.subscribe(() => this.refresh(generation)))
      if (!this.current(generation)) return
      const available = this.events.available()
      if (!this.current(generation)) return
      if (available) {
        retain('unsubscribeReady', () => this.events.subscribeReady(({ browserTabId }) => {
          if (!this.current(generation)) return
          this.postVisibilityState(browserTabId, true, generation)
          this.scheduleRetry(browserTabId, generation)
        }))
      }
      if (this.current(generation)) this.refresh(generation)
    } catch (error) {
      if (this.current(generation)) { try { this.stop() } catch { /* Preserve the startup error. */ } }
      throw error
    }
  }

  release(owner: object): boolean {
    if (this.owner !== owner) return false
    this.stop()
    return true
  }

  private current(generation: number): boolean {
    return this.generation === generation && this.owner !== null && this.source !== null
  }

  private refresh(generation: number): void {
    if (!this.current(generation)) return
    const revision = ++this.refreshRevision
    const current = () => this.current(generation) && this.refreshRevision === revision
    const snapshot = this.source?.getSnapshot()
    if (!snapshot || !current()) return
    const knownTabIds = new Set(snapshot.tabs.map((tab) => tab.tabId))
    // A refresh already owns the authoritative snapshot and each target handle.
    // Do not re-read/search the full source or scan every slot for every chat.
    const splitTabIds = new Set<number>()
    for (const slot of snapshot.tabSlots) {
      if (slot.split) for (const leaf of slot.leaves) splitTabIds.add(leaf.tabId)
    }
    for (const tabId of this.lastSentSignatureByTabId.keys()) {
      if (!knownTabIds.has(tabId)) this.lastSentSignatureByTabId.delete(tabId)
    }
    for (const tabId of this.readyWebContentsByTabId.keys()) {
      if (!knownTabIds.has(tabId)) this.readyWebContentsByTabId.delete(tabId)
    }

    for (const tab of snapshot.tabs) {
      if (!current()) return
      const wc = snapshot.getWebContentsById(tab.tabId) as ChatVisibilityWebContents | null
      if (!current()) return
      const chat = wc && isChatTab(tab, wc)
      if (!current()) return
      if (!chat || !wc) {
        this.lastSentSignatureByTabId.delete(tab.tabId)
        this.readyWebContentsByTabId.delete(tab.tabId)
        continue
      }
      this.sendVisibility(tab, wc, snapshot.activeTabId, splitTabIds.has(tab.tabId), false, current)
      if (!current()) return
      if (
        this.readyWebContentsByTabId.get(tab.tabId) === wc
        || typeof wc.internalPages?.whenReady !== 'function'
      ) continue
      this.readyWebContentsByTabId.set(tab.tabId, wc)
      void wc.internalPages.whenReady().then(() => {
        if (!this.current(generation) || this.readyWebContentsByTabId.get(tab.tabId) !== wc) return
        this.postVisibilityState(tab.tabId, true, generation)
        this.scheduleRetry(tab.tabId, generation)
      }).catch(() => {})
    }
  }

  private postVisibilityState(browserTabId: number, force: boolean, generation: number): void {
    const current = () => this.current(generation)
    if (!current()) return
    const snapshot = this.source?.getSnapshot()
    if (!snapshot || !current()) return
    const tab = snapshot.tabs.find((candidate) => candidate.tabId === browserTabId)
    if (!tab) {
      this.lastSentSignatureByTabId.delete(browserTabId)
      return
    }
    const wc = snapshot.getWebContentsById(tab.tabId) as ChatVisibilityWebContents | null
    if (!current()) return
    const chat = wc && isChatTab(tab, wc)
    if (!current()) return
    if (!chat || !wc) {
      this.lastSentSignatureByTabId.delete(browserTabId)
      return
    }

    const inSplitPane = snapshot.tabSlots.some((slot) =>
      slot.split && slot.leaves.some((leaf) => leaf.tabId === browserTabId),
    )
    this.sendVisibility(tab, wc, snapshot.activeTabId, inSplitPane, force, current)
  }

  private sendVisibility(tab: BrowserTab, wc: ChatVisibilityWebContents, activeTabId: number | null,
    inSplitPane: boolean, force: boolean, current: () => boolean): void {
    if (!current()) return
    const payload = buildChatPageVisibilityPayload(tab, wc, activeTabId, inSplitPane)
    if (!current()) return
    const signature = visibilityPayloadSignature(payload)
    if (!force && this.lastSentSignatureByTabId.get(tab.tabId) === signature) return
    this.lastSentSignatureByTabId.set(tab.tabId, signature)
    try { fanOutInternalPageMessage(wc, 'chat:visibility-state', payload) }
    catch (error) {
      if (current() && this.lastSentSignatureByTabId.get(tab.tabId) === signature) {
        this.lastSentSignatureByTabId.delete(tab.tabId)
      }
      throw error
    }
  }

  private scheduleRetry(browserTabId: number, generation: number): void {
    if (!this.current(generation)) return
    let fired = false
    let timer: ReturnType<typeof setTimeout>
    timer = this.scheduler.schedule(() => {
      fired = true
      this.retryTimers.delete(timer)
      this.postVisibilityState(browserTabId, true, generation)
    }, 50)
    if (!this.current(generation)) this.scheduler.cancel(timer)
    else if (!fired) this.retryTimers.add(timer)
  }

  private stop(): void {
    this.generation++
    this.refreshRevision++
    const cleanups = [this.unsubscribeSource, this.unsubscribeReady,
      ...[...this.retryTimers].map(timer => () => this.scheduler.cancel(timer))]
    this.unsubscribeSource = null
    this.unsubscribeReady = null
    this.owner = null
    this.source = null
    this.lastSentSignatureByTabId.clear()
    this.readyWebContentsByTabId.clear()
    this.retryTimers.clear()
    let failed = false, failure: unknown
    for (const cleanup of cleanups) {
      try { cleanup?.() } catch (error) { if (!failed) { failed = true; failure = error } }
    }
    if (failed) throw failure
  }
}

export const rendererChatPageVisibilityService = new RendererChatPageVisibilityService()
