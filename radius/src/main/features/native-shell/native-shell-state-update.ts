import { equalBrowserWireValue } from '@inspector/browser-runtime/session'
import { NATIVE_BROWSER_SHELL_MODEL_FIELDS, type NativeBrowserShellState } from '@shared/native-shell/contracts'

type Tab = NativeBrowserShellState['tabs'][number]
export interface NativeShellStateDelta {
  updateType: 'tab-delta-v1'
  protocolVersion: NativeBrowserShellState['protocolVersion']
  shellId: string
  previousRevision: number
  fields: Partial<Record<keyof NativeBrowserShellState, unknown>>
  /** Present only for a native structural change. Rows are indexed in this order. */
  order?: number[]
  tabs: Array<{ index: number; tab: Tab }>
}

const fields = NATIVE_BROWSER_SHELL_MODEL_FIELDS.state.filter(key =>
  key !== 'tabs' && key !== 'shellId' && key !== 'protocolVersion')
const knownFields = new Set<string>(NATIVE_BROWSER_SHELL_MODEL_FIELDS.state)

/** Diff already-owned canonical projections, never infer tab order or selection.
 * Wire/decode cost is proportional to changed rows. Finding changed rows still
 * scans the projection until the upstream native observation journal supplies IDs.
 */
export function nativeShellStateDelta(
  previous: NativeBrowserShellState, next: NativeBrowserShellState,
): NativeShellStateDelta | null {
  if (next.shellId !== previous.shellId || next.protocolVersion !== previous.protocolVersion
    || next.revision <= previous.revision || next.nativeRevision < previous.nativeRevision
    || next.nativeLayoutRevision < previous.nativeLayoutRevision) return null
  // New protocol fields must never disappear silently from a delta.
  if ([...Object.keys(previous), ...Object.keys(next)].some(key => !knownFields.has(key))) return null
  const delta: NativeShellStateDelta = { updateType: 'tab-delta-v1', protocolVersion: next.protocolVersion,
    shellId: next.shellId, previousRevision: previous.revision, fields: {}, tabs: [] }
  for (const key of fields) {
    if (!equalBrowserWireValue(previous[key], next[key])) {
      // Null resets a missing optional field to the full decoder's default.
      delta.fields[key] = next[key] ?? null
    }
  }
  const sameOrder = previous.tabs.length === next.tabs.length
    && next.tabs.every((tab, index) => tab.tabId === previous.tabs[index].tabId)
  const previousById = sameOrder ? null : new Map(previous.tabs.map(tab => [tab.tabId, tab]))
  if (!sameOrder) delta.order = next.tabs.map(tab => tab.tabId)
  for (let index = 0; index < next.tabs.length; index++) {
    const tab = next.tabs[index]
    const old = sameOrder ? previous.tabs[index] : previousById?.get(tab.tabId)
    if (!equalBrowserWireValue(old, tab)) delta.tabs.push({ index, tab })
  }
  return delta
}

/** Native applies a delta atomically or rejects it without mutation. A rejected
 * cursor recovers with one full snapshot; no second shadow cache is retained.
 */
export function writeNativeShellState(
  write: (payload: string) => boolean, next: NativeBrowserShellState, previous?: NativeBrowserShellState,
): boolean {
  const delta = previous && nativeShellStateDelta(previous, next)
  if (delta && write(JSON.stringify(delta))) return true
  return write(JSON.stringify(next))
}
