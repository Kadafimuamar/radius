export const CORONA_API_VERSION = 1

export const CORONA_READY_TIMEOUT_MS = 10_000
export const CORONA_REQUEST_TIMEOUT_MS = 15_000

export const CORONA_ERROR_CODES = [
  'HOST_NOT_READY',
  'MISSING_CAPABILITY',
  'PERMISSION_DENIED',
  'SURFACE_DISPOSED',
  'REQUEST_TIMEOUT',
  'REQUEST_FAILED',
] as const

export type CoronaErrorCode = (typeof CORONA_ERROR_CODES)[number]

export type CoronaErrorPayload = {
  code: CoronaErrorCode
  message: string
  details?: unknown
}

export type CoronaApiErrorDetails = {
  path?: string
  surfaceName?: string | null
  capability?: string
  permission?: string
  requestId?: string
  hint?: string
  response?: unknown
  [key: string]: unknown
}

function toRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
}

export class CoronaApiError extends Error {
  readonly code: CoronaErrorCode
  readonly details?: unknown

  constructor(code: CoronaErrorCode, message: string, details?: unknown) {
    super(message)
    this.name = 'CoronaApiError'
    this.code = code
    this.details = details
  }

  static is(error: unknown, code?: CoronaErrorCode): error is CoronaApiError {
    return error instanceof CoronaApiError && (!code || error.code === code)
  }

  get path(): string | undefined {
    const value = toRecord(this.details).path
    return typeof value === 'string' ? value : undefined
  }

  get surfaceName(): string | null | undefined {
    const value = toRecord(this.details).surfaceName
    return typeof value === 'string' || value === null ? value : undefined
  }

  get capability(): string | undefined {
    const value = toRecord(this.details).capability
    return typeof value === 'string' ? value : undefined
  }

  get permission(): string | undefined {
    const value = toRecord(this.details).permission
    return typeof value === 'string' ? value : undefined
  }

  get requestId(): string | undefined {
    const value = toRecord(this.details).requestId
    return typeof value === 'string' ? value : undefined
  }

  get hint(): string | undefined {
    const value = toRecord(this.details).hint
    return typeof value === 'string' ? value : undefined
  }

  toJSON(): CoronaErrorPayload {
    return {
      code: this.code,
      message: this.message,
      ...(this.details === undefined ? {} : { details: this.details }),
    }
  }
}

export type CoronaRuntimeContext = {
  apiVersion: number
  surfaceName: string | null
  href: string | null
  hostReady: boolean
  profileId?: string | null
  windowId?: string | number | null
  tabId?: string | number | null
  workspaceId?: string | null
  chatConversationId?: string | null
}

export type CoronaActiveSubscriptionSnapshot = {
  subscriptionId: string
  path: string
  ageMs: number
}

export type CoronaSurfaceState = CoronaRuntimeContext & {
  namespace: string
  disposed: boolean
  webContentsId: number
  page: Record<string, unknown> | null
  activeSubscriptions: CoronaActiveSubscriptionSnapshot[]
  webContents: {
    id: number
    url: string | null
    ready: boolean
    destroyed: boolean
    state: Record<string, unknown>
  }
  [key: string]: unknown
}

export type CoronaCapabilitySnapshot = {
  surfaceName: string | null
  domains: string[]
  actions: string[]
  subscriptions: string[]
  requestPaths: string[]
  subscriptionPaths: string[]
}

export type CoronaPermissionState = 'granted' | 'denied' | 'prompt'

export type CoronaPermissionResult = {
  permission: string
  state: CoronaPermissionState
  reason?: string
}

export type CoronaCredentialSuggestion = {
  id: string
  kind: 'password'
  username: string
  displayName?: string
  site: string
  source?: 'profile' | 'account' | 'system'
  locked?: boolean
}

export type CoronaCredentialSuggestionsResult = {
  suggestions: CoronaCredentialSuggestion[]
}

export type CoronaCredentialChoice = {
  credentialRef: string
  username: string
}

export type CoronaCredentialFillResult = {
  success: boolean
  reason?: string
  filledFields?: Array<'username' | 'password'>
}

export type CoronaLiveState<T> = {
  getSnapshot(): Promise<T>
  subscribe(callback: (snapshot: T) => void): () => void
  watch(callback?: (snapshot: T) => void): CoronaWatch<T>
}

export type CoronaWatch<T> = {
  current: T | null
  ready: Promise<T>
  dispose(): void
}

