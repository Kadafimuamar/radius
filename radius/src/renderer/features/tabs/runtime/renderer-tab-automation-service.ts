import type { BrowserShellTabExtras } from '../state/tab-extras-store'
import { isMainOwnedWindow, selectMainWindowTab } from '@renderer/browser-runtime/window-session'
import { mainAutomationCommands } from '@renderer/browser-runtime/automation-commands'
import type {
  RadiusAutomationErrorCode,
  RadiusAutomationEventInput,
  RadiusAutomationRendererRequest,
  RadiusAutomationRendererResponse,
} from '@sandbox-technologies/radius-cli/protocol'
import { RendererAppHost } from './renderer-app-host'
import {
  TabAutomationAdapter,
  type AutomationChatSendRequest,
  type AutomationChatSendResult,
  type AutomationProjectChatOpenRequest,
  type AutomationSpaceMove,
} from '../automation/tab-automation-adapter'
import type { TabManager, WebContentsHandle } from './tab-manager'
import type {
  TabWorkspaceModel,
  WorkspaceSnapshot,
} from '../workspace/tab-workspace-model'

export interface RendererTabAutomationBinding {
  moveToSpace?: AutomationSpaceMove
  manager: TabManager
  navigate: (tab: WebContentsHandle, url: string) => Promise<void>
  openTab: (
    url: string,
    options: { active: boolean; expectedRevision?: number; group?: number; tabExtras?: BrowserShellTabExtras },
  ) => Promise<number | null>
  workspaceModel: TabWorkspaceModel
}

interface RendererTabAutomationTransport {
  onRequest: (callback: (request: RadiusAutomationRendererRequest) => void) => () => void
  publish: (event: RadiusAutomationEventInput) => void
  respond: (response: RadiusAutomationRendererResponse) => void
}

interface RendererTabAutomationAdapter {
  execute: (command: RadiusAutomationRendererRequest['command']) => Promise<unknown>
  serializePublishedSnapshot: (snapshot: WorkspaceSnapshot) => Record<string, unknown>
}

interface RendererTabAutomationServiceDependencies {
  createAdapter?: (
    binding: RendererTabAutomationAdapterBinding,
  ) => RendererTabAutomationAdapter
  getTransport?: () => RendererTabAutomationTransport | null
  now?: () => string
  /** Opens a new chat tab in a project's group (`tab open radius://chat/ --project-path`). */
  openProjectChat?: (
    request: AutomationProjectChatOpenRequest,
    binding: RendererTabAutomationBinding,
  ) => Promise<number | null>
  /** Starts a chat turn through the window's chat services. */
  sendChat?: (
    request: AutomationChatSendRequest,
    openTab: RendererTabAutomationBinding['openTab'],
  ) => Promise<AutomationChatSendResult>
}

type RendererTabAutomationAdapterBinding = RendererTabAutomationBinding & {
  openProjectChat: (request: AutomationProjectChatOpenRequest) => Promise<number | null>
  sendChat: (request: AutomationChatSendRequest) => Promise<AutomationChatSendResult>
}

