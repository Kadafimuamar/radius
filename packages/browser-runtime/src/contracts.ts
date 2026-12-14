export type BrowserTabLayoutNode =
  | { kind: 'leaf'; id: string; tabId: number }
  | { kind: 'split'; id: string; axis: 'horizontal' | 'vertical'; children: BrowserTabLayoutNode[]; sizes?: number[] }
export interface BrowserWindowLayout {
  slots: Array<{ id: string; root: BrowserTabLayoutNode }>
  activeSlotId: string | null
  focusedCellId: string | null
}

/** Wire values only: no Electron objects, React state, or application policy. */
export interface BrowserTabObservation {
  id: number
  browserTabId?: number
  browserWindowId?: number
  title?: string
  url?: string
  loading?: boolean
  materialized?: boolean
  loadProgress?: number
  favicons?: string[]
  canGoBack?: boolean
  canGoForward?: boolean
  pinned?: boolean
  highlighted?: boolean
  groupId?: number
  audible?: boolean
  muted?: boolean
  metadata?: unknown
}
export interface BrowserGroupObservation {
  id: number
  /** Native group position in leaf-tab order. Preserved empty positions may
   * outlive the tabs they referenced and exceed the current tab count. */
  index?: number
  title?: string
  color?: string
  collapsed: boolean
  windowId?: number
  metadataJson?: string
}
export interface BrowserWindowModel {
  revision: number
  layoutRevision: number
  ids: number[]
  activeTabId: number | null
  states: BrowserTabObservation[]
  groups: BrowserGroupObservation[]
  layout: BrowserWindowLayout
}
export interface BrowserWindowSnapshot {
  capabilities?: readonly import('./capabilities').CapabilityDescriptor[]
  /** Stable for the native window lifetime, including host reloads. */
  sessionId?: string
  /** Delivery fence; model revisions retain their native meaning. */
  revision: number
  model: BrowserWindowModel
}
/** Native-owned observation history. Deltas replace complete changed records;
 * topology changes recover with a full snapshot until native supplies them. */
export type BrowserWindowObservation =
  | { kind: 'snapshot'; cursor: string; snapshot: BrowserWindowModel }
  | { kind: 'delta'; cursor: string; previousCursor: string; revision: number;
      layoutRevision: number; activeTabId: number | null;
      states: BrowserTabObservation[]; layout?: BrowserWindowLayout }
export type BrowserWindowChange = {
  revision: number
  previousRevision: number
  nativeRevision: number
  layoutRevision: number
  ids?: number[]
  activeTabId: number | null
  upserted: BrowserTabObservation[]
  removed: number[]
  groups?: BrowserGroupObservation[]
  layout?: BrowserWindowLayout
  /** Native journal certifies that record order/membership was retained. */
  tabOrderUnchanged?: true
}
export type BrowserWindowEvent =
  | { type: 'snapshot'; snapshot: BrowserWindowSnapshot }
  | { type: 'change'; change: BrowserWindowChange }
/** Fork-owned immutable observations. Radius adds permissions/capabilities, not
 * journal cursors, record reconciliation or a second native model. */
export interface BrowserTabStoreSnapshot {
  revision: number
  model: BrowserWindowModel
  change?: BrowserWindowChange
}
export interface BrowserTabStore {
  getSnapshot(): BrowserTabStoreSnapshot
  synchronize(): BrowserTabStoreSnapshot
  subscribe(listener: (snapshot: BrowserTabStoreSnapshot) => void): () => void
  dispose(): void
}
export type BrowserTabPlacement =
  | { afterTabId: number }
  | { groupId: number }
  | { splitTabId: number; direction: 'left' | 'right' | 'up' | 'down'; size?: number; activeTab?: 'anchor' | 'created' }

/** Validate the wire shape; Chromium alone resolves ownership and topology. */
export function validateBrowserTabPlacement(placement: unknown, expectedRevision: unknown): void {
  if (placement === undefined && expectedRevision === undefined) return
  if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 0
    || !placement || typeof placement !== 'object' || Array.isArray(placement)) throw Error('Invalid native tab placement fence')
  const value = placement as Record<string, unknown>
  const keys = Object.keys(value)
  const targets = ['afterTabId', 'groupId', 'splitTabId'].filter(key => Object.hasOwn(value, key))
  const target = targets[0]
  if (targets.length !== 1 || !Number.isSafeInteger(value[target]) || (value[target] as number) <= 0
    || (value[target] as number) > 0x7fff_ffff
    || (target !== 'splitTabId' ? keys.length !== 1
      : keys.some(key => !['splitTabId', 'direction', 'size', 'activeTab'].includes(key))
        || !['left', 'right', 'up', 'down'].includes(value.direction as string)
        || value.size !== undefined && (typeof value.size !== 'number' || !Number.isFinite(value.size) || value.size <= 0 || value.size >= 1)
        || value.activeTab !== undefined && !['anchor', 'created'].includes(value.activeTab as string))) {
    throw Error('Invalid native tab placement')
  }
}

/** Trusted main adapters may submit one weights-only operation with its native
 * layout/focus fence. General model transactions still require a model fence. */
export type BrowserWindowTransaction =
  | { expectedRevision: number; operations: Record<string, unknown>[] }
  | { expectedRevision?: never; operations: [{ type: 'setSplitSizes'; anchorWcId: number;
      splitId: string; sizes: number[]; expectedLayoutRevision: number }] }

export type BrowserTabSplitCommand = {
  tabId: number
  expectedRevision: number
  expectedLayoutRevision: number
} & (
  | { type: 'split'; targetTabId: number; direction: 'left' | 'right' | 'up' | 'down'; size?: number; activeTab?: 'anchor' | 'target' }
  | { type: 'move'; direction: 'left' | 'right' }
  | { type: 'separate'; wholeSplit?: boolean }
)

