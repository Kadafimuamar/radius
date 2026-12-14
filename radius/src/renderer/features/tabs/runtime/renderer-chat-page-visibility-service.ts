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
    if (this.owner !== owner || this.source !== source) this.stop()
    this.owner = owner
    this.source = source
    if (!this.unsubscribeSource) this.unsubscribeSource = source.subscribe(this.refresh)
    if (!this.unsubscribeReady && this.events.available()) {
      this.unsubscribeReady = this.events.subscribeReady(({ browserTabId }) => {
        this.postVisibilityState(browserTabId, true)
        this.scheduleRetry(browserTabId)
      })
    }
    this.refresh()
  }

  release(owner: object): boolean {
    if (this.owner !== owner) return false
    this.stop()
    return true
  }

  private readonly refresh = (): void => {
    const snapshot = this.source?.getSnapshot()
    if (!snapshot) return
    const knownTabIds = new Set(snapshot.tabs.map((tab) => tab.tabId))
    for (const tabId of this.lastSentSignatureByTabId.keys()) {
      if (!knownTabIds.has(tabId)) this.lastSentSignatureByTabId.delete(tabId)
    }
    for (const tabId of this.readyWebContentsByTabId.keys()) {
      if (!knownTabIds.has(tabId)) this.readyWebContentsByTabId.delete(tabId)
    }

    for (const tab of snapshot.tabs) {
      const wc = snapshot.getWebContentsById(tab.tabId) as ChatVisibilityWebContents | null
      if (!wc || !isChatTab(tab, wc)) {
        this.lastSentSignatureByTabId.delete(tab.tabId)
        this.readyWebContentsByTabId.delete(tab.tabId)
        continue
      }
      this.postVisibilityState(tab.tabId)
      if (
        this.readyWebContentsByTabId.get(tab.tabId) === wc
        || typeof wc.internalPages?.whenReady !== 'function'
      ) continue
      this.readyWebContentsByTabId.set(tab.tabId, wc)
      void wc.internalPages.whenReady().then(() => {
        if (this.readyWebContentsByTabId.get(tab.tabId) !== wc) return
        this.postVisibilityState(tab.tabId, true)
        this.scheduleRetry(tab.tabId)
      }).catch(() => {})
    }
  }

  private postVisibilityState(browserTabId: number, force = false): void {
    const snapshot = this.source?.getSnapshot()
    if (!snapshot) return
    const tab = snapshot.tabs.find((candidate) => candidate.tabId === browserTabId)
    if (!tab) {
      this.lastSentSignatureByTabId.delete(browserTabId)
      return
    }
    const wc = snapshot.getWebContentsById(tab.tabId) as ChatVisibilityWebContents | null
    if (!wc || !isChatTab(tab, wc)) {
      this.lastSentSignatureByTabId.delete(browserTabId)
      return
    }

    const inSplitPane = snapshot.tabSlots.some((slot) =>
      slot.split && slot.leaves.some((leaf) => leaf.tabId === browserTabId),
    )
    const payload = buildChatPageVisibilityPayload(tab, wc, snapshot.activeTabId, inSplitPane)
    const signature = visibilityPayloadSignature(payload)
    if (!force && this.lastSentSignatureByTabId.get(tab.tabId) === signature) return
    this.lastSentSignatureByTabId.set(tab.tabId, signature)
    fanOutInternalPageMessage(wc, 'chat:visibility-state', payload)
  }

  private scheduleRetry(browserTabId: number): void {
    let timer: ReturnType<typeof setTimeout>
    timer = this.scheduler.schedule(() => {
      this.retryTimers.delete(timer)
      this.postVisibilityState(browserTabId, true)
    }, 50)
    this.retryTimers.add(timer)
  }

  private stop(): void {
    this.unsubscribeSource?.()
    this.unsubscribeReady?.()
    this.unsubscribeSource = null
    this.unsubscribeReady = null
    this.owner = null
    this.source = null
    this.lastSentSignatureByTabId.clear()
    this.readyWebContentsByTabId.clear()
    for (const timer of this.retryTimers) this.scheduler.cancel(timer)
    this.retryTimers.clear()
  }
}

export const rendererChatPageVisibilityService = new RendererChatPageVisibilityService()