export type CoronaDomainRegistration = {
  actions?: Record<string, string>
  subscriptions?: Record<string, string>
  state?: {
    getSnapshot: string
    subscribe: string
  }
}

export const CORONA_DOMAIN_REGISTRY = {
  runtime: {
    state: {
      getSnapshot: 'runtime.getSurfaceState',
      subscribe: 'runtime.onSurfaceStateChanged',
    },
    actions: {
      getSentryDiagnosticState: 'runtime.getSentryDiagnosticState',
      getContext: 'runtime.getContext',
      getSurfaceState: 'runtime.getSurfaceState',
      explain: 'runtime.explain',
    },
    subscriptions: {
      onSentryDiagnosticStateChanged: 'runtime.onSentryDiagnosticStateChanged',
      onSurfaceStateChanged: 'runtime.onSurfaceStateChanged',
    },
  },
  capabilities: {
    actions: {
      get: 'capabilities.get',
      list: 'capabilities.list',
      has: 'capabilities.has',
      require: 'capabilities.require',
    },
  },
  permissions: {
    actions: {
      query: 'permissions.query',
      request: 'permissions.request',
      revoke: 'permissions.revoke',
    },
    subscriptions: {
      onChanged: 'permissions.onChanged',
    },
  },
  views: {
    actions: {
      create: 'views.create',
      focus: 'views.focus',
      close: 'views.close',
      update: 'views.update',
      openSettings: 'views.openSettings',
    },
  },
  clipboard: {
    actions: {
      writeText: 'clipboard.writeText',
    },
  },
  tabs: {
    state: {
      getSnapshot: 'tabs.getSnapshot',
      subscribe: 'tabs.onChanged',
    },
    actions: {
      getSnapshot: 'tabs.getSnapshot',
      list: 'tabs.list',
      get: 'tabs.get',
      create: 'tabs.create',
      activate: 'tabs.activate',
      update: 'tabs.update',
      move: 'tabs.move',
      close: 'tabs.close',
      duplicate: 'tabs.duplicate',
      navigate: 'tabs.navigate',
      reload: 'tabs.reload',
      goBack: 'tabs.goBack',
      goForward: 'tabs.goForward',
      stop: 'tabs.stop',
      group: 'tabs.group',
      ungroup: 'tabs.ungroup',
      updateGroup: 'tabs.updateGroup',
      moveGroup: 'tabs.moveGroup',
      getSession: 'tabs.getSession',
      getSessionWindow: 'tabs.getSessionWindow',
      getSessionWindows: 'tabs.getSessionWindows',
      setSessionWindow: 'tabs.setSessionWindow',
      getRecentlyClosed: 'tabs.getRecentlyClosed',
      getSavedGroups: 'tabs.getSavedGroups',
      openSavedGroup: 'tabs.openSavedGroup',
      removeSavedGroup: 'tabs.removeSavedGroup',
    },
    subscriptions: {
      onChanged: 'tabs.onChanged',
    },
  },
  credentials: {
    actions: {
      getSuggestions: 'credentials.getSuggestions',
      choose: 'credentials.choose',
      fill: 'credentials.fill',
    },
  },
  windows: {
    state: {
      getSnapshot: 'windows.getSnapshot',
      subscribe: 'windows.onChanged',
    },
    actions: {
      getSnapshot: 'windows.getSnapshot',
      list: 'windows.list',
      get: 'windows.get',
      focus: 'windows.focus',
      update: 'windows.update',
    },
    subscriptions: {
      onChanged: 'windows.onChanged',
    },
  },
  profiles: {
    state: {
      getSnapshot: 'profiles.list',
      subscribe: 'profiles.onChanged',
    },
    actions: {
      list: 'profiles.list',
      getCurrent: 'profiles.getCurrent',
      openWindow: 'profiles.openWindow',
      switch: 'profiles.switch',
    },
    subscriptions: {
      onChanged: 'profiles.onChanged',
    },
  },
  commands: {
    state: {
      getSnapshot: 'commands.list',
      subscribe: 'commands.onChanged',
    },
    actions: {
      list: 'commands.list',
      execute: 'commands.execute',
    },
    subscriptions: {
      onChanged: 'commands.onChanged',
    },
  },
  workspace: {
    state: {
      getSnapshot: 'workspace.getSnapshot',
      subscribe: 'workspace.onChanged',
    },
    actions: {
      getSnapshot: 'workspace.getSnapshot',
      listRecent: 'workspace.listRecent',
      recordRecent: 'workspace.recordRecent',
      removeRecent: 'workspace.removeRecent',
      clearRecent: 'workspace.clearRecent',
    },
    subscriptions: {
      onChanged: 'workspace.onChanged',
    },
  },
  worktrees: {
    actions: {
      getSetup: 'worktrees.getSetup',
      runSetup: 'worktrees.runSetup',
    },
  },
  fs: {
    actions: {
      read: 'fs.read',
      list: 'fs.list',
      stat: 'fs.stat',
      watch: 'fs.watch',
      write: 'fs.write',
      delete: 'fs.delete',
    },
  },
  agent: {
    actions: {
      start: 'agent.start',
      send: 'agent.send',
      steer: 'agent.steer',
      stop: 'agent.stop',
      resumeTurn: 'agent.resumeTurn',
      activeTurnForConversation: 'agent.activeTurnForConversation',
      hydrateConversation: 'agent.hydrateConversation',
      resumeAdvice: 'agent.resumeAdvice',
      dismissResumeWarning: 'agent.dismissResumeWarning',
      connectAuth: 'agent.connectAuth',
      getSubagents: 'agent.getSubagents',
      inspector: 'agent.inspector',
      sendSubagentMessage: 'agent.sendSubagentMessage',
      getBackgroundTasks: 'agent.getBackgroundTasks',
      stopBackgroundTask: 'agent.stopBackgroundTask',
      replyToPermission: 'agent.replyToPermission',
      replyToPlan: 'agent.replyToPlan',
      resolveQuestion: 'agent.resolveQuestion',
      resolveApplicationIcon: 'agent.resolveApplicationIcon',
      focusBrowserPreviewTarget: 'agent.focusBrowserPreviewTarget',
      resumeBrowserPreview: 'agent.resumeBrowserPreview',
      cloudVmAction: 'agent.cloudVmAction',
    },
    subscriptions: {
      turnEvents: 'agent.turnEvents',
      turnEnd: 'agent.turnEnd',
      turnStarted: 'agent.turnStarted',
      backgroundTasksChanged: 'agent.backgroundTasksChanged',
      inspectorOpen: 'agent.inspectorOpen',
      browserPreview: 'agent.browserPreview',
      cloudVm: 'agent.cloudVm',
      onChanged: 'agent.onChanged',
    },
  },
  projectGit: {
    actions: {
      status: 'projectGit.status',
      branchDiff: 'projectGit.branchDiff',
      branchDiffEnumerate: 'projectGit.branchDiffEnumerate',
      branchDiffCancel: 'projectGit.branchDiffCancel',
      branchDiffPathSummary: 'projectGit.branchDiffPathSummary',
      branchDiffFile: 'projectGit.branchDiffFile',
      branchDiffFiles: 'projectGit.branchDiffFiles',
      turnDiffEnumerate: 'projectGit.turnDiffEnumerate',
      turnDiffFiles: 'projectGit.turnDiffFiles',
      openFile: 'projectGit.openFile',
      watchChanges: 'projectGit.watchChanges',
      unwatchChanges: 'projectGit.unwatchChanges',
      checkoutBranch: 'projectGit.checkoutBranch',
      createAndCheckoutBranch: 'projectGit.createAndCheckoutBranch',
      commitAndCheckoutBranch: 'projectGit.commitAndCheckoutBranch',
      reportHeightTrace: 'projectGit.reportHeightTrace',
    },
    subscriptions: {
      onChanged: 'projectGit.onChanged',
    },
  },
  projectSettings: {
    state: {
      getSnapshot: 'projectSettings.get',
      subscribe: 'projectSettings.onChanged',
    },
    actions: {
      get: 'projectSettings.get',
      updateLocal: 'projectSettings.updateLocal',
      resetLocal: 'projectSettings.resetLocal',
      openFile: 'projectSettings.openFile',
    },
    subscriptions: {
      onChanged: 'projectSettings.onChanged',
    },
  },
  terminal: {
    actions: {
      start: 'terminal.start',
      write: 'terminal.write',
      resize: 'terminal.resize',
      setOutputPaused: 'terminal.setOutputPaused',
      runProjectScript: 'terminal.runProjectScript',
      stop: 'terminal.stop',
      stopSession: 'terminal.stopSession',
      list: 'terminal.list',
    },
    subscriptions: {
      onData: 'terminal.onData',
      onState: 'terminal.onState',
    },
  },
  settings: {
    state: {
      getSnapshot: 'settings.getPreferences',
      subscribe: 'settings.onPreferencesUpdated',
    },
    actions: {
      getPreferences: 'settings.getPreferences',
      getKeybindings: 'settings.getKeybindings',
      getChatModelFavorites: 'settings.getChatModelFavorites',
      updateChatModelFavorite: 'settings.updateChatModelFavorite',
      updatePreferences: 'settings.updatePreferences',
    },
    subscriptions: {
      onPreferencesUpdated: 'settings.onPreferencesUpdated',
      onKeybindingsUpdated: 'settings.onKeybindingsUpdated',
      onChatModelFavoritesUpdated: 'settings.onChatModelFavoritesUpdated',
    },
  },
  skills: {
    state: {
      getSnapshot: 'skills.load',
      subscribe: 'skills.onChanged',
    },
    actions: {
      load: 'skills.load',
      get: 'skills.get',
    },
    subscriptions: {
      onChanged: 'skills.onChanged',
    },
  },
  debugLog: {
    actions: {
      record: 'debugLog.record',
    },
  },
} as const satisfies Record<string, CoronaDomainRegistration>

