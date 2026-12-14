import type { BrowserWindowModel, BrowserWindowObservation } from '@inspector/browser-runtime/contracts'

let cursor = 0
/** Snapshot-only fake for command tests. Journal behavior has its own tests. */
export function nativeSnapshotObservation(this: { getBrowserTabModelSnapshot(): BrowserWindowModel }): BrowserWindowObservation {
  return { kind: 'snapshot', cursor: `fixture:${++cursor}`, snapshot: this.getBrowserTabModelSnapshot() }
}
