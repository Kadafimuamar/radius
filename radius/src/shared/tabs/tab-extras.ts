import type { BrowserShellRuntimeSelection } from '@shared/chat/contracts'
import { jsonValueSignature } from '@shared/state/json-value-signature'
import { normalizeRuntimeSelection } from '@shared/internal-pages/newtab-presentation-seed'
import { normalizeChatPageContextSeed, type ChatPageContextSeed } from '@shared/chat/chat-page-context'
import type {
  BrowserShellWorkspaceKind,
  BrowserShellWorktreeStatus,
} from '@shared/worktrees/contracts'

export type BrowserShellTabExtras = {
  /** Initial page attachment for one chat route; dismissal lives in the page. */
  chatPageContext?: ChatPageContextSeed
  /** Draft selection and initial runtime for a fresh conversation in this tab. */
  startChatRuntime?: BrowserShellRuntimeSelection
  /**
   * The draft selection was pinned for the user (a remembered pick at birth,
   * or what the draft showed when a pick elsewhere changed the memory), not
   * chosen in this tab. Such a draft still leaves a signed-out provider.
   */
  startChatRuntimePinned?: boolean
  activeConversationId?: string
  profileId?: string
  projectPath?: string
  projectLabel?: string
  workspaceKind?: BrowserShellWorkspaceKind
  workspaceId?: string
  sourceProjectPath?: string
  worktreeStatus?: BrowserShellWorktreeStatus
  worktreeError?: string
  /** Live retry preflight only; never restored from disk/native metadata. */
  worktreeRetrying?: boolean
  browsingSessionId?: string
  persistenceRootPath?: string
  git?: {
    worktreePath?: string
    branch?: string
  }
}

export type BrowserShellTabExtrasState = Record<number, BrowserShellTabExtras>

export type BrowserShellTabExtrasSyncSnapshot = {
  metadataExtras?: BrowserShellTabExtras
  storedExtras?: BrowserShellTabExtras
}

