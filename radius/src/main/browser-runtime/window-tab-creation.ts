import { electronWindowDriver, type NativeSessionWindow, type WindowSessionPolicy } from './electron-window-driver'
import { prepareWindowCreationUrl } from './split-url-policy'
import { browserShellMetadataWithTabExtras, browserShellTabExtrasFromMetadata } from '@shared/tabs/tab-extras'
import { isValidAddressBarUrl, normalizeAddressBarInput } from '@shared/navigation/omnibox/url'
import type { BrowserShellChatConversationIndexEntry } from '@shared/chat/history-contracts'
import { newtabPresentationSeedWithRuntimePatch, tabScopedNewtabPresentationSeed } from '@shared/internal-pages/newtab-presentation-policy'
import { readNewtabPresentationSeedFromUrl, withNewtabPresentationSeed } from '@shared/internal-pages/newtab-presentation-seed'
import { parseChatPageUrl, withInitialChatComposerFocus } from '@shared/chat/chat-url'
import { isChatComposerSurfaceUrl } from '@shared/tabs/chat-composer-surface'
import type { NewtabSeedResolver } from './split-url-policy'
import { workspaceTabExtras, type WorkspaceTabDescriptor } from '@shared/tabs/workspace-tab-descriptor'
import { requestedWorkspace } from './window-workspace-attachment'
import { jsonValueSignature } from '@shared/state/json-value-signature'
import { parseTerminalPopoutPageUrl, parseProjectGitDiffPageUrl } from '@shared/internal-pages/urls'

export type CreatedTabFocus = 'address' | 'chat-composer' | 'page' | 'preserve'
export interface WindowTabCreationPort {
  window: NativeSessionWindow
  policy: WindowSessionPolicy
  authorize(): () => boolean
  profileId(): string
  seed: NewtabSeedResolver
  conversation?(id: string, profileId: string): Promise<BrowserShellChatConversationIndexEntry | null>
  promoteWarm?(url: string): number | null
  workspace?(request: WorkspaceTabDescriptor): Promise<WorkspaceTabDescriptor>
  focus(tabId: number, mode: CreatedTabFocus): Promise<void>
  report?(error: unknown): void
}

/** User tab creation is application policy over a single native operation.
 * Profiles, surface identity and focus do not come from a renderer manager. */
export class WindowTabCreationService {
  private disposed = false
  constructor(private readonly port: WindowTabCreationPort) {}
  dispose(): void { this.disposed = true }

