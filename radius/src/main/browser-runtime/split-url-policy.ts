import { randomUUID } from 'node:crypto'
import type { BrowserWindowModel, BrowserTabPlacement } from '@inspector/browser-runtime'
import { browserShellMetadataWithTabExtras, browserShellTabExtrasFromMetadata } from '@shared/tabs/tab-extras'
import { withWorkspaceTabPresentation } from '@shared/tabs/workspace-tab-descriptor'
import { metadataForNativeTabCreation } from './tab-creation-policy'
import { isChatCreationUrl, chatCreationScopeKey, readChatCreationSeed, withChatCreationSeed } from '@shared/chat/chat-creation-seed'
import { readChatPageContextSeedFromUrl, withChatPageContextSeed } from '@shared/chat/chat-page-context'
import { buildRadiusCoreTerminalPopoutPageUrl, parseTerminalPopoutPageUrl, resolveInternalPageAlias } from '@shared/internal-pages/urls'
import { normalizeRuntimeSelection, readNewtabPresentationSeedFromUrl, withNewtabPresentationSeed,
  type NewtabPresentationSeed } from '@shared/internal-pages/newtab-presentation-seed'

const workspaceKeys = ['profileId', 'browsingSessionId', 'projectPath', 'projectLabel', 'workspaceKind',
  'workspaceId', 'sourceProjectPath', 'persistenceRootPath', 'worktreeStatus'] as const
export type NewtabSeedScope = { projectPath?: string | null; sourceProjectPath?: string | null }
export type NewtabSeedResolver = (scope?: NewtabSeedScope) => NewtabPresentationSeed | null
type SeedSource = NewtabPresentationSeed | NewtabSeedResolver | null

/** Application creation policy, never a client-supplied native create plan.
 * Workspace authority comes from the captured native anchor/group. An explicit
 * draft runtime and page attachment describe only the new destination. */
export function prepareWindowSplitUrl(model: BrowserWindowModel, tabId: number, rawUrl: string,
  requestedExtras: unknown, profileId: string, defaults: SeedSource,
  uniqueId: () => string = randomUUID) {
  return prepareWindowCreationUrl(model, { splitTabId: tabId, direction: 'right' }, rawUrl,
    requestedExtras, profileId, defaults, undefined, uniqueId)
}

/** Shared main-owned destination policy for grouped and split creation. A
 * trusted workspace lookup may enrich scope; IPC extras can only confirm it. */
