import { createExternalStore } from '../../../shared/state/create-external-store.ts'
import { persistedTabExtras as persistedExtras, type BrowserShellTabExtras, type BrowserShellTabExtrasState } from '@shared/tabs/tab-extras'
export * from '@shared/tabs/tab-extras'

const STORAGE_KEY = 'browser-shell.tab-extras.v1'

function canUseStorage(): boolean {
  return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined'
}

function readPersistedState(): BrowserShellTabExtrasState {
  if (!canUseStorage()) return {}

  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, BrowserShellTabExtras>
    return Object.fromEntries(
      Object.entries(parsed)
        .map(([key, value]) => {
          const { activeConversationId: _sessionOnlyActiveConversationId, worktreeRetrying: _liveRetry, ...rest } = value
          return [Number(key), rest]
        })
        .filter(([key, value]) => Number.isFinite(key) && typeof value === 'object' && value !== null),
    )
  } catch {
    return {}
  }
}

function persistState(state: BrowserShellTabExtrasState): void {
  if (!canUseStorage()) return

  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state, (key, value) =>
      key === 'worktreeRetrying' ? undefined : value,
    ))
  } catch {
    // Persistence is best-effort.
  }
}

const base = createExternalStore<BrowserShellTabExtrasState>({
  initial: readPersistedState,
  persist: persistState,
})

let installingCheckpoint = false
let updatingState = 0
function setState(update: Parameters<typeof base.setState>[0]): void {
  if (installingCheckpoint) throw new Error('Tab extras are installing a checkpoint.')
  updatingState++
  try { base.setState(update) } finally { updatingState-- }
}

function shallowExtrasEqual(
  left: BrowserShellTabExtras | undefined,
  right: BrowserShellTabExtras | undefined,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) {
    const typedKey = key as keyof BrowserShellTabExtras
    if (!Object.is(left[typedKey], right[typedKey])) return false
  }
  return true
}

export const browserShellTabExtrasStore = {
  getSnapshot: base.getSnapshot,
  subscribe: base.subscribe,

  /** The related host snapshot must already be installed, without notification.
   * Compare-and-swap before any persistence or observation. Keep normal writers
   * fenced through both owners' notifications; an exception is NOT a successful
   * restore acknowledgement, even when the snapshots have already committed. */
  installCheckpoint(
    expected: BrowserShellTabExtrasState,
    next: BrowserShellTabExtrasState,
    publishHost: () => void,
  ): boolean {
    if (installingCheckpoint || updatingState || base.getSnapshot() !== expected) return false
    installingCheckpoint = true
    let failed = false, failure: unknown
    try {
      try { base.setState(next) } catch (error) { failed = true; failure = error }
      // setState installs before persistence/listeners. A failed observer must
      // not prevent the other owner from observing the same committed pair.
      if (base.getSnapshot() === next) {
        try { publishHost() } catch (error) {
          if (!failed) { failed = true; failure = error }
        }
      }
      if (failed) throw failure
      return true
    } finally { installingCheckpoint = false }
  },

  getExtras(tabId: number): BrowserShellTabExtras | undefined {
    return base.getSnapshot()[tabId]
  },

  updateExtras(tabId: number, patch: Partial<BrowserShellTabExtras>): BrowserShellTabExtras {
    let next: BrowserShellTabExtras = {}
    setState((prev) => {
      next = { ...prev[tabId], ...patch }
      if (shallowExtrasEqual(prev[tabId], next)) return prev
      return { ...prev, [tabId]: next }
    })
    return next
  },

  updateMany(
    updates: readonly { tabId: number; patch: Partial<BrowserShellTabExtras> }[],
  ): BrowserShellTabExtrasState {
    let committed = base.getSnapshot()
    setState((prev) => {
      let next = prev
      for (const update of updates) {
        const extras = { ...next[update.tabId], ...update.patch }
        if (shallowExtrasEqual(next[update.tabId], extras)) continue
        if (next === prev) next = { ...prev }
        next[update.tabId] = extras
      }
      committed = next
      return next
    })
    return committed
  },

  replacePersistedExtras(tabId: number, extras: BrowserShellTabExtras): BrowserShellTabExtras {
    let next: BrowserShellTabExtras = {}
    setState((prev) => {
      const activeConversationId = prev[tabId]?.activeConversationId
      const worktreeRetrying = prev[tabId]?.workspaceId === extras.workspaceId && prev[tabId]?.worktreeRetrying
      next = {
        ...persistedExtras(extras),
        ...(activeConversationId ? { activeConversationId } : {}),
        ...(worktreeRetrying ? { worktreeRetrying } : {}),
      }
      if (shallowExtrasEqual(prev[tabId], next)) return prev
      return { ...prev, [tabId]: next }
    })
    return next
  },

  removeExtras(tabId: number): void {
    setState((prev) => {
      if (!(tabId in prev)) return prev
      const { [tabId]: _removed, ...rest } = prev
      return rest
    })
  },

  /** Remove an acknowledged orphan batch with one copy, persistence and emit.
   * commitHost must only compare/install its in-memory snapshot: no callbacks
   * or other extras mutations. Both owners are then installed before storage
   * or observers run. Normal observer writes remain allowed and win afterward.
   * This is not checkpoint installation and does not pause normal writers. */
  pruneExtras(
    expected: BrowserShellTabExtrasState,
    tabIds: readonly number[],
    commitHost: () => boolean,
  ): boolean {
    if (installingCheckpoint || updatingState) return false
    let committed = false
    setState(previous => {
      if (previous !== expected) return previous
      let next = previous
      for (const tabId of tabIds) {
        if (!Object.hasOwn(next, tabId)) continue
        if (next === previous) next = { ...previous }
        delete next[tabId]
      }
      if (!commitHost()) return previous
      committed = true
      return next
    })
    return committed
  },

  transferExtras(
    sourceTabId: number,
    targetTabId: number,
    patch: Partial<BrowserShellTabExtras> = {},
  ): BrowserShellTabExtras {
    let next: BrowserShellTabExtras = {}
    setState((prev) => {
      const { [sourceTabId]: sourceExtras, ...rest } = prev
      next = { ...sourceExtras, ...patch }
      return { ...rest, [targetTabId]: next }
    })
    return next
  },

  clear(): void {
    setState((prev) => (Object.keys(prev).length === 0 ? prev : {}))
  },
}
