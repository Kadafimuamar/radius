import {
  RADIUS_CORE_API_EVENT_CHANNEL,
  RADIUS_CORE_API_REQUEST_CHANNEL,
  RADIUS_CORE_API_READY_CHANNEL,
  RADIUS_CORE_API_READY_REQUEST_CHANNEL,
  RADIUS_CORE_API_RESPONSE_CHANNEL,
  RADIUS_CORE_API_SUBSCRIBE_CHANNEL,
  RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL,
  type RadiusCoreApiEvent,
  type RadiusCoreApiRequest,
  type RadiusCoreApiResponse,
  type RadiusCoreApiSubscriptionRequest,
  type RadiusCoreApiUnsubscribeRequest,
} from '@shared/radius-core-surfaces/api-bridge'
import {
  parseRadiusCoreSurfaceUrl,
  readRadiusCoreSurfaceInstanceFromMetadata,
  RADIUS_CORE_SURFACE_PATHS,
  type RadiusCoreSurfaceName,
} from '@shared/radius-core-surfaces'
import { getCoronaSurfaceCapabilitySnapshot } from '@shared/radius-core-surfaces/capabilities'
import { resolveInternalPageAlias } from '@shared/internal-pages/urls'

import { parseChatPageUrl } from '@shared/chat/chat-url'

import { isRadiusCoreHostApiPathAllowedForSurface } from './host-api-capabilities'
import {
  invokeRadiusCoreBrowserShellPath,
  subscribeRadiusCoreBrowserShellPath,
  type RadiusCoreSurfaceScope,
} from './host-api-dispatch'
import {
  fanOutInternalPageMessage,
  type NewtabHostWebContents,
} from '@renderer/features/tabs/internal-pages/newtab-host-bridge-helpers'
import {
  CONTENT_VIEW_INTERNAL_PAGE_CHANNEL,
  toInternalPageMessageEnvelope,
} from '@renderer/features/tabs/internal-pages/internal-page-message-envelope'

const BRIDGE_ATTACH_ATTEMPTS = 40
const BRIDGE_ATTACH_RETRY_MS = 50
const PROJECT_GIT_DIFF_DEBUG_ENABLED =
  import.meta.env?.VITE_INSPECTOR_PROJECT_GIT_TRACE === '1' ||
  import.meta.env?.VITE_INSPECTOR_PROJECT_GIT_DIFF_DEBUG === '1'

export type { RadiusCoreHostApiPathKind } from './host-api-capabilities'
export { isRadiusCoreHostApiPathAllowedForSurface } from './host-api-capabilities'

type RadiusCoreSurfaceHostApiWebContents = NewtabHostWebContents & {
  id?: number
  metadata?: unknown
  internalPages?: NonNullable<NewtabHostWebContents['internalPages']>
  observeState?: (listener: (state: { url?: string; ready?: boolean }) => void) => () => void
  addEventListener?: (type: string, listener: EventListener) => void
  removeEventListener?: (type: string, listener: EventListener) => void
  platformApis?: {
    install?: (options: ElectronContentViewPlatformApiInstallOptions) => () => void
  }
}

interface ActiveRadiusCoreHostApiSubscription {
  surfaceName: RadiusCoreSurfaceName
  unsubscribe: () => void
}

interface RadiusCoreHostApiBridgeAttachment {
  cleanup: () => void
  hasPageMessageBridge: boolean
}

type ElectronContentViewPlatformApiContext = RadiusCoreSurfaceScope & {
  namespace: string
  apiVersion: number
  hostReady: boolean
  webContentsId: number
  surfaceName: RadiusCoreSurfaceName | null
  href: string | null
  page: Record<string, unknown> | null
  authorizationSource?: RadiusCoreSurfaceAuthorizationSource | null
}