  async execute(command: string, argument: unknown) {
    if (command !== 'open' || !argument || typeof argument !== 'object' || Array.isArray(argument)) throw Error('Invalid tab creation command')
    const value = argument as Record<string, unknown>
    if (Object.keys(value).some(key => !['url', 'active', 'afterTabId', 'focus', 'expectedRevision', 'workspace', 'tabExtras'].includes(key))
      || value.url !== undefined && (typeof value.url !== 'string' || value.url.length > 2 ** 20)
      || value.active !== undefined && typeof value.active !== 'boolean'
      || value.afterTabId !== undefined && (!Number.isSafeInteger(value.afterTabId) || Number(value.afterTabId) <= 0)
      || value.focus !== undefined && (typeof value.focus !== 'string' || !['address', 'chat-composer', 'page', 'preserve'].includes(value.focus))) {
      throw Error('Invalid tab creation command')
    }
    const authorized = this.port.authorize(), profile = this.port.profileId()
    const current = () => !this.disposed && !this.port.window.isDestroyed() && authorized() && this.port.profileId() === profile
    if (!current()) throw Error('Tab creation is not authorized')
    const raw = (value.url as string | undefined)?.trim() ?? ''
    const url = raw ? normalizeAddressBarInput(raw, isValidAddressBarUrl) : this.port.policy.newTabOptions().url
    if (typeof url !== 'string' || !url) throw Error('Invalid tab creation URL')
    const destinationPath = parseTerminalPopoutPageUrl(url)?.projectPath ?? parseProjectGitDiffPageUrl(url)?.projectPath
    // Read the saved model before capturing the native anchor. Only the
    // presentation travels to the tab, never journal or workspace data.
    const chatId = parseChatPageUrl(url)
    const entry = chatId && this.port.conversation && !readNewtabPresentationSeedFromUrl(url)
      ? await this.port.conversation(chatId, profile).catch(error => {
          this.port.report?.(error)
          return null
        })
      : null
    if (!current()) throw Error('Tab creation is no longer authorized')
    const before = this.port.window.getBrowserTabModelSnapshot()
    if (value.expectedRevision !== undefined && (!Number.isSafeInteger(value.expectedRevision) || value.expectedRevision !== before.revision)) {
      throw Error('The tab creation command is stale')
    }
    if (value.afterTabId !== undefined && !before.ids.includes(value.afterTabId as number)) throw Error('The tab creation anchor is no longer owned')
    const anchorSignature = jsonValueSignature(before.states.find(tab => tab.id === value.afterTabId))
    const request = value.workspace !== undefined ? requestedWorkspace(value.workspace)
      : destinationPath ? requestedWorkspace({ rootPath: destinationPath, label: '' }) : undefined
    if (destinationPath && request?.rootPath !== destinationPath) throw Error('The creation destination workspace changed')
    const resolveWorkspace = this.port.workspace
    if (request && !resolveWorkspace) throw Error('Workspace creation is unavailable')
    const workspace = request && resolveWorkspace ? await resolveWorkspace(request) : undefined
    if (!current()) throw Error('Tab creation is no longer authorized')
    // Only workspace resolution yields before this point. Reuse the command's
    // native snapshot otherwise; a second serialization cannot make it fresher.
    const model = request ? this.port.window.getBrowserTabModelSnapshot() : before
    if (value.expectedRevision !== undefined && (!Number.isSafeInteger(value.expectedRevision) || value.expectedRevision !== model.revision)) {
      throw Error('The tab creation command is stale')
    }
    if (value.afterTabId !== undefined && !model.ids.includes(value.afterTabId as number)) throw Error('The tab creation anchor is no longer owned')
    if (request && value.afterTabId !== undefined && anchorSignature
      !== jsonValueSignature(model.states.find(tab => tab.id === value.afterTabId))) throw Error('The original creation anchor changed')
    if (workspace && (workspace.rootPath !== request?.rootPath || workspace.worktreeStatus === 'deleting')) throw Error('The requested workspace is no longer available')
    const placement = value.afterTabId === undefined ? undefined : { afterTabId: value.afterTabId as number }
    const mode = (value.focus as CreatedTabFocus | undefined) ?? (!raw ? 'address' : isChatComposerSurfaceUrl(url) ? 'chat-composer' : 'page')
    const prepared = prepareWindowCreationUrl(model, placement, url, value.tabExtras, profile, this.port.seed,
      workspace ? workspaceTabExtras(workspace) : undefined)
    if (prepared.transferUrl) throw Error('Terminal transfers require the scoped terminal creation command')
    let destination = mode === 'chat-composer' ? withInitialChatComposerFocus(prepared.url) : prepared.url
    if (entry?.runtime?.status === 'conversation-scoped' && parseChatPageUrl(destination) === entry.conversationId) {
      const defaults = this.port.seed()
      if (defaults?.profile.id === profile) {
        const { runtime } = newtabPresentationSeedWithRuntimePatch(defaults, entry.runtime.selection)
        destination = withNewtabPresentationSeed(destination, tabScopedNewtabPresentationSeed(defaults, runtime.selection))
      }
    }
    const options = this.port.policy.newTabOptions(destination, placement)
    const driver = electronWindowDriver(this.port.window, { ...this.port.policy, newTabOptions: () => ({ ...options,
      metadata: browserShellMetadataWithTabExtras(options.metadata, browserShellTabExtrasFromMetadata(prepared.metadata), false),
    }) })
    if (!current()) throw Error('Tab creation is no longer authorized')
    const warmId = value.active !== false && !placement && !workspace && value.tabExtras === undefined
      ? this.port.promoteWarm?.(url) : null
    const receipt = warmId ? { tabId: warmId } : await driver.execute({ type: 'open', active: value.active !== false,
      ...(placement ? { placement, expectedRevision: model.revision } : {}) }) as { tabId: number }
    if (value.active !== false && current() && this.port.window.getBrowserTab(receipt.tabId)?.focused === true) {
      try { await this.port.focus(receipt.tabId, mode) }
      catch (error) {
        this.port.report?.(error)
        return { ...receipt, focusWarning: String(error) }
      }
    }
    return receipt
  }
}
