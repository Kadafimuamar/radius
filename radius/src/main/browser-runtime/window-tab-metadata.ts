import type { BrowserTabObservation } from '@inspector/browser-runtime'
import { metadataWithTabTitleOverride, normalizeTabTitleOverride, tabTitleOverrideFromMetadata } from '@shared/tabs/tab-title-override-metadata'
import { browserShellMetadataWithTabExtras, browserShellTabExtrasFromMetadata, persistedTabExtras } from '@shared/tabs/tab-extras'
import { chatRestoreMetadataFromNativeMetadata, normalizePersistedTabChatRestoreMetadata, tabMetadataWithChatRestore } from '@shared/tabs/chat-restore-metadata'
import { jsonValueSignature } from '@shared/state/json-value-signature'

export interface WindowTabMetadataContext {
  revision: number
  tab: BrowserTabObservation
  groupMetadataJson: string
}

interface NativeTabMetadataContextWindow {
  getBrowserTabContext(tabId: number): WindowTabMetadataContext | null
}

function hasNativeTabMetadataContext(window: object): window is NativeTabMetadataContextWindow {
  return 'getBrowserTabContext' in window && typeof window.getBrowserTabContext === 'function'
}

export function requireNativeTabMetadataContextWindow<T extends object>(window: T): T & NativeTabMetadataContextWindow {
  if (!hasNativeTabMetadataContext(window)) {
    throw Error('The Electron fork must provide BrowserWindow.getBrowserTabContext()')
  }
  return window
}

export interface WindowTabMetadataPort {
  read(tabId: number): WindowTabMetadataContext | null
  authorize(): () => boolean
  profileId?(): string
  transaction(plan: { expectedRevision: number; operations: Record<string, unknown>[] }): { success: boolean; error: string }
}

/** Radius annotations are application policy. Always patch the current native
 * metadata, never a renderer holder cache or caller-supplied replacement. */
export class WindowTabMetadataService {
  private disposed = false
  constructor(private readonly port: WindowTabMetadataPort) {}
  dispose(): void { this.disposed = true }
  execute(command: string, argument: unknown) {
    if (this.disposed || !this.port.authorize()()) throw Error('Tab metadata is not authorized')
    if (!['set-title', 'sync-context'].includes(command) || !argument || typeof argument !== 'object' || Array.isArray(argument)) throw Error('Invalid tab metadata command')
    const value = argument as Record<string, unknown>
    const allowed = command === 'set-title' ? ['tabId', 'title', 'expectedRevision']
      : ['tabId', 'baseExtras', 'extras', 'baseChat', 'chat', 'expectedRevision']
    if (Object.keys(value).some(key => !allowed.includes(key))
      || !Number.isSafeInteger(value.tabId) || Number(value.tabId) <= 0) throw Error('Invalid tab metadata command')
    const context = this.port.read(Number(value.tabId))
    if (!context || context.tab.id !== value.tabId) throw Error('The tab is no longer owned')
    const { tab, revision } = context
    if (value.expectedRevision !== undefined && (!Number.isSafeInteger(value.expectedRevision) || value.expectedRevision !== revision)) throw Error('The tab metadata command is stale')
    if (command === 'sync-context') return this.syncContext(value, context)
    if (value.title !== null && (typeof value.title !== 'string' || value.title.length > 4096)) throw Error('Invalid tab title command')
    const title = normalizeTabTitleOverride(value.title as string | null)
    if (tabTitleOverrideFromMetadata(tab.metadata) !== title) {
      const result = this.port.transaction({ expectedRevision: revision, operations: [{ type: 'setTabMetadata', wcId: tab.id,
        metadata: metadataWithTabTitleOverride(tab.metadata, title) ?? {} }] })
      if (!result.success) throw Error(result.error)
    }
    return { tabId: tab.id, accepted: true, title }
  }

  private syncContext(value: Record<string, unknown>, context: WindowTabMetadataContext) {
    const { tab, revision } = context
    if (!Object.hasOwn(value, 'baseExtras') || !Object.hasOwn(value, 'extras')
      || Object.hasOwn(value, 'chat') !== Object.hasOwn(value, 'baseChat')
      || jsonValueSignature(value).length > 65536) throw Error('Invalid tab context command')
    const extras = (input: unknown) => {
      if (input !== null && (!input || typeof input !== 'object' || Array.isArray(input))) throw Error('Invalid tab context')
      const normalized = browserShellTabExtrasFromMetadata({ radius: { tabExtras: input } })
      if (jsonValueSignature(persistedTabExtras(normalized)) !== jsonValueSignature(input ?? {})) throw Error('Invalid tab context fields')
      return normalized
    }
    const chat = (input: unknown) => {
      const normalized = normalizePersistedTabChatRestoreMetadata(input)
      if (jsonValueSignature(normalized ?? null) !== jsonValueSignature(input)) throw Error('Invalid chat restore fields')
      return normalized
    }
    const base = extras(value.baseExtras), desired = extras(value.extras)
    const baseChat = Object.hasOwn(value, 'chat') ? chat(value.baseChat) : undefined
    const desiredChat = Object.hasOwn(value, 'chat') ? chat(value.chat) : undefined
    const current = browserShellTabExtrasFromMetadata(tab.metadata), profileId = this.port.profileId?.()
    if (!profileId || desired?.profileId && desired.profileId !== profileId
      || current?.profileId && current.profileId !== profileId
      || desiredChat?.profileId && desiredChat.profileId !== profileId) throw Error('Tab context belongs to another profile')
    // Compare only the fields the client proposes to edit. A title or opaque
    // annotation committed meanwhile must survive, not make this edit stale.
    if (jsonValueSignature(persistedTabExtras(base)) !== jsonValueSignature(persistedTabExtras(current))
      || Object.hasOwn(value, 'chat') && jsonValueSignature(baseChat ?? null)
        !== jsonValueSignature(chatRestoreMetadataFromNativeMetadata(tab.metadata) ?? null)) {
      return { tabId: tab.id, accepted: false, reason: 'context-changed' }
    }
    const annotation = JSON.parse(context.groupMetadataJson || '{}')?.radius?.group
    let metadata: unknown = browserShellMetadataWithTabExtras(tab.metadata, { ...desired, profileId }, Boolean(tab.pinned),
      annotation?.pinned === true && typeof annotation.id === 'string' ? annotation.id : undefined)
    if (Object.hasOwn(value, 'chat')) metadata = tabMetadataWithChatRestore(metadata, desiredChat) ?? {}
    if (jsonValueSignature(metadata) !== jsonValueSignature(tab.metadata ?? {})) {
      const result = this.port.transaction({ expectedRevision: revision,
        operations: [{ type: 'setTabMetadata', wcId: tab.id, metadata }] })
      if (!result.success) throw Error(result.error)
    }
    return { tabId: tab.id, accepted: true }
  }
}
