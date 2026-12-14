import { createExternalStore } from '@renderer/shared/state/create-external-store'
import type {
  BrowserTabDisplayMetadata,
  BrowserTabFaviconTheme,
} from '../lib/browser-tab-display-metadata'

export type RendererTabDisplayMetadataSnapshot = Readonly<
  Record<number, BrowserTabDisplayMetadata | undefined>
>

const base = createExternalStore<RendererTabDisplayMetadataSnapshot>({ initial: {} })

function normalizeMetadata(
  metadata: BrowserTabDisplayMetadata | null,
): BrowserTabDisplayMetadata | null {
  const displayTitle = metadata?.displayTitle?.trim() || null
  const faviconOverride = metadata?.faviconOverride?.trim() || null
  const faviconStatus = metadata?.faviconStatus ?? null
  const faviconBadgeColor = metadata?.faviconBadgeColor?.trim() || null
  const faviconTheme: BrowserTabFaviconTheme | null = metadata?.faviconTheme === 'dark'
    ? 'dark'
    : null
  const hoverPreviewText = metadata?.hoverPreviewText?.trim() || null
  const rawDiffStats = metadata?.diffStats ?? null
  const diffStats = rawDiffStats
    ? {
        additions: Math.max(0, Number(rawDiffStats.additions) || 0),
        deletions: Math.max(0, Number(rawDiffStats.deletions) || 0),
      }
    : null
  return displayTitle
    || metadata?.chatIndicators
    || faviconStatus
    || faviconOverride
    || faviconTheme
    || hoverPreviewText
    || diffStats
    ? {
        ...(displayTitle ? { displayTitle } : {}),
        displayTitleSource: metadata?.displayTitleSource ?? null,
        faviconOverride,
        faviconStatus,
        faviconBadgeColor,
        faviconTheme,
        hoverPreviewText,
        diffStats,
        chatIndicators: metadata?.chatIndicators ?? null,
      }
    : null
}

function metadataEqual(
  left: BrowserTabDisplayMetadata | null | undefined,
  right: BrowserTabDisplayMetadata | null | undefined,
): boolean {
  return (left?.displayTitle ?? null) === (right?.displayTitle ?? null)
    && JSON.stringify(left?.chatIndicators ?? null) === JSON.stringify(right?.chatIndicators ?? null)
    && (left?.displayTitleSource ?? null) === (right?.displayTitleSource ?? null)
    && (left?.faviconOverride ?? null) === (right?.faviconOverride ?? null)
    && (left?.faviconStatus ?? null) === (right?.faviconStatus ?? null)
    && (left?.faviconBadgeColor ?? null) === (right?.faviconBadgeColor ?? null)
    && (left?.faviconTheme ?? null) === (right?.faviconTheme ?? null)
    && (left?.hoverPreviewText ?? null) === (right?.hoverPreviewText ?? null)
    && (left?.diffStats?.additions ?? null) === (right?.diffStats?.additions ?? null)
    && (left?.diffStats?.deletions ?? null) === (right?.diffStats?.deletions ?? null)
}

function set(tabId: number, metadata: BrowserTabDisplayMetadata | null): boolean {
  const next = normalizeMetadata(metadata)
  const current = base.getSnapshot()[tabId] ?? null
  if (metadataEqual(current, next)) return false
  base.setState((snapshot) => {
    if (next) return { ...snapshot, [tabId]: next }
    const nextSnapshot = { ...snapshot }
    delete nextSnapshot[tabId]
    return nextSnapshot
  })
  return true
}

function prune(liveTabIds: ReadonlySet<number>): boolean {
  const snapshot = base.getSnapshot()
  const staleTabIds = Object.keys(snapshot)
    .map(Number)
    .filter((tabId) => !liveTabIds.has(tabId))
  if (staleTabIds.length === 0) return false
  const next = { ...snapshot }
  for (const tabId of staleTabIds) delete next[tabId]
  base.setState(next)
  return true
}

export const rendererTabDisplayMetadataStore = {
  get: (tabId: number): BrowserTabDisplayMetadata | undefined => base.getSnapshot()[tabId],
  getSnapshot: base.getSnapshot,
  prune,
  set,
  subscribe: base.subscribe,
}