export function prepareWindowCreationUrl(source: BrowserWindowModel | (() => BrowserWindowModel), placement: BrowserTabPlacement | undefined,
  rawUrl: string, requestedExtras: unknown, profileId: string, defaults: SeedSource,
  trustedScope?: import('@shared/tabs/tab-extras').BrowserShellTabExtras, uniqueId: () => string = randomUUID) {
  // Plain creation needs only product defaults. Read native window state only
  // for an actual anchor/group or source-page attachment, never a dummy model.
  let resolved: BrowserWindowModel | undefined
  const model = () => resolved ??= typeof source === 'function' ? source() : source
  const tabId = placement && 'splitTabId' in placement ? placement.splitTabId : undefined
  const anchor = tabId === undefined ? undefined : model().states.find(tab => tab.id === tabId)
  if (tabId !== undefined && !anchor) throw Error('The original split anchor is no longer available')
  const metadata = metadataForNativeTabCreation(model, placement, undefined)
  const scope = { ...browserShellTabExtrasFromMetadata(metadata), ...trustedScope, profileId }
  if (requestedExtras !== undefined && (!requestedExtras || typeof requestedExtras !== 'object' || Array.isArray(requestedExtras))) {
    throw Error('Invalid split creation context')
  }
  const request = (requestedExtras ?? {}) as Record<string, unknown>
  if (Object.keys(request).some(key => request[key] !== undefined && ![...workspaceKeys, 'startChatRuntime', 'startChatRuntimePinned', 'chatPageContext'].includes(key))) {
    throw Error('Unsupported split creation context')
  }
  for (const key of workspaceKeys) {
    if (request[key] !== undefined && request[key] !== scope[key]) throw Error('The split workspace context changed')
  }
  if (request.startChatRuntimePinned !== undefined && typeof request.startChatRuntimePinned !== 'boolean') throw Error('Invalid split runtime')
  const runtime = request.startChatRuntime === undefined ? undefined : normalizeRuntimeSelection(request.startChatRuntime)
  if (request.startChatRuntime !== undefined && !runtime) throw Error('Invalid split runtime')
  const creation = isChatCreationUrl(rawUrl)
  if (!creation && (runtime || request.chatPageContext !== undefined)) throw Error('Only a new chat may receive draft context')
  const pageContext = readChatPageContextSeedFromUrl(rawUrl)
  if (request.chatPageContext !== undefined && JSON.stringify(request.chatPageContext) !== JSON.stringify(pageContext)) {
    throw Error('The split page attachment does not match its destination')
  }
  const pageSource = pageContext && (anchor ?? model().states.find(tab => `tab:${tab.id}` === pageContext.page.tabId))
  if (pageContext && (!pageSource || pageContext.page.tabId !== `tab:${pageSource.id}` || pageContext.page.url !== pageSource.url)) {
    throw Error('The split page attachment no longer identifies its native source')
  }
  const extras = { ...scope, ...(runtime ? { startChatRuntime: runtime,
    ...(request.startChatRuntimePinned === true ? { startChatRuntimePinned: true } : {}) } : {}),
    ...(pageContext ? { chatPageContext: pageContext } : {}) }
  const terminal = parseTerminalPopoutPageUrl(rawUrl)
  if (terminal?.projectPath && terminal.projectPath !== scope.projectPath) throw Error('The split terminal workspace changed')
  // A clone gets a fresh terminal; an explicit transfer keeps its runtime ids
  // but must not boot with the source tab's owner id.
  let url = terminal ? buildRadiusCoreTerminalPopoutPageUrl({ ...terminal,
    ownerBrowserTabId: null,
    ...(terminal.transferTerminalTabs ? {} : { terminalInstanceId: `terminal-${uniqueId()}` }),
    projectPath: scope.projectPath ?? null, projectLabel: scope.projectLabel ?? null,
    allowHomeDirectory: !scope.projectPath,
  }) : rawUrl
  if (creation) {
    const incoming = readNewtabPresentationSeedFromUrl(url)
    if (incoming && incoming.profile.id !== profileId) throw Error('The split presentation belongs to another profile')
    if (runtime && incoming && JSON.stringify(normalizeRuntimeSelection(incoming.runtime.selection)) !== JSON.stringify(runtime)) {
      throw Error('The split runtime presentation changed')
    }
    // Labels/selections are presentation, not credentials or filesystem rights.
    // Preserve a tab-specific selection; never store it in a shared seed cache.
    const resolvedDefaults = typeof defaults === 'function' ? defaults(scope) : defaults
    const seed = runtime || incoming?.runtime.scope === 'tab' || typeof defaults !== 'function'
      ? incoming ?? resolvedDefaults : resolvedDefaults ?? incoming
    url = withNewtabPresentationSeed(url, seed && runtime ? {
      ...seed, runtime: { ...seed.runtime, selection: runtime, scope: 'tab' },
    } : seed)
    const prior = readChatCreationSeed(url)
    const scopeKey = scope.projectPath ? chatCreationScopeKey(scope.projectPath) : null
    const sameScope = prior?.project?.scopeKey === scopeKey
    url = withChatCreationSeed(withWorkspaceTabPresentation(url, extras), {
      version: 1, generation: uniqueId(), ...(runtime ? { runtimeInherited: true } : {}),
      project: scope.projectPath ? { label: scope.projectLabel || scope.projectPath.split('/').filter(Boolean).at(-1) || 'Project',
        scopeKey: chatCreationScopeKey(scope.projectPath), workspaceKind: scope.workspaceKind ?? 'project',
        ...(scope.worktreeStatus ? { status: scope.worktreeStatus } : {}) } : null,
      branch: sameScope ? prior?.branch ?? null : null,
      branchResolved: sameScope && prior?.branchResolved === true,
      defaultBrowserPrompt: prior?.defaultBrowserPrompt ?? 'unknown',
    })
    if (pageContext) url = withChatPageContextSeed(url, pageContext)
  }
  return { url: resolveInternalPageAlias(url), metadata: browserShellMetadataWithTabExtras(metadata, extras, false),
    // Transfer documents are staged inertly until native assigns the new id.
    // This prevents the old owner from receiving ready/attach callbacks.
    ...(terminal?.transferTerminalTabs ? { transferUrl: (id: number) => {
      const destination = parseTerminalPopoutPageUrl(url)
      if (!destination) throw Error('The terminal destination is invalid')
      return resolveInternalPageAlias(buildRadiusCoreTerminalPopoutPageUrl({ ...destination, ownerBrowserTabId: id }))
    } } : {}) }
}