export type BrowserTabSelection =
  | { kind: 'tab'; tabId: number; cellId?: string }
  | { kind: 'previous' | 'next' | 'last' }
  | { kind: 'index'; index: number }

/** Shape only. The native owner resolves slots, pane identity and membership. */
export function validateBrowserTabSelection(target: unknown, focus: unknown, expectedRevision?: unknown): asserts target is BrowserTabSelection {
  if (!target || typeof target !== 'object' || Array.isArray(target)
    || expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || Number(expectedRevision) < 0)
    || focus !== undefined && !['default', 'content', 'preserve'].includes(focus as string)) throw Error('Invalid tab selection')
  const value = target as Record<string, unknown>, keys = Object.keys(value)
  if (value.kind === 'tab') {
    if (!Number.isSafeInteger(value.tabId) || (value.tabId as number) <= 0 || (value.tabId as number) > 0x7fff_ffff
      || value.cellId !== undefined && (typeof value.cellId !== 'string' || !value.cellId || value.cellId.length > 256)
      || keys.some(key => !['kind', 'tabId', 'cellId'].includes(key))) throw Error('Invalid tab selection')
  } else if (value.kind === 'index') {
    if (!Number.isSafeInteger(value.index) || (value.index as number) < 0 || (value.index as number) > 0x7fff_ffff
      || keys.some(key => !['kind', 'index'].includes(key))) throw Error('Invalid slot selection')
  } else if (!['previous', 'next', 'last'].includes(value.kind as string) || keys.length !== 1) throw Error('Invalid slot selection')
}

export type BrowserWindowCommand =
  | { type: 'capability'; capability: string; command: string; argument?: unknown }
  | { type: 'split-command'; command: BrowserTabSplitCommand }
  | { type: 'open'; url?: string; active?: boolean; placement?: BrowserTabPlacement; expectedRevision?: number }
  | { type: 'close-active' }
  /** Trusted native page-close intent; not accepted from UI command IPC. */
  | { type: 'close-page'; tabId: number }
  | { type: 'close-other'; tabId: number }
  | { type: 'close-right'; tabId: number }
  | { type: 'close-outside-group'; groupId: number }
  | { type: 'close-right-of-group'; groupId: number }
  | { type: 'close-group'; groupId: number }
  | { type: 'close-cell'; tabId: number; cellId: string }
  | { type: 'close-tabs'; tabIds: readonly number[]; expectedRevision?: number; expectedModelRevision?: string; expectedLayoutRevision?: string; expectedGroupMetadata?: Record<string, string>; closeGroupId?: number }
  | { type: 'navigate'; tabId?: number; url: string; replaceCurrentEntry?: boolean; focus?: 'default' | 'content' | 'preserve'; expectedRevision?: number }
  | { type: 'duplicate'; tabId: number; active?: boolean }
  | { type: 'set-pinned' | 'set-muted'; tabId: number; value: boolean }
  | { type: 'toggle-group-collapsed'; groupId: number }
  | { type: 'activate' | 'materialize' | 'close' | 'back' | 'forward' | 'stop'; tabId: number }
  | { type: 'reload' | 'reload-or-stop'; tabId: number; ignoreCache?: boolean }
  | { type: 'navigate-active'; action: 'back' | 'forward' | 'reload-or-stop'; ignoreCache?: boolean }
  | { type: 'select'; target: BrowserTabSelection; focus?: 'default' | 'content' | 'preserve'; expectedRevision?: number }
  | { type: 'transaction'; plan: BrowserWindowTransaction }

export interface BrowserWindowCloseBatchResult {
  groupRemoved?: boolean
  windowDestroyed?: boolean
  acceptedRevision: number
  acceptedLayoutRevision: number
  ids: number[]
  activeTabId: number | null
  closedTabIds: number[]
  blockedTabIds: number[]
  results: Record<number, { closed: boolean; reason?: string }>
}

/** Wire validation is shared by IPC and in-process clients. Omitted target
 * means the native active tab at command execution, never a UI cursor. */
export function validateBrowserTabNavigation(command: Extract<BrowserWindowCommand, { type: 'navigate' }>): void {
  if (command.tabId !== undefined && (!Number.isSafeInteger(command.tabId) || command.tabId <= 0 || command.tabId > 0x7fff_ffff)
    || typeof command.url !== 'string' || !command.url || command.url.length > 16384
    || command.replaceCurrentEntry !== undefined && typeof command.replaceCurrentEntry !== 'boolean'
    || command.focus !== undefined && !['default', 'content', 'preserve'].includes(command.focus)
    || command.expectedRevision !== undefined && (!Number.isSafeInteger(command.expectedRevision) || command.expectedRevision < 0)
    || Object.keys(command).some(key => !['type', 'tabId', 'url', 'replaceCurrentEntry', 'focus', 'expectedRevision'].includes(key))) {
    throw Error('Invalid navigation')
  }
}

export interface WindowSessionTransport {
  connect(token: string): Promise<BrowserWindowSnapshot | null>
  disconnect(token: string): Promise<void>
  command(token: string, command: BrowserWindowCommand): Promise<unknown>
  subscribe(listener: (event: BrowserWindowEvent & { token: string }) => void): () => void
}

export const WINDOW_SESSION_CONNECT = 'browser-runtime:connect'
export const WINDOW_SESSION_DISCONNECT = 'browser-runtime:disconnect'
export const WINDOW_SESSION_EVENT = 'browser-runtime:event'
export const WINDOW_SESSION_COMMAND = 'browser-runtime:command'