interface ElectronContentViewPlatformApiInstallOptions {
  namespace?: string
  apiVersion?: number
  channels?: Partial<{
    request: string
    response: string
    subscribe: string
    unsubscribe: string
    event: string
    readyRequest: string
    ready: string
  }>
  resolveContext?: (input: {
    webContents: RadiusCoreSurfaceHostApiWebContents
    page: Record<string, unknown> | null
  }) => ElectronContentViewPlatformApiContext | null | Promise<ElectronContentViewPlatformApiContext | null>
  getCapabilities?: (context: ElectronContentViewPlatformApiContext) => unknown
  isAllowed?: (
    path: string,
    kind: 'request' | 'subscription',
    context: ElectronContentViewPlatformApiContext,
    capabilities: unknown
  ) => boolean
  invoke?: (
    path: string,
    args: unknown[],
    context: ElectronContentViewPlatformApiContext
  ) => unknown | Promise<unknown>
  subscribe?: (
    path: string,
    args: unknown[],
    emit: (payload: unknown) => void,
    context: ElectronContentViewPlatformApiContext
  ) => (() => void) | null | void
  isContextCurrent?: (
    context: ElectronContentViewPlatformApiContext,
    page: Record<string, unknown> | null
  ) => boolean
  classifyError?: (error: unknown) => string | null | undefined
}

type RadiusCoreSurfaceAuthorizationSource = 'host-instance' | 'page-info' | 'url'

interface RadiusCoreSurfaceAuthorization {
  surfaceName: RadiusCoreSurfaceName
  source: RadiusCoreSurfaceAuthorizationSource
}

const surfaceScopeOverrides = new WeakMap<object, RadiusCoreSurfaceScope>()

export function setRadiusCoreSurfaceChatConversationScope(
  wc: object,
  chatConversationId: string | null | undefined,
): void {
  const id = chatConversationId?.trim() || null
  const existing = surfaceScopeOverrides.get(wc)
  surfaceScopeOverrides.set(wc, {
    ...existing,
    chatConversationId: id,
  })
}

