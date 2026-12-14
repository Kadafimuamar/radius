import capabilitiesConfig from './capabilities.json'
import type { CoronaCapabilitySnapshot } from './corona-api'
import { publicPathDomain } from './corona-api'
import type { RadiusCoreSurfaceName } from './manifest'

export type RadiusCoreHostApiPathKind = 'request' | 'subscription'

interface RadiusCoreSurfaceCapabilityDeclaration {
  pageChannelGroups?: readonly string[]
  hostChannelGroups?: readonly string[]
  requestGroups?: readonly string[]
  subscriptionGroups?: readonly string[]
  requestPaths?: readonly string[]
  subscriptionPaths?: readonly string[]
}

const channelGroups = capabilitiesConfig.channelGroups as Record<string, readonly string[]>
const requestPathGroups = capabilitiesConfig.apiPathGroups.request as Record<string, readonly string[]>
const subscriptionPathGroups =
  capabilitiesConfig.apiPathGroups.subscription as Record<string, readonly string[]>
const surfaceCapabilities =
  capabilitiesConfig.surfaces as Record<string, RadiusCoreSurfaceCapabilityDeclaration>

function unique(values: readonly string[]): readonly string[] {
  return [...new Set(values.filter(Boolean))]
}

function readSurfaceCapabilities(
  surfaceName: RadiusCoreSurfaceName,
): RadiusCoreSurfaceCapabilityDeclaration {
  const capabilities = surfaceCapabilities[surfaceName]
  if (!capabilities) {
    throw new Error(`Unknown Radius Core surface capabilities: ${surfaceName}`)
  }
  return capabilities
}

function resolveGroups(
  groupMap: Record<string, readonly string[]>,
  groupNames: readonly string[] | undefined,
  context: string,
): readonly string[] {
  const values: string[] = []
  for (const groupName of groupNames ?? []) {
    const group = groupMap[groupName]
    if (!group) {
      throw new Error(`Unknown Radius Core capability group "${groupName}" for ${context}`)
    }
    values.push(...group)
  }
  return unique(values)
}

function apiPathGroupsForKind(
  kind: RadiusCoreHostApiPathKind,
): Record<string, readonly string[]> {
  return kind === 'request' ? requestPathGroups : subscriptionPathGroups
}

function surfaceApiPathGroups(
  capabilities: RadiusCoreSurfaceCapabilityDeclaration,
  kind: RadiusCoreHostApiPathKind,
): readonly string[] | undefined {
  return kind === 'request' ? capabilities.requestGroups : capabilities.subscriptionGroups
}

function surfaceApiPaths(
  capabilities: RadiusCoreSurfaceCapabilityDeclaration,
  kind: RadiusCoreHostApiPathKind,
): readonly string[] | undefined {
  return kind === 'request' ? capabilities.requestPaths : capabilities.subscriptionPaths
}

export function getRadiusCoreSurfaceAllowedPageChannels(
  surfaceName: RadiusCoreSurfaceName,
): readonly string[] {
  return resolveGroups(
    channelGroups,
    readSurfaceCapabilities(surfaceName).pageChannelGroups,
    `${surfaceName} page channels`,
  )
}

export function getRadiusCoreSurfaceAllowedHostChannels(
  surfaceName: RadiusCoreSurfaceName,
): readonly string[] {
  return resolveGroups(
    channelGroups,
    readSurfaceCapabilities(surfaceName).hostChannelGroups,
    `${surfaceName} host channels`,
  )
}

let hostChannelsBySurface: Map<string, ReadonlySet<string>> | null = null

/**
 * True when `channel` is a host channel that other surfaces accept but
 * `surfaceName` does not. The host sends some messages to whichever tab is
 * active or focused (focus intent, project branches), so a terminal, diffs or
 * file page is offered channels that only chat and new tab subscribe to. That
 * is not a rejected delivery. A channel no surface declares, or one this
 * surface declares, returns false.
 */
export function isHostChannelForOtherSurfacesOnly(surfaceName: string, channel: string): boolean {
  hostChannelsBySurface ??= new Map(Object.entries(surfaceCapabilities).map(([name, capabilities]) => [
    name,
    new Set(resolveGroups(channelGroups, capabilities.hostChannelGroups, `${name} host channels`)),
  ]))
  const own = hostChannelsBySurface.get(surfaceName)
  if (!own || own.has(channel)) return false
  for (const channels of hostChannelsBySurface.values()) {
    if (channels.has(channel)) return true
  }
  return false
}

/**
 * Compile-time union of every radius-core host-API path. `capabilities.json` is the
 * runtime allow-list, but its JSON import widens arrays to `string[]`, so these
 * `as const` tuples are the typed mirror. `assertRadiusCorePathParity` (used by the
 * bridge-coverage test) asserts the two never drift — adding a path to the JSON
 * without adding it here (or vice versa) fails the test, and typing the dispatch
 * params against these unions makes an unknown path a compile error.
 */
