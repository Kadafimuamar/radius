import { conversationRuntimePersistence, type BrowserShellChatHostState } from './browser-shell-chat-host-state'
import { buildChatConversationIndexEntries, markRestoredChatMetadata, restoredChatMetadata } from './chat-conversation-index-sync'
import { browserShellTabExtrasFromMetadata, persistedTabExtras } from '@shared/tabs/tab-extras'
import { chatRestoreMetadataFromNativeMetadata } from '@shared/tabs/chat-restore-metadata'
import { parseChatConversationsLookupRequest, type BrowserShellChatConversationIndexEntry,
  type ChatConversationsLookupRequest } from '@shared/chat/history-contracts'
import { createProjectRecord, withProjectWorkspace, withScratchWorkspace } from '../lib/chat-project-domain'
import type { BrowserShellChatConversation } from '../context/chat-conversations-state'

import type { HostCheckpointScope as ChatHostCheckpointScope } from '@shared/browser-runtime/host-product-lifecycle'
export type { HostCheckpointScope as ChatHostCheckpointScope } from '@shared/browser-runtime/host-product-lifecycle'

// Every host field must be classified when the state changes. Native browser
// observations and derived caches are reconstructed, never restored as authority.
const checkpointFields = {
  projectsById: true,
  conversationsByScopeId: true,
  conversationHistoryByScopeId: true,
  unavailableConversationsById: true,
  activeConversationIdByBrowserTabId: true,
  tabExtrasById: true,
  runtimeByConversationId: true,
  runtimeStatusByConversationId: true,
  dismissedCurrentTabByConversationId: true,
  displayedCurrentTabByConversationId: true,
  pendingSeedByBrowserTabId: true,
  pendingSeedMentionContextsByBrowserTabId: true,
  pendingSeedHtmlContentByBrowserTabId: true,
  pendingSeedImageAttachmentsByBrowserTabId: true,
  activeBrowserTabId: false,
  activeBrowserViewContext: false,
  browserTabs: false,
  runtimeSelectionRevision: false,
  conversationFaviconStatusById: false,
  conversationHoverPreviewTextById: false,
} as const satisfies Record<keyof BrowserShellChatHostState, boolean>

type ProductKey = { [K in keyof typeof checkpointFields]: typeof checkpointFields[K] extends true ? K : never }[keyof typeof checkpointFields]
const productKeys = (Object.keys(checkpointFields) as Array<keyof typeof checkpointFields>)
  .filter((key): key is ProductKey => checkpointFields[key])
type ProductState = Pick<BrowserShellChatHostState, ProductKey>
type RuntimeOrigin = 'cached' | 'saved'
interface Checkpoint {
  version: 2
  scope: ChatHostCheckpointScope
  state: ProductState
  runtimeOrigins: Record<string, RuntimeOrigin>
}

const maximumTransportBytes = 4 * 1024 * 1024
// An imported binding is speculative until the synchronous native cache
// check at installation. Weak ownership never retains retired checkpoints.
const preparedNativeBindings = new WeakMap<BrowserShellChatHostState, ReadonlyMap<number, string | undefined>>()
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const validLimit = (limit: number) => Number.isSafeInteger(limit) && limit > 0 && limit <= maximumTransportBytes
const validScope = (scope: ChatHostCheckpointScope) => Object.keys(scope).length === 5 && Number.isSafeInteger(scope.windowId) && scope.windowId > 0
  && [scope.profileId, scope.spaceId, scope.partition].every(value => typeof value === 'string' && value.length > 0)
  && typeof scope.private === 'boolean'