async function openProjectChatThroughWindowServices(
  request: AutomationProjectChatOpenRequest,
  binding: RendererTabAutomationBinding,
): Promise<number | null> {
  const [
    { openAutomationProjectChat },
    { rendererProjectCommandService },
    { workspaceTabDescriptorForProjectPath, workspaceTabExtras },
    { browserShellMetadataWithTabExtras, browserShellTabExtrasFromMetadata },
  ] = await Promise.all([
    import('../automation/renderer-chat-automation'),
    import('./renderer-project-command-service'),
    import('../lib/workspace-tab-descriptor'),
    import('../state/tab-extras-store'),
  ])
  const { workspaceModel } = binding
  return await openAutomationProjectChat(request, {
    activateTab: (tabId) => {
      if (isMainOwnedWindow()) return selectMainWindowTab({ kind: 'tab', tabId })
      return void workspaceModel.activateTab(tabId, { cause: { source: 'radius', label: 'automation.tab.open-project-chat' } })
    },
    attachProject: (tabId, projectPath, label, options) => (
      rendererProjectCommandService.attachProjectToBrowserTabAndGroup(tabId, projectPath, label, options)
    ),
    groups: () => workspaceModel.getLatest().groups,
    nativeGroupId: (groupId) => {
      const group = workspaceModel.resolveNewTabGroupDestination(groupId)?.group
      return typeof group === 'object' && group !== null && typeof group.groupId === 'number' ? group.groupId : null
    },
    openTab: (url, options) => binding.openTab(url, options),
    projectTabExtras: (projectPath) => workspaceTabExtras(workspaceTabDescriptorForProjectPath(projectPath)),
    splitWithNewTab: (anchorTabId, url, options) => {
      if (isMainOwnedWindow()) return mainAutomationCommands.openSplit({ tabId: anchorTabId, url,
        direction: options.direction ?? 'right', activeTab: options.activeTab, expectedRevision: options.expectedRevision,
        expectedLayoutRevision: workspaceModel.getLatest().nativeLayoutRevision,
        ...(options.size === undefined ? {} : { size: options.size }),
        tabExtras: browserShellTabExtrasFromMetadata(options.metadata) ?? undefined,
      })
      return workspaceModel.splitWithNewTab(anchorTabId, url, { ...options,
        cause: { source: 'radius', label: 'automation.tab.open-project-chat-split' },
      })?.tabId ?? null
    },
    tabMetadata: (projectPath, groupId) => browserShellMetadataWithTabExtras(
      undefined,
      workspaceTabExtras(workspaceTabDescriptorForProjectPath(projectPath)),
      false,
      groupId,
    ),
  })
}

async function sendChatThroughWindowServices(
  request: AutomationChatSendRequest,
  openTab: RendererTabAutomationBinding['openTab'],
): Promise<AutomationChatSendResult> {
  const { sendAutomationChat, windowChatAutomationServices } = await import('../automation/renderer-chat-automation')
  return await sendAutomationChat(request, await windowChatAutomationServices(openTab))
}

function defaultTransport(): RendererTabAutomationTransport | null {
  return typeof window === 'undefined'
    ? null
    : window.browserShell?.automation ?? null
}

/**
 * Window-lifetime owner for Radius CLI automation.
 *
 * The service only serializes commands and authoritative workspace snapshots.
 * Electron/TabWorkspaceModel continue to own committed browser state, and the
 * service does not require a React subscription or render lifecycle.
 */
export class RendererTabAutomationService {
  private owner: object | null = null
  private binding: RendererTabAutomationBinding | null = null
  private manager: TabManager | null = null
  private workspaceModel: TabWorkspaceModel | null = null
  private transport: RendererTabAutomationTransport | null = null
  private adapter: RendererTabAutomationAdapter | null = null
  private appHost: RendererAppHost | null = null
  private unsubscribeRequests: (() => void) | null = null
  private unsubscribeWorkspace: (() => void) | null = null
  private generation = 0
  private commandQueue = Promise.resolve()

  private readonly createAdapter: (
    binding: RendererTabAutomationAdapterBinding,
  ) => RendererTabAutomationAdapter
  private readonly getTransport: () => RendererTabAutomationTransport | null
  private readonly now: () => string
  private readonly openProjectChat: NonNullable<RendererTabAutomationServiceDependencies['openProjectChat']>
  private readonly sendChat: NonNullable<RendererTabAutomationServiceDependencies['sendChat']>

  constructor(dependencies: RendererTabAutomationServiceDependencies = {}) {
    this.createAdapter = dependencies.createAdapter ?? ((binding) => (
      new TabAutomationAdapter({ ...binding, mainOwned: isMainOwnedWindow, mainCommands: mainAutomationCommands })
    ))
    this.getTransport = dependencies.getTransport ?? defaultTransport
    this.now = dependencies.now ?? (() => new Date().toISOString())
    this.openProjectChat = dependencies.openProjectChat ?? openProjectChatThroughWindowServices
    this.sendChat = dependencies.sendChat ?? sendChatThroughWindowServices
  }