function getChatConversationScope(wc: RadiusCoreSurfaceHostApiWebContents): string | null {
  const override = surfaceScopeOverrides.get(wc)
  // An explicit host revocation must beat the stale chat id still in the URL.
  // Positive overrides keep the existing URL-first rule across navigation.
  if (override?.chatConversationId === null) return null
  return parseChatPageUrl(wc.url) ?? override?.chatConversationId ?? null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function toStringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function toArgs(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function isProjectGitPath(path: string): boolean {
  return path.startsWith('projectGit.')
}

function summarizeRadiusCoreApiValue(value: unknown): Record<string, unknown> {
  const record = toRecord(value)
  return {
    kind: value === null ? 'null' : typeof value,
    projectPath: typeof record.projectPath === 'string' ? record.projectPath : null,
    mode: typeof record.mode === 'string' ? record.mode : null,
    baseBranch: typeof record.baseBranch === 'string' ? record.baseBranch : null,
    turnId: typeof record.turnId === 'string' ? record.turnId : null,
    path: typeof record.path === 'string' ? record.path : null,
    success: typeof record.success === 'boolean' ? record.success : null,
    isGitRepository: typeof record.isGitRepository === 'boolean' ? record.isGitRepository : null,
    currentBranch: typeof record.currentBranch === 'string' ? record.currentBranch : null,
    fileCount: Array.isArray(record.files) ? record.files.length : null,
    error: typeof record.error === 'string' ? record.error : null,
    keys: Object.keys(record).slice(0, 12),
  }
}

function logDiffDebug(event: string, detail: Record<string, unknown> = {}): void {
  if (!PROJECT_GIT_DIFF_DEBUG_ENABLED) return
  console.info('[project-git:diff-debug]', event, detail)
  void window.browserShell?.debugLog?.({
    runId: 'project-git-diff-restore-v2',
    hypothesisId: 'diffs-restore-host-api',
    location: event,
    message: event,
    data: detail,
  }).catch(() => undefined)
}

function toRequest(payload: unknown): RadiusCoreApiRequest | null {
  const record = toRecord(payload)
  const requestId = toStringValue(record.requestId)
  const path = toStringValue(record.path)
  if (!requestId || !path) return null
  return {
    requestId,
    path,
    args: toArgs(record.args),
  }
}

function toSubscriptionRequest(payload: unknown): RadiusCoreApiSubscriptionRequest | null {
  const record = toRecord(payload)
  const subscriptionId = toStringValue(record.subscriptionId)
  const path = toStringValue(record.path)
  if (!subscriptionId || !path) return null
  return {
    subscriptionId,
    path,
    args: toArgs(record.args),
  }
}

function toUnsubscribeRequest(payload: unknown): RadiusCoreApiUnsubscribeRequest | null {
  const record = toRecord(payload)
  const subscriptionId = toStringValue(record.subscriptionId)
  return subscriptionId ? { subscriptionId } : null
}

function postResponse(
  wc: RadiusCoreSurfaceHostApiWebContents,
  response: RadiusCoreApiResponse,
): void {
  fanOutInternalPageMessage(wc, RADIUS_CORE_API_RESPONSE_CHANNEL, response)
}

function postSubscriptionEvent(
  wc: RadiusCoreSurfaceHostApiWebContents,
  event: RadiusCoreApiEvent,
): void {
  fanOutInternalPageMessage(wc, RADIUS_CORE_API_EVENT_CHANNEL, event)
}

function postHostApiReady(wc: RadiusCoreSurfaceHostApiWebContents, hostGeneration: string): void {
  fanOutInternalPageMessage(wc, RADIUS_CORE_API_READY_CHANNEL, { ready: true, hostGeneration })
}

function getRadiusCoreSurfaceNameForUrl(rawUrl: string | undefined): RadiusCoreSurfaceName | null {
  if (!rawUrl) return null

  const directSurfaceName = parseRadiusCoreSurfaceUrl(rawUrl)?.surfaceName
  if (directSurfaceName) return directSurfaceName

  const resolvedUrl = resolveInternalPageAlias(rawUrl)
  if (resolvedUrl === rawUrl) return null

  return parseRadiusCoreSurfaceUrl(resolvedUrl)?.surfaceName ?? null
}

function getActiveRadiusCoreSurfaceName(wc: RadiusCoreSurfaceHostApiWebContents): RadiusCoreSurfaceName | null {
  return getRadiusCoreSurfaceNameForUrl(wc.url)
}

function isRestoreTransitionUrl(rawUrl: string | undefined): boolean {
  const value = rawUrl?.trim()
  return !value || value === 'about:blank'
}

/**
 * `knownActiveSurfaceName` lets a caller that already resolved
 * {@link getActiveRadiusCoreSurfaceName} for this `wc.url` skip re-parsing it.
 */
function getHostOwnedRadiusCoreSurfaceName(
  wc: RadiusCoreSurfaceHostApiWebContents,
  knownActiveSurfaceName?: RadiusCoreSurfaceName | null,
): RadiusCoreSurfaceName | null {
  const instance = readRadiusCoreSurfaceInstanceFromMetadata(wc.metadata)
  if (!instance) return null

  const activeSurfaceName = knownActiveSurfaceName !== undefined
    ? knownActiveSurfaceName
    : getActiveRadiusCoreSurfaceName(wc)
  if (activeSurfaceName) {
    return activeSurfaceName === instance.surfaceName ? instance.surfaceName : null
  }

  return isRestoreTransitionUrl(wc.url) ? instance.surfaceName : null
}

function normalizeSurfacePath(path: string): string {
  return `/${path.trim().replace(/^\/+/u, '')}`
}

function getRadiusCoreSurfaceNameForPageInfo(pageInfo: Record<string, unknown> | undefined): RadiusCoreSurfaceName | null {
  if (!pageInfo) return null

  const urlSurfaceName = getRadiusCoreSurfaceNameForUrl(toStringValue(pageInfo.url))
  if (urlSurfaceName) return urlSurfaceName

  const pagePath = normalizeSurfacePath(toStringValue(pageInfo.pattern) || toStringValue(pageInfo.path))
  if (pagePath === '/') return null
  for (const [surfaceName, surfacePath] of Object.entries(RADIUS_CORE_SURFACE_PATHS)) {
    if (pagePath === normalizeSurfacePath(surfacePath)) {
      return surfaceName as RadiusCoreSurfaceName
    }
  }

  return null
}

function getRequestSurfaceAuthorization(
  wc: RadiusCoreSurfaceHostApiWebContents,
  pageInfo?: Record<string, unknown>,
  urlSurfaceName = getActiveRadiusCoreSurfaceName(wc),
): RadiusCoreSurfaceAuthorization | null {
  if (urlSurfaceName) {
    return { surfaceName: urlSurfaceName, source: 'url' }
  }

  const metadataSurfaceName = getHostOwnedRadiusCoreSurfaceName(wc, urlSurfaceName)
  if (metadataSurfaceName) {
    return { surfaceName: metadataSurfaceName, source: 'host-instance' }
  }

  const pageSurfaceName = getRadiusCoreSurfaceNameForPageInfo(pageInfo)
  if (pageSurfaceName) {
    return { surfaceName: pageSurfaceName, source: 'page-info' }
  }

  return null
}

/**
 * The host-authoritative scope for a surface, read from its live URL. This is
 * what binds chat requests to the conversation the surface is actually
 * rendering — main trusts this, not the surface's request payload.
 */
function getRadiusCoreSurfaceScope(
  wc: RadiusCoreSurfaceHostApiWebContents,
  surfaceName?: RadiusCoreSurfaceName | null,
): RadiusCoreSurfaceScope {
  const resolvedSurfaceName = surfaceName ?? getActiveRadiusCoreSurfaceName(wc)
  let browserTabId: number | undefined
  if (resolvedSurfaceName === 'dialog-playground') {
    try {
      // Restored/adopted handles may still cache their old tab identity. Ask
      // the native registry first, including when cancelling a live preview.
      browserTabId = wc.getBrowserIdentity?.().browserTabId ?? wc.browserTabId
    } catch {
      // A destroyed/detached handle must not authorize a new preview.
    }
  }
  return {
    chatConversationId: getChatConversationScope(wc),
    surfaceId: typeof wc.id === 'number' && wc.id > 0 ? `radius-core:${wc.id}` : null,
    surfaceName: resolvedSurfaceName,
    webContentsId: typeof wc.id === 'number' && wc.id > 0 ? wc.id : undefined,
    href: wc.url ?? null,
    ...(browserTabId !== undefined ? { browserTabId } : {}),
  }
}

function isAuthorizedSubscriptionSurfaceCurrent(
  wc: RadiusCoreSurfaceHostApiWebContents,
  surfaceName: RadiusCoreSurfaceName,
  authorizationSource: RadiusCoreSurfaceAuthorizationSource,
): boolean {
  if (authorizationSource === 'page-info') return true
  const activeSurfaceName = getActiveRadiusCoreSurfaceName(wc)
  if (authorizationSource === 'host-instance') {
    const hostOwnedSurfaceName = getHostOwnedRadiusCoreSurfaceName(wc, activeSurfaceName)
    if (hostOwnedSurfaceName) return hostOwnedSurfaceName === surfaceName
    return !activeSurfaceName || activeSurfaceName === surfaceName
  }

  if (activeSurfaceName) return activeSurfaceName === surfaceName

  const hostOwnedSurfaceName = getHostOwnedRadiusCoreSurfaceName(wc, activeSurfaceName)
  if (hostOwnedSurfaceName) return hostOwnedSurfaceName === surfaceName

  return false
}

function getPlatformApiScope(
  wc: RadiusCoreSurfaceHostApiWebContents,
  surfaceName: RadiusCoreSurfaceName | null,
): Pick<ElectronContentViewPlatformApiContext, 'chatConversationId' | 'surfaceId' | 'surfaceName' | 'href'> {
  return {
    chatConversationId: getChatConversationScope(wc),
    surfaceId: typeof wc.id === 'number' && wc.id > 0 ? `radius-core:${wc.id}` : null,
    surfaceName,
    href: wc.url ?? null,
  }
}

function getPlatformApiContext(
  wc: RadiusCoreSurfaceHostApiWebContents,
  page: Record<string, unknown> | null,
): ElectronContentViewPlatformApiContext {
  const activeSurfaceName = getActiveRadiusCoreSurfaceName(wc)
  const authorization = getRequestSurfaceAuthorization(wc, page ?? undefined, activeSurfaceName)
  const surfaceName = authorization?.surfaceName ?? activeSurfaceName
  const scope = getPlatformApiScope(wc, surfaceName)
  return {
    namespace: 'corona',
    apiVersion: 1,
    hostReady: true,
    webContentsId: typeof wc.id === 'number' ? wc.id : 0,
    page,
    authorizationSource: authorization?.source ?? null,
    ...scope,
  }
}

function installElectronContentViewPlatformApiBridge(
  wc: RadiusCoreSurfaceHostApiWebContents,
): (() => void) | null {
  const install = wc.platformApis?.install
  if (typeof install !== 'function') return null

  return install({
    namespace: 'corona',
    apiVersion: 1,
    channels: {
      request: RADIUS_CORE_API_REQUEST_CHANNEL,
      response: RADIUS_CORE_API_RESPONSE_CHANNEL,
      subscribe: RADIUS_CORE_API_SUBSCRIBE_CHANNEL,
      unsubscribe: RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL,
      event: RADIUS_CORE_API_EVENT_CHANNEL,
      readyRequest: RADIUS_CORE_API_READY_REQUEST_CHANNEL,
      ready: RADIUS_CORE_API_READY_CHANNEL,
    },
    resolveContext: ({ page }) => getPlatformApiContext(wc, page),
    getCapabilities: (context) => getCoronaSurfaceCapabilitySnapshot(context.surfaceName),
    isAllowed: (path, kind, context) => Boolean(
      context.surfaceName &&
      isRadiusCoreHostApiPathAllowedForSurface(
        context.surfaceName,
        path,
        kind === 'request' ? 'request' : 'subscription',
      ),
    ),
    invoke: (path, args, context) => invokeRadiusCoreBrowserShellPath(
      path,
      args,
      getRadiusCoreSurfaceScope(wc, context.surfaceName),
    ),
    subscribe: (path, args, emit, context) => subscribeRadiusCoreBrowserShellPath(
      path,
      args,
      emit,
      getRadiusCoreSurfaceScope(wc, context.surfaceName),
      () => getRadiusCoreSurfaceScope(wc, context.surfaceName),
    ),
    isContextCurrent: (context) => Boolean(
      context.surfaceName &&
      context.authorizationSource &&
      isAuthorizedSubscriptionSurfaceCurrent(wc, context.surfaceName, context.authorizationSource),
    ),
    classifyError: (error) => /Missing Corona capability|not allowed/u.test(errorMessage(error))
      ? 'MISSING_CAPABILITY'
      : null,
  })
}

function attachRadiusCoreSurfaceHostApiBridgeHandlers(
  wc: RadiusCoreSurfaceHostApiWebContents,
): RadiusCoreHostApiBridgeAttachment | null {
  const onMessage = wc.internalPages?.onMessage
  const canObserveRawIpc = typeof wc.addEventListener === 'function' &&
    typeof wc.removeEventListener === 'function'
  if (!onMessage && !canObserveRawIpc) return null

  const subscriptions = new Map<string, ActiveRadiusCoreHostApiSubscription>()
  const hostGeneration = crypto.randomUUID()
  const handledRequestIds = new Set<string>()
  const cleanups: Array<() => void> = []

  const cleanupSubscription = (subscriptionId: string) => {
    subscriptions.get(subscriptionId)?.unsubscribe()
    subscriptions.delete(subscriptionId)
  }

  const handleRequestPayload = (payload: unknown, pageInfo?: Record<string, unknown>) => {
    const request = toRequest(payload)
    if (!request) return
    if (handledRequestIds.has(request.requestId)) {
      if (isProjectGitPath(request.path)) {
        logDiffDebug('host:request:duplicate-ignored', {
          requestId: request.requestId,
          path: request.path,
          wcUrl: wc.url,
        })
      }
      return
    }
    const activeSurfaceName = getActiveRadiusCoreSurfaceName(wc)
    const authorization = getRequestSurfaceAuthorization(wc, pageInfo, activeSurfaceName)
    const surfaceName = authorization?.surfaceName ?? null
    if (PROJECT_GIT_DIFF_DEBUG_ENABLED && isProjectGitPath(request.path)) {
      logDiffDebug('host:request', {
        requestId: request.requestId,
        path: request.path,
        surfaceName,
        authorizationSource: authorization?.source ?? null,
        wcUrl: wc.url,
        metadataSurfaceName: getHostOwnedRadiusCoreSurfaceName(wc, activeSurfaceName),
        pageSurfaceName: getRadiusCoreSurfaceNameForPageInfo(pageInfo),
        pageUrl: toStringValue(pageInfo?.url),
        pagePath: toStringValue(pageInfo?.path) || toStringValue(pageInfo?.pattern),
        arg: summarizeRadiusCoreApiValue(request.args?.[0]),
      })
    }
    if (!surfaceName || !isRadiusCoreHostApiPathAllowedForSurface(surfaceName, request.path, 'request')) {
      if (isProjectGitPath(request.path)) {
        logDiffDebug('host:request:rejected', {
          requestId: request.requestId,
          path: request.path,
          surfaceName,
          wcUrl: wc.url,
        })
      }
      postResponse(wc, {
        requestId: request.requestId,
        success: false,
        error: `Corona API path is not allowed for this surface: ${request.path}`,
        errorCode: 'MISSING_CAPABILITY',
        errorDetails: { path: request.path, surfaceName },
      })
      return
    }
    handledRequestIds.add(request.requestId)
    void invokeRadiusCoreBrowserShellPath(request.path, request.args ?? [], getRadiusCoreSurfaceScope(wc, surfaceName))
      .then((result) => {
        if (PROJECT_GIT_DIFF_DEBUG_ENABLED && isProjectGitPath(request.path)) {
          // The surface may have navigated while the request ran.
          const currentSurfaceName = getActiveRadiusCoreSurfaceName(wc)
          if (currentSurfaceName !== surfaceName) {
            logDiffDebug('host:request:stale-surface', {
              requestId: request.requestId,
              path: request.path,
              surfaceName,
              currentSurfaceName,
              wcUrl: wc.url,
            })
          }
        }
        if (PROJECT_GIT_DIFF_DEBUG_ENABLED && isProjectGitPath(request.path)) {
          logDiffDebug('host:response:success', {
            requestId: request.requestId,
            path: request.path,
            result: summarizeRadiusCoreApiValue(result),
          })
        }
        postResponse(wc, {
          requestId: request.requestId,
          success: true,
          result,
        })
      })
      .catch((error) => {
        if (PROJECT_GIT_DIFF_DEBUG_ENABLED && isProjectGitPath(request.path)) {
          const currentSurfaceName = getActiveRadiusCoreSurfaceName(wc)
          logDiffDebug('host:response:error', {
            requestId: request.requestId,
            path: request.path,
            error: errorMessage(error),
            surfaceName,
            currentSurfaceName,
          })
        }
        postResponse(wc, {
          requestId: request.requestId,
          success: false,
          error: errorMessage(error),
          errorCode: /Missing Corona capability|not allowed/u.test(errorMessage(error))
            ? 'MISSING_CAPABILITY'
            : 'REQUEST_FAILED',
        })
      })
  }

  const handleReadyRequest = () => {
    postHostApiReady(wc, hostGeneration)
  }

  const handleSubscribePayload = (payload: unknown, pageInfo?: Record<string, unknown>) => {
    const request = toSubscriptionRequest(payload)
    if (!request) return
    cleanupSubscription(request.subscriptionId)
    const authorization = getRequestSurfaceAuthorization(wc, pageInfo)
    const surfaceName = authorization?.surfaceName ?? null
    const authorizationSource = authorization?.source ?? null
    if (!surfaceName || !isRadiusCoreHostApiPathAllowedForSurface(surfaceName, request.path, 'subscription')) {
      postSubscriptionEvent(wc, {
        subscriptionId: request.subscriptionId,
        payload: {
          success: false,
          error: `Corona API subscription is not allowed for this surface: ${request.path}`,
          errorCode: 'MISSING_CAPABILITY',
        },
      })
      return
    }
    try {
      const unsubscribe = subscribeRadiusCoreBrowserShellPath(
        request.path,
        request.args ?? [],
        (eventPayload) => {
          if (
            !authorizationSource ||
            !isAuthorizedSubscriptionSurfaceCurrent(wc, surfaceName, authorizationSource)
          ) {
            cleanupSubscription(request.subscriptionId)
            return
          }
          postSubscriptionEvent(wc, {
            subscriptionId: request.subscriptionId,
            payload: eventPayload,
          })
        },
        getRadiusCoreSurfaceScope(wc, surfaceName),
        () => getRadiusCoreSurfaceScope(wc, surfaceName),
      )
      if (unsubscribe) subscriptions.set(request.subscriptionId, { surfaceName, unsubscribe })
    } catch (error) {
      postSubscriptionEvent(wc, {
        subscriptionId: request.subscriptionId,
        payload: {
          success: false,
          error: errorMessage(error),
        },
      })
    }
  }

  const handleUnsubscribePayload = (payload: unknown) => {
    const request = toUnsubscribeRequest(payload)
    if (!request) return
    cleanupSubscription(request.subscriptionId)
  }

  if (onMessage) {
    const onRequest = onMessage(RADIUS_CORE_API_REQUEST_CHANNEL, handleRequestPayload)
    if (onRequest) cleanups.push(onRequest)

    const onSubscribe = onMessage(RADIUS_CORE_API_SUBSCRIBE_CHANNEL, handleSubscribePayload)
    if (onSubscribe) cleanups.push(onSubscribe)

    const onUnsubscribe = onMessage(RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL, handleUnsubscribePayload)
    if (onUnsubscribe) cleanups.push(onUnsubscribe)

    const onReadyRequest = onMessage(RADIUS_CORE_API_READY_REQUEST_CHANNEL, handleReadyRequest)
    if (onReadyRequest) cleanups.push(onReadyRequest)
  }

  if (canObserveRawIpc && wc.addEventListener && wc.removeEventListener) {
    const onRawIpcMessage = ((event: Event) => {
      const rawEvent = event as Event & { channel?: unknown; args?: unknown }
      if (rawEvent.channel !== CONTENT_VIEW_INTERNAL_PAGE_CHANNEL) return
      const envelope = toInternalPageMessageEnvelope(rawEvent.args)
      if (!envelope) return
      if (envelope.channel === RADIUS_CORE_API_REQUEST_CHANNEL) {
        handleRequestPayload(envelope.args, envelope.page)
      } else if (envelope.channel === RADIUS_CORE_API_SUBSCRIBE_CHANNEL) {
        handleSubscribePayload(envelope.args, envelope.page)
      } else if (envelope.channel === RADIUS_CORE_API_UNSUBSCRIBE_CHANNEL) {
        handleUnsubscribePayload(envelope.args)
      } else if (envelope.channel === RADIUS_CORE_API_READY_REQUEST_CHANNEL) {
        handleReadyRequest()
      }
    }) as EventListener
    wc.addEventListener('ipc-message', onRawIpcMessage)
    cleanups.push(() => wc.removeEventListener?.('ipc-message', onRawIpcMessage))
  }

  postHostApiReady(wc, hostGeneration)

  return {
    hasPageMessageBridge: Boolean(onMessage),
    cleanup: () => {
      for (const subscription of subscriptions.values()) {
        subscription.unsubscribe()
      }
      subscriptions.clear()
      handledRequestIds.clear()
      for (const cleanup of cleanups) {
        cleanup()
      }
    },
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForRadiusCoreSurfaceHostApiBridge(
  wc: RadiusCoreSurfaceHostApiWebContents,
  isDisposed: () => boolean,
): Promise<boolean> {
  for (let attempt = 0; attempt < BRIDGE_ATTACH_ATTEMPTS; attempt += 1) {
    if (isDisposed()) return false
    if (wc.internalPages?.onMessage) return true

    try {
      await wc.internalPages?.refreshInfo?.()
    } catch {
      // Non-internal pages and older Electron builds can skip this path.
    }
    if (isDisposed()) return false

    try {
      await wc.internalPages?.whenReady?.()
    } catch {
      // Fall through and retry; the bridge can appear after navigation commits.
    }
    if (wc.internalPages?.onMessage) return true

    await delay(BRIDGE_ATTACH_RETRY_MS)
  }

  return Boolean(wc.internalPages?.onMessage)
}

function scheduleRadiusCoreInternalPageInfoRefresh(
  wc: RadiusCoreSurfaceHostApiWebContents,
  rawUrl: string | undefined,
  isDisposed: () => boolean,
  timeoutIds: Set<ReturnType<typeof setTimeout>>,
): void {
  if (!getRadiusCoreSurfaceNameForUrl(rawUrl)) return

  const refresh = () => {
    if (isDisposed()) return
    void wc.internalPages?.refreshInfo?.().catch(() => {})
  }

  refresh()
  for (const delayMs of [50, 250, 1000]) {
    const timeoutId = setTimeout(() => {
      timeoutIds.delete(timeoutId)
      refresh()
    }, delayMs)
    timeoutIds.add(timeoutId)
  }
}

export function installRadiusCoreSurfaceHostApiBridge(
  wc: RadiusCoreSurfaceHostApiWebContents,
): () => void {
  const electronPlatformApiCleanup = installElectronContentViewPlatformApiBridge(wc)
  if (electronPlatformApiCleanup) {
    // The generic Electron adapter clears observers when its document becomes
    // unready. Publish that lifetime as well as reinstallation after transfer.
    let hostGeneration = crypto.randomUUID()
    let ready: boolean | undefined
    let disposed = false
    const postReady = () => { if (!disposed) postHostApiReady(wc, hostGeneration) }
    const cleanupReady = wc.internalPages?.onMessage?.(RADIUS_CORE_API_READY_REQUEST_CHANNEL, postReady)
    const cleanupState = wc.observeState?.((state) => {
      if (disposed || typeof state.ready !== 'boolean') return
      const wasReady = ready
      ready = state.ready
      if (ready === false && wasReady !== false) hostGeneration = crypto.randomUUID()
      if (ready !== false && wasReady === false) postReady()
    })
    postReady()
    return () => {
      if (disposed) return
      disposed = true
      cleanupReady?.()
      cleanupState?.()
      surfaceScopeOverrides.delete(wc)
      electronPlatformApiCleanup()
    }
  }

  let disposed = false
  const timeoutIds = new Set<ReturnType<typeof setTimeout>>()
  let activeAttachment: RadiusCoreHostApiBridgeAttachment | null = attachRadiusCoreSurfaceHostApiBridgeHandlers(wc)
  scheduleRadiusCoreInternalPageInfoRefresh(wc, wc.url, () => disposed, timeoutIds)
  const cleanupStateObserver = wc.observeState?.((state) => {
    scheduleRadiusCoreInternalPageInfoRefresh(wc, state.url ?? wc.url, () => disposed, timeoutIds)
  }) ?? null

  void (async () => {
    if (activeAttachment?.hasPageMessageBridge) return
    await waitForRadiusCoreSurfaceHostApiBridge(wc, () => disposed)
    if (disposed || activeAttachment?.hasPageMessageBridge) return
    const nextAttachment = attachRadiusCoreSurfaceHostApiBridgeHandlers(wc)
    if (!nextAttachment) return
    activeAttachment?.cleanup()
    activeAttachment = nextAttachment
  })()

  return () => {
    disposed = true
    surfaceScopeOverrides.delete(wc)
    cleanupStateObserver?.()
    for (const timeoutId of timeoutIds) {
      clearTimeout(timeoutId)
    }
    timeoutIds.clear()
    activeAttachment?.cleanup()
  }
}