function validProductState(value: Record<string, unknown>): value is Record<ProductKey, Record<string, unknown>> {
  if (Object.keys(value).length !== productKeys.length || productKeys.some(key => !Object.hasOwn(value, key) || !isRecord(value[key]))) return false
  const state = value as Record<ProductKey, Record<string, unknown>>
  for (const key of ['conversationsByScopeId', 'conversationHistoryByScopeId', 'pendingSeedMentionContextsByBrowserTabId', 'pendingSeedImageAttachmentsByBrowserTabId'] as const) {
    if (Object.values(state[key]).some(entry => !Array.isArray(entry))) return false
  }
  for (const [id, records] of Object.entries(state.unavailableConversationsById)) {
    if (!Array.isArray(records) || records.some(record => !isRecord(record) || typeof record.scopeId !== 'string'
      || (record.location !== 'open' && record.location !== 'history') || !isRecord(record.conversation)
      || record.conversation.id !== id)) return false
  }
  return Object.values(state.pendingSeedByBrowserTabId).every(entry => entry === null || typeof entry === 'string')
    && Object.values(state.pendingSeedHtmlContentByBrowserTabId).every(entry => entry === undefined || typeof entry === 'string')
    && Object.values(state.activeConversationIdByBrowserTabId).every(entry => typeof entry === 'string')
    && Object.values(state.runtimeStatusByConversationId).every(entry => entry === 'inheriting' || entry === 'conversation-scoped')
    && Object.values(state.runtimeByConversationId).every(isRecord)
}

/** Reject unsupported/accessor-backed state and obviously oversized data before
 * JSON encoding. The traversal/temporary encoding is bounded by the native byte
 * limit (JSON escaping can expand it); the final UTF-8 limit is checked exactly.
 * Declining is lossless: callers must keep the live owner, never trim its state. */
function canEncode(value: unknown, maximumBytes: number): boolean {
  let remaining = maximumBytes
  const ancestors = new Set<object>()
  const visit = (entry: unknown, depth: number): boolean => {
    if (depth > 64 || --remaining < 0) return false
    if (entry === undefined || entry === null || typeof entry === 'boolean') return true
    if (typeof entry === 'string') { remaining -= entry.length; return remaining >= 0 }
    if (typeof entry === 'number') return Number.isFinite(entry)
    if (typeof entry !== 'object' || ancestors.has(entry)) return false
    const prototype = Object.getPrototypeOf(entry)
    if (prototype !== Object.prototype && prototype !== null && prototype !== Array.prototype) return false
    if ('toJSON' in entry || (Array.isArray(entry) && entry.length > remaining)) return false
    if (Object.getOwnPropertySymbols(entry).length) return false
    ancestors.add(entry)
    let arrayEntries = 0
    for (const key in entry) {
      if (!Object.hasOwn(entry, key)) continue
      if (key === '__proto__' || key === 'constructor' || key === 'prototype' || key === 'toJSON') return false
      remaining -= key.length + 1
      const descriptor = Object.getOwnPropertyDescriptor(entry, key)
      if (Array.isArray(entry)) {
        const index = Number(key)
        if (!Number.isSafeInteger(index) || index < 0 || index >= entry.length || String(index) !== key
          || descriptor?.value === undefined) return false
        arrayEntries++
      }
      if (remaining < 0 || !descriptor || !('value' in descriptor) || !visit(descriptor.value, depth + 1)) return false
    }
    ancestors.delete(entry)
    if (Array.isArray(entry) && arrayEntries !== entry.length) return false
    return true
  }
  return visit(value, 0)
}

/** Product encoding only; this does not establish quiescence or opt into eviction. */
export function encodeChatHostCheckpoint(scope: ChatHostCheckpointScope, state: BrowserShellChatHostState,
  tabExtrasById: BrowserShellChatHostState['tabExtrasById'], maximumBytes: number): Uint8Array | null {
  if (!validLimit(maximumBytes) || !validScope(scope)) return null
  try {
    const product = Object.fromEntries(productKeys.map(key => {
      const descriptor = Object.getOwnPropertyDescriptor(state, key)
      if (key === 'unavailableConversationsById' && !descriptor) return [key, {}]
      if (!descriptor || !('value' in descriptor)) throw new Error('Unsupported host state')
      return [key, key === 'tabExtrasById' ? tabExtrasById : descriptor.value]
    })) as ProductState
    if (!canEncode(product, maximumBytes) || !validProductState(product)) return null
    const runtimeOrigins = Object.fromEntries(Object.entries(product.runtimeByConversationId).map(([id, runtime]) =>
      [id, conversationRuntimePersistence.get(runtime) === 'cached' ? 'cached' : 'saved'])) as Record<string, RuntimeOrigin>
    const checkpoint: Checkpoint = { version: 2, scope, state: product, runtimeOrigins }
    if (!canEncode(checkpoint, maximumBytes)) return null
    const bytes = new TextEncoder().encode(JSON.stringify(checkpoint))
    return bytes.byteLength <= maximumBytes ? bytes : null
  } catch { return null }
}