export const RADIUS_CORE_REQUEST_PATHS = [
  'runtime.getSentryDiagnosticState',
  'runtime.getContext',
  'runtime.getSurfaceState',
  'runtime.explain',
  'capabilities.get',
  'capabilities.list',
  'capabilities.has',
  'capabilities.require',
  'permissions.query',
  'permissions.request',
  'permissions.revoke',
  'views.openSettings',
  'clipboard.writeText',
  'tabs.getSnapshot',
  'tabs.list',
  'tabs.get',
  'tabs.getSession',
  'tabs.getSessionWindow',
  'tabs.getSessionWindows',
  'tabs.getRecentlyClosed',
  'tabs.getSavedGroups',
  'tabs.activate',
  'tabs.update',
  'tabs.move',
  'tabs.close',
  'tabs.duplicate',
  'tabs.navigate',
  'tabs.reload',
  'tabs.goBack',
  'tabs.goForward',
  'tabs.stop',
  'tabs.group',
  'tabs.ungroup',
  'tabs.updateGroup',
  'tabs.moveGroup',
  'tabs.setSessionWindow',
  'tabs.openSavedGroup',
  'tabs.removeSavedGroup',
  'credentials.getSuggestions',
  'credentials.choose',
  'credentials.fill',
  'windows.getSnapshot',
  'windows.list',
  'windows.get',
  'windows.focus',
  'windows.update',
  'profiles.list',
  'profiles.getCurrent',
  'profiles.openWindow',
  'profiles.switch',
  'commands.list',
  'commands.execute',
  'workspace.getSnapshot',
  'workspace.listRecent',
  'workspace.recordRecent',
  'workspace.removeRecent',
  'workspace.clearRecent',
  'fs.read',
  'fs.write',
  'fs.list',
  'agent.start',
  'agent.send',
  'agent.steer',
  'agent.stop',
  'agent.resumeTurn',
  'agent.activeTurnForConversation',
  'agent.hydrateConversation',
  'agent.resumeAdvice',
  'agent.dismissResumeWarning',
  'agent.connectAuth',
  'agent.getSubagents',
  'agent.inspector',
  'agent.sendSubagentMessage',
  'agent.getBackgroundTasks',
  'agent.stopBackgroundTask',
  'agent.replyToPermission',
  'agent.replyToPlan',
  'agent.resolveQuestion',
  'agent.resolveApplicationIcon',
  'agent.focusBrowserPreviewTarget',
  'agent.resumeBrowserPreview',
  'agent.cloudVmAction',
  'projectGit.status',
  'projectGit.branchDiff',
  'projectGit.branchDiffEnumerate',
  'projectGit.branchDiffCancel',
  'projectGit.branchDiffPathSummary',
  'projectGit.branchDiffFile',
  'projectGit.branchDiffFiles',
  'projectGit.turnDiffEnumerate',
  'projectGit.turnDiffFiles',
  'projectGit.openFile',
  'projectGit.watchChanges',
  'projectGit.unwatchChanges',
  'projectGit.checkoutBranch',
  'projectGit.createAndCheckoutBranch',
  'projectGit.commitAndCheckoutBranch',
  'projectGit.reportHeightTrace',
  'projectSettings.get',
  'projectSettings.updateLocal',
  'projectSettings.resetLocal',
  'projectSettings.openFile',
  'debugLog.record',
  'terminal.start',
  'terminal.write',
  'terminal.resize',
  'terminal.setOutputPaused',
  'terminal.runProjectScript',
  'terminal.stop',
  'terminal.stopSession',
  'terminal.list',
  'settings.getPreferences',
  'settings.getKeybindings',
  'settings.getChatModelFavorites',
  'settings.updateChatModelFavorite',
  'settings.updatePreferences',
  'skills.load',
  'skills.get',
  'chat.resumeTurn',
  'chat.visualizationLoad',
  'chat.visualizationSaveState',
  'chat.visualizationPrepareFrame',
  'chat.visualizationReleaseFrame',
  'chat.visualizationMcpCallTool',
  'chat.visualizationMcpReadResource',
  'chat.activeTurnForConversation',
  'chat.hydrateConversation',
  'chat.resumeAdvice',
  'chat.dismissResumeWarning',
  'chat.stopBackgroundTask',
  'dialogPlayground.show',
  'dialogPlayground.cancel',
  'worktrees.getSetup',
  'worktrees.runSetup',
] as const

