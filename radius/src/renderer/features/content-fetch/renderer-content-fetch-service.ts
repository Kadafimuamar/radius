import type {
  NativeBrowserShellTabsSource,
  NativeBrowserShellTabsSourceSnapshot,
} from '@renderer/features/native-shell/native-browser-shell-tabs-source'
import { isChatPageUrl } from '@shared/chat/chat-url'

import {
  wireContentFetchIntoTabManager,
  type WireContentFetchOptions,
} from './wired-into-tab-manager'

type ContentFetchTabsSource = Pick<NativeBrowserShellTabsSource, 'getSnapshot' | 'subscribe'>

export interface RendererContentFetchDependencies {
  prefetchHint: (request: {
    tabId: string
    url: string
    reason: 'chat-context'
  }) => void
  wire: (options: WireContentFetchOptions) => () => void
  setTimer: (callback: () => void, delayMs: number) => unknown
  clearTimer: (timer: unknown) => void
}

const DEFAULT_DEPENDENCIES: RendererContentFetchDependencies = {
  prefetchHint: (request) => {
    window.browserShell?.contentFetch?.prefetchHint?.(request)
  },
  wire: wireContentFetchIntoTabManager,
  setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
}

/**
 * Tabs change in bursts (a navigation is several updates, a client-side
 * route change can be many). Prefetch waits for them to stop.
 */
export const PREFETCH_SETTLE_MS = 750

type PrefetchSnapshot = Pick<NativeBrowserShellTabsSourceSnapshot, 'activeTabId' | 'tabs'>
  & Partial<Pick<NativeBrowserShellTabsSourceSnapshot, 'tabSlots'>>

function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

/**
 * The pages worth reading ahead of a chat turn: loaded web pages on screen
 * next to a chat, whose next message is given their content whichever agent
 * answers it. A page nobody is chatting beside is not read, and neither is
 * one that is still loading.
 */
export function prefetchCandidates(
  snapshot: PrefetchSnapshot,
): Array<{ tabId: number; url: string }> {
  const activeSlot = snapshot.tabSlots?.find((slot) => slot.active)
  const visibleTabIds = activeSlot
    ? activeSlot.leaves.map((leaf) => leaf.tabId)
    : snapshot.activeTabId === null || snapshot.activeTabId === undefined ? [] : [snapshot.activeTabId]
  if (!visibleTabIds.length) return []
  // One scan, bounded storage for visible panes only. Preserve pane order and
  // the first matching native record without indexing every background tab.
  const pending = new Set(visibleTabIds)
  const byId = new Map<number, PrefetchSnapshot['tabs'][number]>()
  for (const tab of snapshot.tabs) {
    const id = tab.tabId
    if (!pending.delete(id)) continue
    byId.set(id, tab)
    if (!pending.size) break
  }
  const visibleTabs = visibleTabIds.flatMap((tabId) => {
    const tab = byId.get(tabId)
    return tab ? [tab] : []
  })
  const chatBesidePage = visibleTabs.some((tab) => isChatPageUrl(tab.url))
  if (!chatBesidePage) return []
  return visibleTabs.flatMap((tab) => {
    const url = tab.url?.trim() ?? ''
    if (!isWebUrl(url) || tab.loading || tab.discarded) return []
    return [{ tabId: tab.tabId, url }]
  })
}

/** Owns page-extraction registration and chat-context prefetch outside React. */
export class RendererContentFetchService {
  private binding: ContentFetchBinding | null = null
  private generation = 0

  constructor(private readonly dependencies = DEFAULT_DEPENDENCIES) {}

  bind(owner: object, source: ContentFetchTabsSource): void {
    if (this.binding?.owner === owner && this.binding.source === source) {
      this.schedulePrefetch(this.binding)
      return
    }

    const generation = ++this.generation
    this.stop()
    if (generation !== this.generation) return
    const binding: ContentFetchBinding = { owner, source, releases: [], timer: null, hinted: new Set() }
    this.binding = binding
    const retain = (release: () => void) => {
      if (this.binding === binding) binding.releases.push(release)
      else release()
    }
    try {
      retain(this.dependencies.wire({
        getWebContentsById: (tabId) => {
          const handle = this.currentSnapshot(binding)?.getWebContentsById(tabId) ?? null
          return this.binding === binding ? handle : null
        },
        getCurrentState: (tabId) => {
          const tab = this.currentSnapshot(binding)?.tabs.find(candidate => candidate.tabId === tabId)
          const state = tab ? { url: tab.url ?? '', title: tab.displayTitle || tab.title || '' } : null
          return this.binding === binding ? state : null
        },
      }))
      if (this.binding !== binding) return
      retain(source.subscribe(() => this.schedulePrefetch(binding)))
      this.schedulePrefetch(binding)
    } catch (error) {
      if (this.binding === binding) { try { this.stop() } catch { /* Preserve the startup error. */ } }
      throw error
    }
  }

  release(owner: object): boolean {
    if (this.binding?.owner !== owner) return false
    ++this.generation
    this.stop()
    return true
  }

  private currentSnapshot(binding: ContentFetchBinding) {
    if (this.binding !== binding) return null
    const snapshot = binding.source.getSnapshot()
    return this.binding === binding ? snapshot : null
  }

  private schedulePrefetch(binding: ContentFetchBinding): void {
    if (this.binding !== binding) return
    const previous = binding.timer
    binding.timer = null
    if (previous?.ready) this.dependencies.clearTimer(previous.handle)
    if (this.binding !== binding || binding.timer) return
    const timer: PrefetchTimer = { ready: false, handle: undefined }
    binding.timer = timer
    try {
      timer.handle = this.dependencies.setTimer(() => {
        if (this.binding !== binding || binding.timer !== timer) return
        binding.timer = null
        this.publishPrefetch(binding)
      }, PREFETCH_SETTLE_MS)
      timer.ready = true
      if (this.binding !== binding || binding.timer !== timer) this.dependencies.clearTimer(timer.handle)
    } catch (error) {
      if (binding.timer === timer) binding.timer = null
      throw error
    }
  }

  private publishPrefetch(binding: ContentFetchBinding): void {
    const snapshot = this.currentSnapshot(binding)
    if (!snapshot) return
    const current = new Set<string>()
    for (const tab of prefetchCandidates(snapshot)) {
      if (this.binding !== binding) return
      const key = `${tab.tabId}\n${tab.url}`
      current.add(key)
      if (binding.hinted.has(key)) continue
      this.dependencies.prefetchHint({
        tabId: `tab:${tab.tabId}`,
        url: tab.url,
        reason: 'chat-context',
      })
    }
    // A page that stops being a candidate is hinted again when it returns.
    // Main answers that from its stored read unless the page has changed.
    if (this.binding === binding) binding.hinted = current
  }

  private stop(): void {
    const binding = this.binding
    if (!binding) return
    this.binding = null
    const timer = binding.timer
    binding.timer = null
    binding.hinted.clear()
    const releases = binding.releases.splice(0).reverse()
    if (timer?.ready) releases.unshift(() => this.dependencies.clearTimer(timer.handle))
    let failed = false, failure: unknown
    for (const release of releases) {
      try { release() } catch (error) { if (!failed) { failed = true; failure = error } }
    }
    if (failed) throw failure
  }
}

interface PrefetchTimer { ready: boolean; handle: unknown }
interface ContentFetchBinding {
  owner: object
  source: ContentFetchTabsSource
  releases: Array<() => void>
  timer: PrefetchTimer | null
  /** `tabId\nurl` already hinted while it stayed a candidate. */
  hinted: Set<string>
}

export const rendererContentFetchService = new RendererContentFetchService()
