import type { InspectorAttachment } from '@shared/chat/inspector'
import { parsePullRequestUrl } from '@shared/chat/inspector'
import { CodexAppServerClient } from './app-server-client'
import { getCodexBridgeThreadStore } from './thread-map'

type NativeAttachment = { attachmentType: string; identityKey: string; createdAt?: number; payload: unknown }
export class CodexAttachmentHomeUnavailableError extends Error {
  constructor() { super('Codex attachment storage is unavailable.') }
}

/** Metadata stays in the same native home as the originating harness. No credentials are copied. */
export class CodexInspectorAttachments {
  private readonly connections = new Map<string, CodexInspectorConnection>()
  constructor(private readonly homeForThread: (threadId: string) => string | null = id => getCodexBridgeThreadStore().getCodexHome(id)) {}
  private connection(threadId: string): CodexInspectorConnection {
    const home = this.homeForThread(threadId)
    if (!home) throw new CodexAttachmentHomeUnavailableError()
    let connection = this.connections.get(home)
    if (!connection) {
      connection = new CodexInspectorConnection(home)
      this.connections.set(home, connection)
    }
    return connection
  }
  list(threadId: string): Promise<InspectorAttachment[]> { return this.connection(threadId).list(threadId) }
  add(threadId: string, attachment: InspectorAttachment): Promise<void> { return this.connection(threadId).add(threadId, attachment) }
  remove(threadId: string, attachment: InspectorAttachment): Promise<void> { return this.connection(threadId).remove(threadId, attachment) }
  close(): void { for (const connection of this.connections.values()) connection.close(); this.connections.clear() }
}

/** One metadata connection per native home, never a thread/resume or turn/start. */
export class CodexInspectorConnection {
  constructor(private readonly home: string,
    private readonly createClient: (home: string) => CodexAppServerClient = home => new CodexAppServerClient({ env: { ...process.env, CODEX_HOME: home }, startupRequestTimeoutMs: 15_000 })) {}
  private client: CodexAppServerClient | null = null
  private ready: Promise<unknown> | null = null
  private idle: ReturnType<typeof setTimeout> | undefined
  private active = 0
  private async request<T>(method: string, params: unknown): Promise<T> {
    clearTimeout(this.idle)
    this.active++
    try {
      if (!this.client) {
        const client = this.createClient(this.home)
        // Fence callbacks to their process: a late exit from an old transport
        // must not close the freshly initialized replacement connection.
        const invalidate = () => { if (this.client === client) this.close() }
        client.on('error', invalidate)
        client.on('exit', invalidate)
        this.client = client
        this.ready = client.initialize().catch(error => { invalidate(); throw error })
      }
      const client = this.client
      await this.ready
      if (!client || this.client !== client) throw new Error('Codex metadata connection closed.')
      return await client.request<T>(method, params, { timeoutMs: 15_000, closeOnTimeout: false })
    } finally {
      this.active--
      if (!this.active) { this.idle = setTimeout(() => this.close(), 60_000); this.idle.unref() }
    }
  }
  close(): void {
    clearTimeout(this.idle)
    const client = this.client
    this.client = null; this.ready = null
    client?.close()
  }
  async list(threadId: string): Promise<InspectorAttachment[]> {
    const result: InspectorAttachment[] = []
    const seen = new Set<string>()
    let cursor: string | null = null
    do {
      const page: { data: NativeAttachment[]; nextCursor: string | null } = await this.request('thread/attachment/list', { threadId, cursor, limit: 100 })
      for (const entry of page.data) {
        const attachment = decodeCodexAttachment(entry)
        if (attachment) result.push(attachment)
      }
      cursor = page.nextCursor
      if (cursor && (seen.has(cursor) || seen.size >= 100)) throw new Error('Attachment pagination did not finish.')
      if (cursor) seen.add(cursor)
    } while (cursor)
    return result
  }
  async add(threadId: string, attachment: InspectorAttachment): Promise<void> {
    await this.request('thread/attachment/add', { threadId, attachmentType: attachment.kind, identityKey: attachment.key,
      payload: { label: attachment.label, target: attachment.target, url: attachment.kind === 'pull_request' || attachment.kind === 'link' ? attachment.target : undefined,
        root: attachment.kind === 'worktree' ? attachment.target : undefined } })
  }
  async remove(threadId: string, attachment: InspectorAttachment): Promise<void> {
    await this.request('thread/attachment/remove', { threadId, attachmentType: attachment.kind, identityKey: attachment.key })
  }
}

export function decodeCodexAttachment(entry: NativeAttachment): InspectorAttachment | null {
  if (!['pull_request', 'worktree', 'file', 'link'].includes(entry.attachmentType)) return null
  const payload = entry.payload && typeof entry.payload === 'object' ? entry.payload as Record<string, unknown> : {}
  const target = [payload.target, payload.url, payload.root, payload.path, entry.identityKey].find(value => typeof value === 'string' && value.length > 0) as string
  if (entry.attachmentType === 'pull_request' && !parsePullRequestUrl(target)) return null
  return { kind: entry.attachmentType as InspectorAttachment['kind'], key: entry.identityKey, target,
    label: typeof payload.label === 'string' ? payload.label : typeof payload.title === 'string' ? payload.title : target,
    createdAt: entry.createdAt ?? 0 }
}