  bind(owner: object, binding: RendererTabAutomationBinding): void {
    const transport = this.getTransport()
    if (
      this.owner === owner
      && this.manager === binding.manager
      && this.workspaceModel === binding.workspaceModel
      && this.transport === transport
      && this.adapter !== null
    ) {
      this.binding = binding
      return
    }

    this.clearSubscriptions()
    this.generation += 1
    const generation = this.generation
    this.owner = owner
    this.binding = binding
    this.manager = binding.manager
    this.workspaceModel = binding.workspaceModel
    this.transport = transport
    this.appHost = transport ? new RendererAppHost({ manager: binding.manager }) : null
    this.adapter = transport ? this.createAdapter({
      manager: binding.manager,
      workspaceModel: binding.workspaceModel,
      navigate: async (tab, url) => {
        const current = this.currentBinding(owner, generation)
        if (!current) return
        await current.navigate(tab, url)
      },
      openTab: (url, options) => (
        this.currentBinding(owner, generation)?.openTab(url, options)
        ?? Promise.resolve(null)
      ),
      openProjectChat: async (request) => {
        const current = this.currentBinding(owner, generation)
        return current ? await this.openProjectChat(request, current) : null
      },
      moveToSpace: async (target, spaceId, expectedRevision) => {
        const current = this.currentBinding(owner, generation)
        if (!current?.moveToSpace) throw new Error('Space transfers are unavailable')
        await current.moveToSpace(target, spaceId, expectedRevision)
      },
      sendChat: (request) => this.sendChat(request, (url, options) => (
        this.currentBinding(owner, generation)?.openTab(url, options)
        ?? Promise.resolve(null)
      )),
    }) : null
    this.commandQueue = Promise.resolve()

    if (!transport || !this.adapter || !this.appHost) return
    const adapter = this.adapter
    const appHost = this.appHost
    this.unsubscribeRequests = transport.onRequest((request) => {
      this.commandQueue = this.commandQueue.then(async () => {
        if (!this.isCurrent(owner, generation, transport, adapter)) return
        try {
          // The main automation server rejects external apps/host.* commands. Only its
          // internal AppHostPorts callback may deliver this private resource here.
          const value = request.command.resource === 'apps'
            ? await appHost.execute(request.command, request.windowId)
            : await adapter.execute(request.command)
          if (!this.isCurrent(owner, generation, transport, adapter)) return
          transport.respond({ requestId: request.requestId, value })
        } catch (error) {
          if (!this.isCurrent(owner, generation, transport, adapter)) return
          const candidate = error as {
            code?: RadiusAutomationErrorCode
            details?: Record<string, unknown>
            message?: string
          }
          transport.respond({
            requestId: request.requestId,
            error: {
              code: candidate.code ?? 'COMMAND_CONFLICT',
              message: candidate.message ?? String(error),
              ...(candidate.details ? { details: candidate.details } : {}),
            },
          })
        }
      })
    })
    this.unsubscribeWorkspace = binding.workspaceModel.subscribe((snapshot) => {
      if (!this.isCurrent(owner, generation, transport, adapter)) return
      this.publish(transport, adapter, 'workspace.changed', snapshot)
    })
    this.publish(
      transport,
      adapter,
      'window.ready',
      binding.workspaceModel.getSnapshot(),
    )
  }

  release(owner: object): boolean {
    if (this.owner !== owner) return false
    this.generation += 1
    this.clearSubscriptions()
    this.owner = null
    this.binding = null
    this.manager = null
    this.workspaceModel = null
    this.transport = null
    this.adapter = null
    this.commandQueue = Promise.resolve()
    return true
  }

  private currentBinding(
    owner: object,
    generation: number,
  ): RendererTabAutomationBinding | null {
    return this.owner === owner && this.generation === generation
      ? this.binding
      : null
  }

  private isCurrent(
    owner: object,
    generation: number,
    transport: RendererTabAutomationTransport,
    adapter: RendererTabAutomationAdapter,
  ): boolean {
    return this.owner === owner
      && this.generation === generation
      && this.transport === transport
      && this.adapter === adapter
  }

  private publish(
    transport: RendererTabAutomationTransport,
    adapter: RendererTabAutomationAdapter,
    event: 'window.ready' | 'workspace.changed',
    snapshot: WorkspaceSnapshot,
  ): void {
    transport.publish({
      event,
      payload: adapter.serializePublishedSnapshot(snapshot),
      timestamp: this.now(),
    })
  }

  private clearSubscriptions(): void {
    this.appHost?.dispose()
    this.appHost = null
    this.unsubscribeRequests?.()
    this.unsubscribeWorkspace?.()
    this.unsubscribeRequests = null
    this.unsubscribeWorkspace = null
  }
}

export const rendererTabAutomationService = new RendererTabAutomationService()
