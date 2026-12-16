import type { ToolKind, ToolProtocol } from './types'

export const RADIUS_EXTENSION_PROTOCOL = 'radius.extension' as const
export const RADIUS_EXTENSION_API_VERSION = 1 as const

export type RadiusExtensionProtocol = typeof RADIUS_EXTENSION_PROTOCOL
export type RadiusExtensionApiVersion = typeof RADIUS_EXTENSION_API_VERSION

export type RadiusMaybePromise<T> = T | Promise<T>

export interface RadiusDisposable {
  dispose(): void
}

export type RadiusExtensionPermission =
  | 'agent.runtime'
  | 'agent.tools'
  | 'agent.context'
  | 'agent.providers'
  | 'agent.compaction'
  | 'filesystem.read'
  | 'filesystem.write'
  | 'shell'
  | 'shell.run'
  | 'shell.approve'
  | 'network'
  | 'network.request'
  | 'browser.tabs.read'
  | 'browser.tabs.write'
  | 'browser.page.read'
  | 'browser.page.write'
  | 'browser.page.inject'
  | 'browser.navigation'
  | 'git'
  | 'mcp'
  | 'secrets'
  | 'ui.renderers'
  | 'ui.panels'
  | 'ui.commands'
  | (string & {})

export type RadiusExtensionTrustLevel = 'builtin' | 'workspace' | 'user' | 'marketplace'

export const RADIUS_PERMISSION_IMPLICATIONS: Partial<
  Record<RadiusExtensionPermission, readonly RadiusExtensionPermission[]>
> = {
  shell: ['shell.run', 'shell.approve'],
  network: ['network.request'],
  'browser.page.write': ['browser.page.inject', 'browser.navigation'],
}

export interface RadiusExtensionEntrypoint {
  path: string
  exportName?: string
}

export type RadiusRendererSlot =
  | 'assistant'
  | 'reasoning'
  | 'interleaved'
  | 'tool'
  | 'system'
  | 'error'
  | 'log'
  | `tool.kind.${ToolKind}`
  | `tool.protocol.${ToolProtocol}`
  | `tool.name.${string}`

export interface RadiusUiRendererContributionManifest {
  slot: RadiusRendererSlot
  entry?: RadiusExtensionEntrypoint
  priority?: number
  permissions?: RadiusExtensionPermission[]
}

export interface RadiusUiPanelContribution {
  id: string
  title: string
  entry: RadiusExtensionEntrypoint
  placement?: 'right-sidebar' | 'bottom-drawer' | 'modal' | 'tab'
  permissions?: RadiusExtensionPermission[]
}

export interface RadiusUiCommandContribution {
  id: string
  title: string
  entry?: RadiusExtensionEntrypoint
  source?: 'command-palette' | 'composer' | 'context-menu'
  shortcut?: string
  permissions?: RadiusExtensionPermission[]
}

export interface RadiusUiExtensionContribution {
  renderers?: RadiusUiRendererContributionManifest[]
  panels?: RadiusUiPanelContribution[]
  commands?: RadiusUiCommandContribution[]
}

export interface RadiusExtensionManifest {
  protocol: RadiusExtensionProtocol
  apiVersion: RadiusExtensionApiVersion
  id: string
  name: string
  version?: string
  description?: string
  publisher?: string
  trustLevel?: RadiusExtensionTrustLevel
  permissions: RadiusExtensionPermission[]
  ui?: RadiusUiExtensionContribution
  metadata?: Record<string, unknown>
}

export type RadiusExtensionManifestInput =
  Omit<RadiusExtensionManifest, 'protocol' | 'apiVersion' | 'permissions'> &
  Partial<Pick<RadiusExtensionManifest, 'protocol' | 'apiVersion' | 'permissions'>>

export function defineRadiusExtensionManifest<T extends RadiusExtensionManifestInput>(
  extension: T,
): T & RadiusExtensionManifest {
  const manifest = {
    ...extension,
    protocol: extension.protocol ?? RADIUS_EXTENSION_PROTOCOL,
    apiVersion: extension.apiVersion ?? RADIUS_EXTENSION_API_VERSION,
    permissions: extension.permissions ?? [],
  } as T & RadiusExtensionManifest

  assertRadiusExtensionManifest(manifest)
  return manifest
}