/** Native-owned bytes are still checked before applying any product state. */
export function decodeChatHostCheckpoint(bytes: Uint8Array, scope: ChatHostCheckpointScope,
  current: BrowserShellChatHostState, maximumBytes: number): BrowserShellChatHostState {
  if (!validLimit(maximumBytes) || !validScope(scope) || bytes.byteLength > maximumBytes) throw new Error('Invalid chat host checkpoint size or scope.')
  const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!isRecord(parsed) || Object.keys(parsed).length !== 4 || (parsed.version !== 1 && parsed.version !== 2) || !isRecord(parsed.scope) || !isRecord(parsed.state)
    || !isRecord(parsed.runtimeOrigins) || !canEncode(parsed, maximumBytes)) {
    throw new Error('Invalid or foreign chat host checkpoint.')
  }
  const encodedScope = parsed.scope
  // Version 1 predates the local unavailable-record cache. Do not accept a
  // mixed schema or silently fill a missing required field in version 2.
  if (parsed.version === 1 && Object.hasOwn(parsed.state, 'unavailableConversationsById')) throw new Error('Invalid chat checkpoint version.')
  const encodedState = parsed.version === 1 ? { ...parsed.state, unavailableConversationsById: {} } : parsed.state
  if (Object.keys(encodedScope).length !== 5 || Object.entries(scope).some(([key, value]) => encodedScope[key] !== value)
    || !validProductState(encodedState)) {
    throw new Error('Invalid or foreign chat host checkpoint.')
  }
  const state = encodedState
  const runtimes = state.runtimeByConversationId as Record<string, unknown>
  const origins = parsed.runtimeOrigins
  if (Object.keys(origins).length !== Object.keys(runtimes).length || Object.entries(runtimes).some(([id, value]) =>
    !isRecord(value) || !Object.hasOwn(origins, id) || (origins[id] !== 'cached' && origins[id] !== 'saved'))) {
    throw new Error('Invalid chat runtime ownership checkpoint.')
  }
  // No native selection/order/context is copied from the checkpoint. The live
  // projection and surface-local guest composers retain their own ownership.
  const restored = { ...current, ...state, runtimeSelectionRevision: current.runtimeSelectionRevision + 1 } as BrowserShellChatHostState
  // A checkpoint records a prior lifetime, not a new composer edit. Even an
  // acknowledged choice can be older than durable metadata written while the
  // host was cold. Keep its value losslessly but use the normal cache/backfill
  // path until fresh metadata arrives; only a subsequent user edit can write
  // over an existing durable choice. Validate v1 origins above for compatibility,
  // never replay their former write authority into the replacement lifetime.
  for (const runtime of Object.values(restored.runtimeByConversationId)) {
    conversationRuntimePersistence.set(runtime, 'cached')
  }
  markRestoredChatMetadata(restored, scope.profileId)
  return restored
}

/** A paused host is not the authority for annotations that native tab commands
 * can change while it is cold. Reconcile before either product owner publishes,
 * not through the first normal metadata writer (which would see a local edit).
 * Only the current window's complete native membership is in scope; absent IDs
 * can belong to other windows or persistent sessions and are not pruned here.
 * Preparation resolves durable relocation/rebinding; this final check rejects
 * native ownership changes during that asynchronous read. */