export type CoronaDomainName = keyof typeof CORONA_DOMAIN_REGISTRY

export type CoronaRegistryPathKind = 'actions' | 'subscriptions'

export function createCoronaLiveState<T>(
  getSnapshot: () => Promise<T>,
  subscribeToUpdates: (callback: (snapshot: T) => void) => () => void,
): CoronaLiveState<T> {
  const subscribeWithReady = (callback: (snapshot: T) => void) => {
    let disposed = false
    let unsubscribeFromUpdates = () => {}
    const ready = getSnapshot().then((snapshot) => {
      if (disposed) return snapshot
      callback(snapshot)
      if (disposed) return snapshot
      unsubscribeFromUpdates = subscribeToUpdates((nextSnapshot) => {
        if (!disposed) callback(nextSnapshot)
      })
      return snapshot
    })
    return {
      ready,
      unsubscribe() {
        disposed = true
        unsubscribeFromUpdates()
      },
    }
  }

  const subscribe = (callback: (snapshot: T) => void) => {
    const subscription = subscribeWithReady(callback)
    subscription.ready.catch(() => undefined)
    return subscription.unsubscribe
  }

  return {
    getSnapshot,
    subscribe,
    watch(callback) {
      let current: T | null = null
      const subscription = subscribeWithReady((snapshot) => {
        current = snapshot
        callback?.(snapshot)
      })
      return {
        get current() {
          return current
        },
        ready: subscription.ready,
        dispose() {
          subscription.unsubscribe()
        },
      }
    },
  }
}

