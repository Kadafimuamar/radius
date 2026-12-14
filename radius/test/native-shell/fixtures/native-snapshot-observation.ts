import { isDeepStrictEqual } from 'node:util'
import type { BrowserWindowModel, BrowserTabStore, BrowserTabStoreSnapshot } from '@inspector/browser-runtime/contracts'

/** Snapshot-only fake for application command tests. Cursor/delta recovery is
 * tested in the fork, not reimplemented as an application fallback. */
export function createNativeSnapshotStore(this: {
  getBrowserTabModelSnapshot(): BrowserWindowModel
  on(event: string, callback: () => void): unknown
  removeListener(event: string, callback: () => void): unknown
}): BrowserTabStore {
  const freeze = <T>(value: T): T => {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      for (const child of Object.values(value)) freeze(child)
      Object.freeze(value)
    }
    return value
  }
  let snapshot: BrowserTabStoreSnapshot | undefined, disposed = false
  const listeners = new Set<(snapshot: BrowserTabStoreSnapshot) => void>()
  const synchronize = () => {
    if (disposed) throw Error('Store disposed')
    const model = this.getBrowserTabModelSnapshot()
    if (snapshot && isDeepStrictEqual(snapshot.model, model)) return snapshot
    const previous = snapshot
    const owned = freeze(structuredClone(model)), revision = (previous?.revision ?? 0) + 1
    snapshot = freeze({ revision, model: owned, ...(previous ? { change: { revision,
      previousRevision: previous.revision, nativeRevision: owned.revision, layoutRevision: owned.layoutRevision,
      activeTabId: owned.activeTabId, ids: owned.ids, groups: owned.groups, layout: owned.layout,
      upserted: owned.states, removed: previous.model.ids.filter(id => !owned.ids.includes(id)) } } : {}) })
    for (const listener of listeners) listener(snapshot)
    return snapshot
  }
  synchronize()
  this.on('browser-tab-model-changed', synchronize)
  return {
    getSnapshot: () => { if (disposed) throw Error('Store disposed'); return snapshot! },
    synchronize,
    subscribe: listener => { listeners.add(listener); listener(snapshot!); return () => { listeners.delete(listener) } },
    dispose: () => { disposed = true; listeners.clear(); this.removeListener('browser-tab-model-changed', synchronize) },
  }
}