export function reconcileChatHostCheckpointNativeMetadata(
  prepared: BrowserShellChatHostState,
  native: BrowserShellElectronWebContentsCurrentWindowSnapshot,
  scope: ChatHostCheckpointScope,
): BrowserShellChatHostState {
  const authority = restoredChatMetadata.get(prepared)
  if (!authority?.prepared || authority.profileId !== scope.profileId) {
    throw new Error('Chat checkpoint metadata must be prepared for its profile.')
  }
  if (!native.membershipComplete || !native.validation.valid) throw new Error('Chat restoration requires complete valid native membership.')
  const states = new Map(native.states.map(state => [state.id, state]))
  const ids = new Set(native.ids)
  if (ids.size !== native.ids.length || states.size !== native.states.length) throw new Error('Chat restoration has ambiguous native membership.')
  for (const [id, conversationId] of preparedNativeBindings.get(prepared) ?? []) {
    if (!ids.has(id) || chatRestoreMetadataFromNativeMetadata(states.get(id)?.metadata)?.conversationId !== conversationId) {
      throw new Error('Chat checkpoint native conversation ownership changed during preparation.')
    }
  }
  const indexed = new Map(buildChatConversationIndexEntries(prepared, prepared.tabExtrasById).map(entry => [entry.conversationId, entry]))
  const tabExtrasById = { ...prepared.tabExtrasById }
  for (const id of native.ids) {
    const state = states.get(id)
    if (!Number.isSafeInteger(id) || id <= 0 || !state) throw new Error('Chat restoration requires complete native tab observations.')
    const observed = browserShellTabExtrasFromMetadata(state.metadata)
    const chat = chatRestoreMetadataFromNativeMetadata(state.metadata)
    if (observed?.profileId && observed.profileId !== scope.profileId
      || chat?.profileId && chat.profileId !== scope.profileId) {
      throw new Error('Chat checkpoint native tab profile ownership changed.')
    }
    const previous = prepared.tabExtrasById[id]
    const bound = prepared.activeConversationIdByBrowserTabId[id] ?? previous?.activeConversationId
    if (bound || chat) {
      const entry = bound ? indexed.get(bound) : undefined
      const unavailable = bound && Object.hasOwn(prepared.unavailableConversationsById ?? {}, bound)
      if (!bound || (!entry && !unavailable) || chat?.conversationId !== bound
        || entry && chat.scopeId && chat.scopeId !== entry.scopeId
        || entry && chat.persistenceRootPath && chat.persistenceRootPath !== entry.persistenceRootPath
        || entry && chat.projectPath && chat.projectPath !== entry.projectPath
        || prepared.activeConversationIdByBrowserTabId[id] && previous?.activeConversationId
          && prepared.activeConversationIdByBrowserTabId[id] !== previous.activeConversationId) {
        throw new Error('Chat checkpoint native conversation ownership changed.')
      }
      for (const key of ['projectPath', 'workspaceKind', 'workspaceId', 'sourceProjectPath', 'browsingSessionId', 'persistenceRootPath'] as const) {
        if (previous?.[key] !== observed?.[key]) throw new Error('Chat checkpoint native workspace ownership changed.')
      }
    }
    if (!previous && !observed) continue
    tabExtrasById[id] = { ...persistedTabExtras(observed),
      ...(previous?.activeConversationId ? { activeConversationId: previous.activeConversationId } : {}),
      ...(previous?.worktreeRetrying && previous.workspaceId === observed?.workspaceId ? { worktreeRetrying: true } : {}),
    }
  }
  const reconciled = { ...prepared, tabExtrasById }
  // Importing native annotations is not a new user edit or permission to
  // overwrite conversation metadata saved by another window.
  markRestoredChatMetadata(reconciled, scope.profileId, true)
  return reconciled
}

/** Prepare an acknowledged, quiescent checkpoint before ANY product writer
 * resumes. This is deliberately non-mutating: the lifecycle owner must apply
 * host state and the separate tab-extras owner atomically, with a current native
 * projection, before acknowledging restore. Shared metadata can change after
 * this read: the writer must also use conditional/cached metadata authority.
 * A prepared snapshot alone does not register or qualify host retirement.
 * Private state never enters the shared durable database through this path. */