export function publicPathDomain(path: string): string {
  const index = path.indexOf('.')
  return index === -1 ? path : path.slice(0, index)
}

export function getCoronaDomainRegistration(domain: string): CoronaDomainRegistration | null {
  return (CORONA_DOMAIN_REGISTRY as Record<string, CoronaDomainRegistration>)[domain] ?? null
}

export function getCoronaActionPath(domain: string, action: string): string {
  const path = getCoronaDomainRegistration(domain)?.actions?.[action]
  if (!path) throw new Error(`Unknown Corona action: ${domain}.${action}`)
  return path
}

export function getCoronaSubscriptionPath(domain: string, subscription: string): string {
  const path = getCoronaDomainRegistration(domain)?.subscriptions?.[subscription]
  if (!path) throw new Error(`Unknown Corona subscription: ${domain}.${subscription}`)
  return path
}

export function getCoronaStatePaths(domain: string): { getSnapshot: string; subscribe: string } | null {
  const state = getCoronaDomainRegistration(domain)?.state
  return state ? { getSnapshot: state.getSnapshot, subscribe: state.subscribe } : null
}

export function hasCoronaRegistryPath(path: string, kind?: CoronaRegistryPathKind): boolean {
  if (kind) return allCoronaRegistryPaths(kind).includes(path)
  return allCoronaRegistryPaths('actions').includes(path) ||
    allCoronaRegistryPaths('subscriptions').includes(path)
}

export function allCoronaRegistryPaths(kind: CoronaRegistryPathKind): string[] {
  const paths: string[] = []
  for (const registration of Object.values(CORONA_DOMAIN_REGISTRY)) {
    const values = registration[kind] as Record<string, string> | undefined
    if (values) paths.push(...Object.values(values))
  }
  return [...new Set(paths)].sort()
}

export function allCoronaStateDomains(): string[] {
  return (Object.entries(CORONA_DOMAIN_REGISTRY) as Array<[string, CoronaDomainRegistration]>)
    .filter(([, registration]) => Boolean(registration.state))
    .map(([domain]) => domain)
    .sort()
}