export function assertRadiusExtensionManifest(manifest: RadiusExtensionManifest): void {
  if (manifest.protocol !== RADIUS_EXTENSION_PROTOCOL) {
    throw new Error(`Unsupported Radius extension protocol: ${String(manifest.protocol)}`)
  }
  if (manifest.apiVersion !== RADIUS_EXTENSION_API_VERSION) {
    throw new Error(`Unsupported Radius extension apiVersion: ${String(manifest.apiVersion)}`)
  }
  if (!manifest.id.trim()) {
    throw new Error('Radius extension id is required')
  }
  if (!manifest.name.trim()) {
    throw new Error('Radius extension name is required')
  }
}

export function getRadiusExtensionDeclaredPermissions(
  manifest: RadiusExtensionManifest,
): RadiusExtensionPermission[] {
  const permissions = new Set<RadiusExtensionPermission>(manifest.permissions)

  for (const renderer of manifest.ui?.renderers ?? []) {
    permissions.add('ui.renderers')
    for (const permission of renderer.permissions ?? []) {
      permissions.add(permission)
    }
  }

  for (const panel of manifest.ui?.panels ?? []) {
    permissions.add('ui.panels')
    for (const permission of panel.permissions ?? []) {
      permissions.add(permission)
    }
  }

  for (const command of manifest.ui?.commands ?? []) {
    permissions.add('ui.commands')
    for (const permission of command.permissions ?? []) {
      permissions.add(permission)
    }
  }

  return Array.from(permissions)
}

export function getRadiusExtensionEffectivePermissions(
  manifest: RadiusExtensionManifest,
): RadiusExtensionPermission[] {
  const permissions = new Set<RadiusExtensionPermission>()
  const visit = (permission: RadiusExtensionPermission) => {
    if (permissions.has(permission)) return
    permissions.add(permission)
    for (const implied of RADIUS_PERMISSION_IMPLICATIONS[permission] ?? []) {
      visit(implied)
    }
  }

  for (const permission of getRadiusExtensionDeclaredPermissions(manifest)) {
    visit(permission)
  }

  return Array.from(permissions)
}

export function hasRadiusExtensionPermission(
  manifest: RadiusExtensionManifest,
  permission: RadiusExtensionPermission,
): boolean {
  return getRadiusExtensionEffectivePermissions(manifest).includes(permission)
}

export function assertRadiusExtensionPermission(
  manifest: RadiusExtensionManifest,
  permission: RadiusExtensionPermission,
): void {
  if (hasRadiusExtensionPermission(manifest, permission)) return
  throw new Error(`Radius extension ${manifest.id} has not declared permission: ${permission}`)
}

export interface RadiusExtensionLogger {
  debug(message: string, metadata?: Record<string, unknown>): void
  info(message: string, metadata?: Record<string, unknown>): void
  warn(message: string, metadata?: Record<string, unknown>): void
  error(message: string, metadata?: Record<string, unknown>): void
}

export interface RadiusExtensionStorageArea {
  get<T = unknown>(key: string): Promise<T | undefined>
  set<T = unknown>(key: string, value: T): Promise<void>
  delete(key: string): Promise<void>
  clear(): Promise<void>
  list(prefix?: string): Promise<string[]>
}