export async function prepareChatHostCheckpointRestore(bytes: Uint8Array, scope: ChatHostCheckpointScope,
  current: BrowserShellChatHostState, maximumBytes: number, signal: AbortSignal,
  lookup: (request: ChatConversationsLookupRequest) => Promise<BrowserShellChatConversationIndexEntry[] | null> =
    request => window.browserShell.lookupChatConversations(request),
  native?: BrowserShellElectronWebContentsCurrentWindowSnapshot): Promise<BrowserShellChatHostState> {
  signal.throwIfAborted()
  const restored = decodeChatHostCheckpoint(bytes, scope, current, maximumBytes)
  if (scope.private) throw new Error('Private chat host checkpoint restoration requires an isolated metadata owner.')
  const indexed = buildChatConversationIndexEntries(restored, restored.tabExtrasById)
  // Tabs can be rebound while the product host is cold. Capture only owned
  // native annotations (not handles) before the await, and fetch their durable
  // records in the SAME bounded lookup as the old catalog. This is preparation,
  // not permission to publish: the owner rechecks the current native cache at
  // installation, so a binding changed during I/O cannot install stale data.
  const bindings: Array<{ id: number; conversationId: string | undefined; extras: BrowserShellChatHostState['tabExtrasById'][number] }> = []
  if (native) {
    if (!native.membershipComplete || !native.validation.valid) throw new Error('Chat restoration requires complete valid native membership.')
    const states = new Map(native.states.map(state => [state.id, state]))
    if (new Set(native.ids).size !== native.ids.length || states.size !== native.states.length) throw new Error('Chat restoration has ambiguous native membership.')
    for (const id of native.ids) {
      const state = states.get(id)
      if (!Number.isSafeInteger(id) || id <= 0 || !state) throw new Error('Chat restoration requires complete native tab observations.')
      const chat = chatRestoreMetadataFromNativeMetadata(state.metadata)
      const observed = browserShellTabExtrasFromMetadata(state.metadata)
      if (chat?.profileId && chat.profileId !== scope.profileId || observed?.profileId && observed.profileId !== scope.profileId) {
        throw new Error('Chat checkpoint native tab profile ownership changed.')
      }
      const oldExtras = restored.tabExtrasById[id]
      const oldActive = restored.activeConversationIdByBrowserTabId[id]
      if (oldActive && oldExtras?.activeConversationId && oldActive !== oldExtras.activeConversationId) {
        throw new Error('Chat checkpoint has ambiguous conversation ownership.')
      }
      const previous = oldActive ?? oldExtras?.activeConversationId
      if (!chat && !previous) continue
      // A pending composer is owned by its old surface. Do not silently attach
      // that unsent content to a newly observed conversation.
      if (previous !== chat?.conversationId && (restored.pendingSeedByBrowserTabId[id] || restored.pendingSeedHtmlContentByBrowserTabId[id]
        || restored.pendingSeedMentionContextsByBrowserTabId[id]?.length || restored.pendingSeedImageAttachmentsByBrowserTabId[id]?.length)) {
        throw new Error('Chat checkpoint native conversation ownership changed with a pending draft.')
      }
      bindings.push({ id, conversationId: chat?.conversationId,
        extras: { ...persistedTabExtras(observed), ...(chat ? { activeConversationId: chat.conversationId } : {}),
          ...(oldExtras?.worktreeRetrying && oldExtras.workspaceId === observed?.workspaceId && previous === chat?.conversationId
            ? { worktreeRetrying: true } : {}),
        } })
    }
  }
  const request = parseChatConversationsLookupRequest({ profileId: scope.profileId,
    conversationIds: [...indexed.map(entry => entry.conversationId), ...Object.keys(restored.unavailableConversationsById ?? {}),
      ...bindings.flatMap(entry => entry.conversationId ? [entry.conversationId] : [])] })
  if (request.conversationIds.some(id => id === '__proto__' || id === 'constructor' || id === 'prototype')) {
    throw new Error('Chat checkpoint has invalid conversation ownership keys.')
  }
  if (!request.conversationIds.length) {
    markRestoredChatMetadata(restored, scope.profileId, true)
    return restored
  }
  const entries = await lookup(request)
  signal.throwIfAborted()
  if (!entries) throw new Error('Chat host checkpoint metadata ownership changed.')
  const fresh = new Map(entries.map(entry => [entry.conversationId, entry]))
  const requested = new Set(request.conversationIds)
  if (fresh.size !== entries.length || entries.some(entry => !requested.has(entry.conversationId))) {
    throw new Error('Invalid chat host checkpoint metadata snapshot.')
  }
  for (const entry of entries) {
    const belongs = entry.profileId ? entry.profileId === scope.profileId : entry.scopeId.startsWith(`no-project:${scope.profileId}:`)
    if (!belongs || entry.sessionId !== entry.conversationId
      || entry.scopeId.startsWith('no-project:') && !entry.scopeId.startsWith(`no-project:${scope.profileId}:`)
      || [entry.conversationId, entry.scopeId, entry.projectId].some(id => id === '__proto__' || id === 'constructor' || id === 'prototype')) {
      throw new Error('Chat host checkpoint conversation ownership changed.')
    }
  }
  const originalIndex = new Map(indexed.map(entry => [entry.conversationId, entry]))
  const unavailableConversationsById = Object.fromEntries(Object.entries(restored.unavailableConversationsById ?? {})
    .map(([id, records]) => [id, [...records]]))
  for (const id of requested) if (!fresh.has(id)) unavailableConversationsById[id] ??= []
  const projectsById = { ...restored.projectsById }
  const sameIdentity = (left: BrowserShellChatConversationIndexEntry | undefined, right: BrowserShellChatConversationIndexEntry) =>
    left && left.scopeId === right.scopeId && left.sessionId === right.sessionId
      && left.persistenceRootPath === right.persistenceRootPath && left.workspaceKind === right.workspaceKind
      && left.projectId === right.projectId && left.projectPath === right.projectPath
  const materialize = (entry: BrowserShellChatConversationIndexEntry, previous?: BrowserShellChatConversation): BrowserShellChatConversation => {
    const base = { ...previous, id: entry.conversationId, label: entry.label, createdAt: entry.createdAt,
      lastUsedAt: entry.lastUsedAt, lastMessageAt: entry.lastMessageAt }
    if (previous && sameIdentity(originalIndex.get(entry.conversationId), entry)) return base
    // Transcript identity remains the same across an authorized relocation.
    // Rebuild only its workspace identity; preserve its unsent input state.
    const { projectId: _oldProject, workspace: _oldWorkspace, ...portable } = base
    const project = entry.workspaceKind === 'project' && entry.projectPath
      ? createProjectRecord(entry.projectPath, entry.projectLabel, entry.lastUsedAt) : null
    if (project && !projectsById[project.id]) projectsById[project.id] = project
    return project ? withProjectWorkspace(portable, project)
      : entry.workspaceKind === 'scratch' ? withScratchWorkspace(portable, { persistenceRootPath: entry.persistenceRootPath }) : portable
  }
  const refreshBuckets = (buckets: BrowserShellChatHostState['conversationsByScopeId'], location: 'open' | 'history') => {
    const refreshed: BrowserShellChatHostState['conversationsByScopeId'] = {}
    for (const [scopeId, conversations] of Object.entries(buckets)) {
      if (!conversations.length) refreshed[scopeId] ??= []
      for (const conversation of conversations) {
        const entry = fresh.get(conversation.id)
        if (!entry) {
          unavailableConversationsById[conversation.id].push({ scopeId, location, conversation })
          continue
        }
        const bucket = refreshed[entry.scopeId] ??= []
        bucket.push(materialize(entry, conversation))
      }
    }
    return refreshed
  }
  const runtimeByConversationId = { ...restored.runtimeByConversationId }
  const runtimeStatusByConversationId = { ...restored.runtimeStatusByConversationId }
  for (const entry of entries) {
    const previous = runtimeByConversationId[entry.conversationId]
    const runtime = entry.runtime ?? (!previous?.model ? entry.lastTurnRuntime : undefined)
    if (!runtime) continue
    const { provider: _provider, model: _model, credentialSource: _credentialSource,
      intelligenceLevel: _level, speed: _speed, ...local } = previous ?? {}
    const selection = { ...local, ...runtime.selection }
    conversationRuntimePersistence.set(selection, 'cached')
    runtimeByConversationId[entry.conversationId] = selection
    runtimeStatusByConversationId[entry.conversationId] = runtime.status
  }
  const prepared: BrowserShellChatHostState = { ...restored, conversationsByScopeId: refreshBuckets(restored.conversationsByScopeId, 'open'),
    conversationHistoryByScopeId: refreshBuckets(restored.conversationHistoryByScopeId, 'history'),
    unavailableConversationsById, projectsById, runtimeByConversationId, runtimeStatusByConversationId }
  // Revalidate cached unavailable records on every cold restore. If the row is
  // authorized again, restore its passive draft in the current durable scope.
  // A currently active copy wins; older recovery copies remain local rather
  // than overwriting a newer draft or being silently discarded.
  for (const [id, records] of Object.entries(unavailableConversationsById)) {
    const entry = fresh.get(id)
    if (!entry || originalIndex.has(id)) continue
    for (const record of records) {
      const buckets = record.location === 'open' ? prepared.conversationsByScopeId : prepared.conversationHistoryByScopeId
      const bucket = buckets[entry.scopeId] ??= []
      bucket.push(materialize(entry, record.conversation))
    }
    delete unavailableConversationsById[id]
  }
  if (bindings.length) {
    prepared.tabExtrasById = { ...prepared.tabExtrasById }
    prepared.activeConversationIdByBrowserTabId = { ...prepared.activeConversationIdByBrowserTabId }
    const known = new Set([...indexed.map(entry => entry.conversationId),
      ...Object.entries(restored.unavailableConversationsById ?? {}).filter(([id, records]) => fresh.has(id) && records.length > 0).map(([id]) => id)])
    for (const binding of bindings) {
      prepared.tabExtrasById[binding.id] = binding.extras
      if (!binding.conversationId) {
        delete prepared.activeConversationIdByBrowserTabId[binding.id]
        continue
      }
      const entry = fresh.get(binding.conversationId)
      prepared.activeConversationIdByBrowserTabId[binding.id] = binding.conversationId
      if (!entry && Object.hasOwn(unavailableConversationsById, binding.conversationId)) continue
      if (!entry || binding.extras.projectPath && binding.extras.projectPath !== entry.projectPath
        || binding.extras.persistenceRootPath && binding.extras.persistenceRootPath !== entry.persistenceRootPath) {
        throw new Error('Chat checkpoint native workspace ownership changed.')
      }
      if (known.has(entry.conversationId)) continue
      known.add(entry.conversationId)
      // Buckets above are already newly allocated, including empty buckets.
      const bucket = prepared.conversationsByScopeId[entry.scopeId] ??= []
      bucket.push(materialize(entry))
    }
    preparedNativeBindings.set(prepared, new Map(bindings.map(entry => [entry.id, entry.conversationId])))
  }
  // Verify every imported identity in one projection, not just new bindings.
  // Missing rows are held locally, never indexed as current conversations.
  // An unrepresentable authorized identity still must not be acknowledged.
  const projected = new Map(buildChatConversationIndexEntries(prepared, prepared.tabExtrasById).map(entry => [entry.conversationId, entry]))
  for (const entry of entries) {
    if (!sameIdentity(projected.get(entry.conversationId), entry)) {
      throw new Error('Chat host checkpoint conversation ownership cannot be represented.')
    }
  }
  markRestoredChatMetadata(prepared, scope.profileId, true)
  return prepared
}