export const RADIUS_CORE_SUBSCRIPTION_PATHS = [
  'runtime.onSentryDiagnosticStateChanged',
  'runtime.onSurfaceStateChanged',
  'permissions.onChanged',
  'tabs.onChanged',
  'windows.onChanged',
  'profiles.onChanged',
  'commands.onChanged',
  'workspace.onChanged',
  'agent.turnEvents',
  'agent.turnEnd',
  'agent.turnStarted',
  'agent.backgroundTasksChanged',
  'agent.inspectorOpen',
  'agent.browserPreview',
  'agent.cloudVm',
  'agent.onChanged',
  'projectGit.onChanged',
  'projectSettings.onChanged',
  'terminal.onData',
  'terminal.onState',
  'settings.onPreferencesUpdated',
  'settings.onKeybindingsUpdated',
  'settings.onChatModelFavoritesUpdated',
  'skills.onChanged',
  'chat.turnEvents',
  'chat.turnEnd',
  'chat.turnStarted',
] as const

export type RadiusCoreRequestPath = (typeof RADIUS_CORE_REQUEST_PATHS)[number]
export type RadiusCoreSubscriptionPath = (typeof RADIUS_CORE_SUBSCRIPTION_PATHS)[number]

/** All request paths configured across every group in capabilities.json. */
export function allConfiguredRequestPaths(): readonly string[] {
  return unique(Object.values(requestPathGroups).flat())
}

/** All subscription paths configured across every group in capabilities.json. */
export function allConfiguredSubscriptionPaths(): readonly string[] {
  return unique(Object.values(subscriptionPathGroups).flat())
}

export function getRadiusCoreHostApiRequestGroupPaths(groupName: string): readonly string[] {
  return resolveGroups(requestPathGroups, [groupName], `request group ${groupName}`)
}

export function getRadiusCoreHostApiSubscriptionGroupPaths(groupName: string): readonly string[] {
  return resolveGroups(subscriptionPathGroups, [groupName], `subscription group ${groupName}`)
}

export function getRadiusCoreSurfaceAllowedRequestPaths(
  surfaceName: RadiusCoreSurfaceName,
): readonly string[] {
  const capabilities = readSurfaceCapabilities(surfaceName)
  return unique([
    ...resolveGroups(
      apiPathGroupsForKind('request'),
      surfaceApiPathGroups(capabilities, 'request'),
      `${surfaceName} request paths`,
    ),
    ...(surfaceApiPaths(capabilities, 'request') ?? []),
  ])
}

export function getRadiusCoreSurfaceAllowedSubscriptionPaths(
  surfaceName: RadiusCoreSurfaceName,
): readonly string[] {
  const capabilities = readSurfaceCapabilities(surfaceName)
  return unique([
    ...resolveGroups(
      apiPathGroupsForKind('subscription'),
      surfaceApiPathGroups(capabilities, 'subscription'),
      `${surfaceName} subscription paths`,
    ),
    ...(surfaceApiPaths(capabilities, 'subscription') ?? []),
  ])
}

export function isRadiusCoreHostApiPathAllowedForSurface(
  surfaceName: RadiusCoreSurfaceName,
  path: string,
  kind: RadiusCoreHostApiPathKind,
): boolean {
  const allowedPaths = kind === 'request'
    ? getRadiusCoreSurfaceAllowedRequestPaths(surfaceName)
    : getRadiusCoreSurfaceAllowedSubscriptionPaths(surfaceName)
  return allowedPaths.includes(path)
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))].sort()
}

export function getCoronaSurfaceCapabilitySnapshot(
  surfaceName: RadiusCoreSurfaceName | null,
): CoronaCapabilitySnapshot {
  if (!surfaceName) {
    return {
      surfaceName: null,
      domains: [],
      actions: [],
      subscriptions: [],
      requestPaths: [],
      subscriptionPaths: [],
    }
  }
  const requestPaths = [...getRadiusCoreSurfaceAllowedRequestPaths(surfaceName)]
  const subscriptionPaths = [...getRadiusCoreSurfaceAllowedSubscriptionPaths(surfaceName)]
  return {
    surfaceName,
    domains: uniqueSorted([
      ...requestPaths.map(publicPathDomain),
      ...subscriptionPaths.map(publicPathDomain),
    ]),
    actions: uniqueSorted(requestPaths),
    subscriptions: uniqueSorted(subscriptionPaths),
    requestPaths: uniqueSorted(requestPaths),
    subscriptionPaths: uniqueSorted(subscriptionPaths),
  }
}

export function isCoronaCapabilityAllowedForSurface(
  surfaceName: RadiusCoreSurfaceName | null,
  capability: string,
): boolean {
  if (!surfaceName || !capability) return false
  return isRadiusCoreHostApiPathAllowedForSurface(surfaceName, capability, 'request') ||
    isRadiusCoreHostApiPathAllowedForSurface(surfaceName, capability, 'subscription')
}