export type BrowserShellTabExtrasSyncResolution = {
  effectiveExtras?: BrowserShellTabExtras
  replaceStoredExtras: boolean
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function workspaceKindValue(value: unknown): BrowserShellWorkspaceKind | undefined {
  return value === 'project' || value === 'worktree' ? value : undefined
}

function worktreeStatusValue(value: unknown): BrowserShellWorktreeStatus | undefined {
  return value === 'ready' || value === 'creating' || value === 'failed' || value === 'deleting'
    ? value
    : undefined
}

export function persistedTabExtras(extras: BrowserShellTabExtras | undefined): BrowserShellTabExtras {
  if (!extras) return {}
  const { activeConversationId: _sessionOnlyActiveConversationId, worktreeRetrying: _liveRetry, ...persisted } = extras
  return JSON.parse(JSON.stringify(persisted)) as BrowserShellTabExtras
}

export function browserShellTabExtrasFromMetadata(metadata: unknown): BrowserShellTabExtras | undefined {
  const tabExtras = recordValue(recordValue(metadata)?.['radius'])?.['tabExtras']
  const value = recordValue(tabExtras)
  if (!value) return undefined
  const git = recordValue(value['git'])
  const profileId = stringValue(value['profileId'])
  const projectPath = stringValue(value['projectPath'])
  const projectLabel = stringValue(value['projectLabel'])
  const workspaceKind = workspaceKindValue(value['workspaceKind'])
  const workspaceId = stringValue(value['workspaceId'])
  const sourceProjectPath = stringValue(value['sourceProjectPath'])
  const worktreeStatus = worktreeStatusValue(value['worktreeStatus'])
  const worktreeError = stringValue(value['worktreeError'])
  const browsingSessionId = stringValue(value['browsingSessionId'])
  const persistenceRootPath = stringValue(value['persistenceRootPath'])
  const worktreePath = stringValue(git?.['worktreePath'])
  const branch = stringValue(git?.['branch'])
  const chatPageContext = normalizeChatPageContextSeed(value['chatPageContext'])
  const startChatRuntime = normalizeRuntimeSelection(value['startChatRuntime'])
  const runtimeRevision = recordValue(value['startChatRuntime'])?.['revision']
  if (startChatRuntime && typeof runtimeRevision === 'number' && Number.isSafeInteger(runtimeRevision) && runtimeRevision >= 0) {
    startChatRuntime.revision = runtimeRevision
  }
  const extras: BrowserShellTabExtras = {
    ...(startChatRuntime ? { startChatRuntime } : {}),
    ...(startChatRuntime && value['startChatRuntimePinned'] === true ? { startChatRuntimePinned: true } : {}),
    ...(chatPageContext ? { chatPageContext } : {}),
    ...(profileId ? { profileId } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(projectLabel ? { projectLabel } : {}),
    ...(workspaceKind ? { workspaceKind } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(sourceProjectPath ? { sourceProjectPath } : {}),
    ...(worktreeStatus ? { worktreeStatus } : {}),
    ...(worktreeError ? { worktreeError } : {}),
    ...(browsingSessionId ? { browsingSessionId } : {}),
    ...(persistenceRootPath ? { persistenceRootPath } : {}),
    ...(worktreePath || branch
      ? {
          git: {
            ...(worktreePath ? { worktreePath } : {}),
            ...(branch ? { branch } : {}),
          },
        }
      : {}),
  }
  return Object.keys(extras).length > 0 ? extras : undefined
}

export function browserShellMetadataWithTabExtras(
  metadata: unknown,
  extras: BrowserShellTabExtras | undefined,
  pinned: boolean,
  persistentGroupId?: string,
  groupMembershipPending = false,
): Record<string, unknown> {
  const root = { ...(recordValue(metadata) ?? {}) }
  const radius = { ...(recordValue(root['radius']) ?? {}) }
  const nextExtras = persistedTabExtras(extras)
  if (Object.keys(nextExtras).length > 0) radius['tabExtras'] = nextExtras
  else delete radius['tabExtras']
  if (Object.keys(radius).length > 0) root['radius'] = radius
  else delete root['radius']

  const existingMarker = recordValue(root['electronPersistentTab'])
  if (nextExtras.projectPath) {
    root['electronPersistentTab'] = {
      ...(existingMarker ?? {}),
      kind: 'project',
    }
  } else if (persistentGroupId) {
    root['electronPersistentTab'] = {
      ...(existingMarker ?? {}),
      kind: 'group',
      groupId: stringValue(existingMarker?.['groupId']) ?? persistentGroupId,
    }
  } else if (
    !groupMembershipPending &&
    (existingMarker?.['kind'] === 'project' || existingMarker?.['kind'] === 'group')
  ) {
    // A natively grouped tab whose group has not been projected yet keeps its
    // marker: demoting it makes the fork erase the persistent entry and mint a
    // fresh id once the group resolves.
    const { groupId: _persistentGroupId, ...markerWithoutGroup } = existingMarker
    root['electronPersistentTab'] = {
      ...markerWithoutGroup,
      kind: pinned ? 'pinned' : 'none',
    }
  }
  return root
}

export function browserShellTabExtrasEqual(
  left: BrowserShellTabExtras | undefined,
  right: BrowserShellTabExtras | undefined,
): boolean {
  return left === right || jsonValueSignature(persistedTabExtras(left)) === jsonValueSignature(persistedTabExtras(right))
}

export function browserShellMetadataHasPersistentTabIdentity(metadata: unknown): boolean {
  const marker = recordValue(recordValue(metadata)?.['electronPersistentTab'])
  const id = stringValue(marker?.['id'])
  const kind = marker?.['kind']
  return Boolean(id && (kind === 'pinned' || kind === 'project' || kind === 'group'))
}

export function resolveBrowserShellTabExtrasSync(
  previous: BrowserShellTabExtrasSyncSnapshot | undefined,
  current: BrowserShellTabExtrasSyncSnapshot,
  metadataHasPersistentTabIdentity: boolean,
  metadataIsWriteEcho = false,
): BrowserShellTabExtrasSyncResolution {
  const metadataChanged = previous
    ? !browserShellTabExtrasEqual(previous.metadataExtras, current.metadataExtras)
    : false
  const storedExtrasChanged = previous
    ? !browserShellTabExtrasEqual(previous.storedExtras, current.storedExtras)
    : false

  // Fresh native tabs can publish their workspace before a persistent id is
  // minted. The chat host's profile bootstrap is not a competing workspace
  // edit; importing this seed must happen before the first write-back.
  const adoptWorkspaceSeed = Boolean(current.metadataExtras?.projectPath || current.metadataExtras?.startChatRuntime)
    && tabExtrasHaveOnlyProfile(current.storedExtras)
    && (!current.metadataExtras?.profileId || !current.storedExtras?.profileId
      || current.metadataExtras.profileId === current.storedExtras.profileId)

  const preferMetadata = previous
    ? metadataChanged && !storedExtrasChanged && !metadataIsWriteEcho
    : metadataHasPersistentTabIdentity || current.storedExtras === undefined || adoptWorkspaceSeed
  const effectiveExtras = preferMetadata
    ? current.metadataExtras
    : current.storedExtras ?? current.metadataExtras

  return {
    effectiveExtras,
    replaceStoredExtras:
      preferMetadata &&
      !browserShellTabExtrasEqual(current.metadataExtras, current.storedExtras),
  }
}

export function tabExtrasHaveOnlyProfile(extras: BrowserShellTabExtras | undefined): boolean {
  return Object.entries(extras ?? {}).every(([key, value]) => key === 'profileId' || value === undefined)
}