/** Product restore boundary. The enclosing lifecycle must have stopped every
 * writer first. Prepare off to the side, then compare-and-swap the exact two
 * owners that were read. Cancellation, metadata failure or a concurrent change
 * leaves the native checkpoint unacknowledged for an explicit retry. */
export async function restoreChatHostCheckpoint(
  bytes: Uint8Array,
  scope: ChatHostCheckpointScope,
  maximumBytes: number,
  signal: AbortSignal,
  target: {
    getSnapshot(): BrowserShellChatHostState
    getNativeSnapshot?(): BrowserShellElectronWebContentsCurrentWindowSnapshot
    installPreparedCheckpoint(prepared: BrowserShellChatHostState, expected: BrowserShellChatHostState,
      expectedExtras: BrowserShellChatHostState['tabExtrasById']): boolean
  },
  extras: { getSnapshot(): BrowserShellChatHostState['tabExtrasById'] },
  lookup?: (request: ChatConversationsLookupRequest) => Promise<BrowserShellChatConversationIndexEntry[] | null>,
): Promise<void> {
  signal.throwIfAborted()
  const expected = target.getSnapshot(), expectedExtras = extras.getSnapshot()
  const prepared = await prepareChatHostCheckpointRestore(bytes, scope, expected, maximumBytes, signal, lookup, target.getNativeSnapshot?.())
  signal.throwIfAborted()
  if (!target.installPreparedCheckpoint(prepared, expected, expectedExtras)) {
    throw new Error('Chat checkpoint owners changed or are not quiescent.')
  }
}