export interface RadiusExtensionSecretsApi {
  get(key: string): Promise<string | undefined>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

export interface RadiusBrowserTab {
  id: string
  windowId?: string
  url?: string
  title?: string
  active: boolean
  pinned?: boolean
  incognito?: boolean
}

export interface RadiusBrowserTabQuery {
  active?: boolean
  currentWindow?: boolean
  url?: string
  windowId?: string
}

export interface RadiusBrowserTabCreateInput {
  url: string
  active?: boolean
  pinned?: boolean
  windowId?: string
}

export interface RadiusBrowserTabUpdateInput {
  url?: string
  active?: boolean
  pinned?: boolean
}

export interface RadiusBrowserTabsApi {
  query(query?: RadiusBrowserTabQuery): Promise<RadiusBrowserTab[]>
  get(tabId: string): Promise<RadiusBrowserTab>
  create(input: RadiusBrowserTabCreateInput): Promise<RadiusBrowserTab>
  update(tabId: string, input: RadiusBrowserTabUpdateInput): Promise<RadiusBrowserTab>
  close(tabId: string): Promise<void>
  onCreated(listener: (tab: RadiusBrowserTab) => void): RadiusDisposable
  onUpdated(listener: (tab: RadiusBrowserTab) => void): RadiusDisposable
  onActivated(listener: (tab: RadiusBrowserTab) => void): RadiusDisposable
  onClosed(listener: (tabId: string) => void): RadiusDisposable
}

export interface RadiusBrowserScreenshot {
  data: string
  mimeType: 'image/png' | 'image/jpeg' | string
}

export interface RadiusBrowserPageApi {
  readText(tabId?: string): Promise<string>
  readMarkdown(tabId?: string): Promise<string>
  getSelection(tabId?: string): Promise<string>
  captureScreenshot(tabId?: string): Promise<RadiusBrowserScreenshot>
  writeText(input: { tabId?: string; selector?: string; text: string }): Promise<void>
  click(input: { tabId?: string; selector: string }): Promise<void>
  navigate(input: { tabId?: string; url: string }): Promise<void>
  injectScript(input: { tabId?: string; code: string }): Promise<unknown>
}

export interface RadiusBrowserApi {
  tabs: RadiusBrowserTabsApi
  page: RadiusBrowserPageApi
}

export interface RadiusAgentContextItem {
  id?: string
  title?: string
  content: string
  mimeType?: string
  priority?: number
  metadata?: Record<string, unknown>
}

export interface RadiusAgentContextProvider {
  id: string
  title: string
  provideContext(input: { prompt: string; tabId?: string }): RadiusMaybePromise<RadiusAgentContextItem[]>
}

export interface RadiusAgentToolCall<Input = unknown> {
  callId: string
  input: Input
  abortSignal?: AbortSignal
}

export interface RadiusAgentToolDefinition<Input = unknown, Output = unknown> {
  id: string
  title: string
  description?: string
  inputSchema?: unknown
  permissions?: RadiusExtensionPermission[]
  run(call: RadiusAgentToolCall<Input>): RadiusMaybePromise<Output>
}

export interface RadiusAgentApi {
  addContext(item: RadiusAgentContextItem): Promise<void>
  registerContextProvider(provider: RadiusAgentContextProvider): RadiusDisposable
  registerTool<Input = unknown, Output = unknown>(
    tool: RadiusAgentToolDefinition<Input, Output>,
  ): RadiusDisposable
}

export interface RadiusShellRunInput {
  command: string
  cwd?: string
  env?: Record<string, string>
  requiresApproval?: boolean
}

export interface RadiusShellRunResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface RadiusShellApi {
  run(input: RadiusShellRunInput): Promise<RadiusShellRunResult>
}

export interface RadiusNetworkRequestInput {
  url: string
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | string
  headers?: Record<string, string>
  body?: string
}

export interface RadiusNetworkResponse {
  status: number
  headers: Record<string, string>
  body: string
}

export interface RadiusNetworkApi {
  request(input: RadiusNetworkRequestInput): Promise<RadiusNetworkResponse>
}

export interface RadiusUiRendererApi {
  register(contribution: RadiusUiRendererContributionManifest): RadiusDisposable
}

export interface RadiusUiPanelsApi {
  register(contribution: RadiusUiPanelContribution): RadiusDisposable
  open(panelId: string, input?: unknown): Promise<void>
}

export interface RadiusUiCommandHandler {
  (input?: unknown): RadiusMaybePromise<unknown>
}

export interface RadiusUiCommandRuntimeContribution extends RadiusUiCommandContribution {
  handler: RadiusUiCommandHandler
}

export interface RadiusUiCommandsApi {
  register(contribution: RadiusUiCommandRuntimeContribution): RadiusDisposable
  execute(commandId: string, input?: unknown): Promise<unknown>
}

export interface RadiusUiApi {
  renderers: RadiusUiRendererApi
  panels: RadiusUiPanelsApi
  commands: RadiusUiCommandsApi
}

export interface RadiusExtensionHostApi {
  browser: RadiusBrowserApi
  agent: RadiusAgentApi
  shell: RadiusShellApi
  network: RadiusNetworkApi
  ui: RadiusUiApi
  storage: RadiusExtensionStorageArea
  secrets: RadiusExtensionSecretsApi
  logger: RadiusExtensionLogger
}

export interface RadiusExtensionActivateContext extends RadiusExtensionHostApi {
  manifest: RadiusExtensionManifest
  permissions: RadiusExtensionPermission[]
}

export interface RadiusExtensionModule {
  manifest: RadiusExtensionManifest
  activate?(
    context: RadiusExtensionActivateContext,
  ): RadiusMaybePromise<void | RadiusDisposable | RadiusDisposable[]>
  deactivate?(): RadiusMaybePromise<void>
}
