import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { ChatInspectorService } from '../../src/main/lib/chat/chat-inspector-service'
import { InspectorAttachmentStore } from '../../src/main/lib/chat/inspector-attachments'
import { openAgentChatDatabase } from '../../src/main/lib/chat/chat-sqlite'
import { CodexInspectorAttachments, CodexInspectorConnection } from '../../src/main/lib/codex/inspector-attachments'
import type { CodexAppServerClient } from '../../src/main/lib/codex/app-server-client'
import type { InspectorAttachment } from '../../src/shared/chat/inspector'

test('recovery copy survives restart and replacement threads without resurrecting native detaches', async () => {
  const db = openAgentChatDatabase({ dbPath: ':memory:' })
  const store = new InspectorAttachmentStore(db)
  let threadId: string | null = null
  let failAdd = false
  const threads = new Map<string, InspectorAttachment[]>()
  const codex = {
    list: async (id: string) => threads.get(id) ?? [],
    add: async (id: string, value: InspectorAttachment) => {
      if (failAdd) throw new Error('offline')
      const existing = threads.get(id) ?? []
      if (!existing.some(a => a.key === value.key)) threads.set(id, [...existing, value])
    },
    remove: async (id: string, value: InspectorAttachment) => { threads.set(id, (threads.get(id) ?? []).filter(a => a.key !== value.key)) },
    close() {},
  }
  const create = () => new ChatInspectorService({ store, codex, threadId: () => threadId,
    projectPath: () => null, readWorkspace: async () => null, discover: async () => [] })
  let service = create()
  try {
    await service.request({ action: 'attach', conversationId: 'chat', kind: 'link', target: 'https://example.test/reference' })
    threadId = 'first'
    await service.request({ action: 'get', conversationId: 'chat' })
    assert.equal(store.syncedThread('chat'), 'first')
    assert.equal(threads.get('first')?.length, 1)
    service.close(); service = create()
    threadId = 'replacement'; failAdd = true
    const failed = await service.request({ action: 'get', conversationId: 'chat' })
    assert.match(failed.error!, /offline/)
    assert.equal(failed.attachments.length, 1)
    assert.equal(store.syncedThread('chat'), 'first', 'do not acknowledge partial migration')
    failAdd = false
    await service.request({ action: 'get', conversationId: 'chat', refresh: true })
    assert.equal(threads.get('replacement')?.length, 1)
    threads.set('replacement', []) // Native client detached it outside Radius.
    await service.request({ action: 'get', conversationId: 'chat', refresh: true })
    assert.equal(store.list('chat').length, 0)
    threadId = 'third'
    assert.equal((await service.request({ action: 'get', conversationId: 'chat' })).attachments.length, 0)
    assert.equal(threads.get('third')?.length ?? 0, 0)
    await service.request({ action: 'attach', conversationId: 'chat', kind: 'link', target: 'https://example.test/another' })
    await service.request({ action: 'detach', conversationId: 'chat', kind: 'link', key: 'https://example.test/another' })
    assert.equal(store.list('chat').length, 0)
    await service.deleteConversation('chat')
    assert.equal(store.syncedThread('chat'), null)
  } finally { service.close() }
})

function nativeFixture() {
  const db = openAgentChatDatabase({ dbPath: ':memory:' })
  const store = new InspectorAttachmentStore(db)
  const threads = new Map<string, InspectorAttachment[]>()
  const calls: string[] = []
  const codex = {
    list: async (id: string) => { calls.push(`list ${id}`); return threads.get(id) ?? [] },
    add: async (id: string, value: InspectorAttachment) => {
      calls.push(`add ${id}`)
      const existing = threads.get(id) ?? []
      if (!existing.some(a => a.key === value.key)) threads.set(id, [...existing, value])
    },
    remove: async (id: string, value: InspectorAttachment) => { calls.push(`remove ${id}`); threads.set(id, (threads.get(id) ?? []).filter(a => a.key !== value.key)) },
    close() {},
  }
  return { store, threads, calls, codex }
}

test('a missing Codex home quietly shows the workspace and saved attachments', async () => {
  const { store } = nativeFixture()
  const link: InspectorAttachment = { kind: 'link', key: 'ref', target: 'https://example.test/ref', label: 'Reference', createdAt: 1 }
  store.saveSnapshot('chat', [link], 'thread')
  const workspace = { path: '/workspace', branch: 'feature', headSha: 'head', repository: null, isWorktree: true, changedFiles: 1, additions: 2, deletions: 1 }
  const service = new ChatInspectorService({ store, codex: new CodexInspectorAttachments(() => null),
    threadId: () => 'thread', runsElsewhere: () => false, projectPath: () => workspace.path,
    readWorkspace: async () => workspace, discover: async () => [] })
  try {
    const snapshot = await service.request({ action: 'get', conversationId: 'chat' })
    assert.equal(snapshot.error, undefined)
    assert.deepEqual(snapshot.workspace, workspace)
    assert.deepEqual(snapshot.attachments, [link])
    const detached = await service.request({ action: 'detach', conversationId: 'chat', kind: 'link', key: link.key })
    assert.equal(detached.error, undefined)
    assert.deepEqual(store.list('chat'), [])
    assert.deepEqual(store.owedRemovals('chat'), [{ kind: 'link', key: link.key }])
    const attached = await service.request({ action: 'attach', conversationId: 'chat', kind: 'link', target: 'https://example.test/new' })
    assert.equal(attached.error, undefined)
    assert.deepEqual(store.list('chat').map(a => a.target), ['https://example.test/new'])
  } finally { service.close() }
})

test('a thread running on another Mac keeps its attachments in the conversation and settles them when it is back', async () => {
  const f = nativeFixture()
  let elsewhere = false
  const service = new ChatInspectorService({ store: f.store, codex: f.codex, threadId: () => 'thread', runsElsewhere: () => elsewhere,
    projectPath: () => null, readWorkspace: async () => null, discover: async () => [] })
  const link = (name: string) => `https://example.test/${name}`
  const targets = (list: InspectorAttachment[]) => list.map(a => a.target).sort()
  try {
    await service.request({ action: 'attach', conversationId: 'chat', kind: 'link', target: link('kept') })
    await service.request({ action: 'attach', conversationId: 'chat', kind: 'link', target: link('dropped-while-away') })
    assert.equal(f.threads.get('thread')?.length, 2)

    // The thread moves to another Mac: this Mac's Codex home no longer holds it.
    elsewhere = true; f.calls.length = 0
    const away = await service.request({ action: 'get', conversationId: 'chat', refresh: true })
    assert.deepEqual(targets(away.attachments), [link('dropped-while-away'), link('kept')])
    assert.equal(away.error, undefined)
    await service.request({ action: 'attach', conversationId: 'chat', kind: 'link', target: link('added-while-away') })
    const detached = await service.request({ action: 'detach', conversationId: 'chat', kind: 'link', key: link('dropped-while-away') })
    assert.deepEqual(targets(detached.attachments), [link('added-while-away'), link('kept')])
    assert.equal(f.calls.length, 0, 'no request goes to the local Codex home for a thread that is not there')
    assert.equal(f.threads.get('thread')?.length, 2)

    // Detached and attached again while away: nothing is owed for it.
    await service.request({ action: 'detach', conversationId: 'chat', kind: 'link', key: link('kept') })
    await service.request({ action: 'attach', conversationId: 'chat', kind: 'link', target: link('kept') })
    assert.deepEqual(f.store.owedRemovals('chat'), [{ kind: 'link', key: link('dropped-while-away') }])
    // Meanwhile the native client on this Mac attaches something of its own.
    f.threads.set('thread', [...f.threads.get('thread')!, { kind: 'link', key: link('native'), target: link('native'), label: 'native', createdAt: 1 }])

    // Back on this Mac, the same native thread gets exactly what changed here:
    // the addition and the one removal. What the native client added stays.
    elsewhere = false
    const back = await service.request({ action: 'get', conversationId: 'chat', refresh: true })
    const settled = [link('added-while-away'), link('kept'), link('native')]
    assert.deepEqual(targets(back.attachments), settled)
    assert.deepEqual(targets(f.threads.get('thread')!), settled)
    assert.deepEqual(f.calls.filter(call => call.startsWith('remove')), ['remove thread'])
    assert.equal(f.store.syncedThread('chat'), 'thread')
    assert.deepEqual(f.store.owedRemovals('chat'), [], 'settled with the same write')
  } finally { service.close() }
})

test('a chat that began on another Mac only adds to the native thread it comes back to', async () => {
  const f = nativeFixture()
  let elsewhere = true
  const service = new ChatInspectorService({ store: f.store, codex: f.codex, threadId: () => 'thread', runsElsewhere: () => elsewhere,
    projectPath: () => null, readWorkspace: async () => null, discover: async () => [] })
  try {
    await service.request({ action: 'attach', conversationId: 'chat', kind: 'link', target: 'https://example.test/mine' })
    f.threads.set('thread', [{ kind: 'link', key: 'https://example.test/native', target: 'https://example.test/native', label: 'native', createdAt: 1 }])
    elsewhere = false
    const back = await service.request({ action: 'get', conversationId: 'chat', refresh: true })
    assert.deepEqual(back.attachments.map(a => a.target).sort(), ['https://example.test/mine', 'https://example.test/native'])
    assert.ok(!f.calls.some(call => call.startsWith('remove')), 'attachments this copy never knew are not removed')
  } finally { service.close() }
})

test('a pull request detached in the native Codex client is not attached again by discovery', async () => {
  const f = nativeFixture()
  const url = 'https://github.com/example/project/pull/42'
  const key = 'github.com/example/project#42'
  const workspace = { path: '/workspace', branch: 'feature', headSha: 'head', repository: 'github.com/example/project', isWorktree: true, changedFiles: 0, additions: 0, deletions: 0 }
  const service = new ChatInspectorService({ store: f.store, codex: f.codex, threadId: () => 'thread', runsElsewhere: () => false,
    projectPath: () => '/workspace', readWorkspace: async () => workspace,
    discover: async () => [{ key, url, host: 'github.com', owner: 'example', repo: 'project', number: 42 }] as never,
    readPullRequest: async identity => ({ ...identity, title: 'PR', state: 'open', checks: 'passed', review: 'approved', mergeability: 'mergeable', mergeState: 'CLEAN', queued: false,
      headSha: 'head', baseSha: 'base', headBranch: 'feature', baseBranch: 'main', headRepository: 'github.com/example/project', additions: 1, deletions: 0, changedFiles: 1, fetchedAt: 1, stale: false }) as never })
  try {
    const discovered = await service.request({ action: 'get', conversationId: 'chat' })
    assert.equal(discovered.pullRequests.length, 0)
    assert.deepEqual(discovered.discoveredPullRequests?.map(pr => pr.key), [key])
    assert.equal(f.threads.get('thread')?.length ?? 0, 0)
    await service.request({ action: 'attach', conversationId: 'chat', kind: 'pull_request', target: url })
    await service.request({ action: 'primary', conversationId: 'chat', key })
    f.threads.set('thread', []) // Detached in the native client, outside Radius.
    const after = await service.request({ action: 'get', conversationId: 'chat', refresh: true })
    assert.equal(after.pullRequests.length, 0)
    assert.deepEqual(after.discoveredPullRequests?.map(pr => pr.key), [key])
    assert.equal(f.threads.get('thread')?.length, 0, 'discovery leaves the native list as the person left it')
    assert.deepEqual(f.store.preferences('chat'), { primary: null, dismissed: [key] })
    // Attaching it again by hand is still the person's choice.
    const again = await service.request({ action: 'attach', conversationId: 'chat', kind: 'pull_request', target: url })
    assert.equal(again.pullRequests.length, 1)
    assert.deepEqual(f.store.preferences('chat').dismissed, [])
  } finally { service.close() }
})

test('metadata reconnects immediately after exit/error; old process events cannot close its successor', async () => {
  class Client extends EventEmitter {
    closed = false
    initialized = 0
    async initialize() { this.initialized++ }
    async request() { assert.equal(this.closed, false); return { data: [], nextCursor: null } }
    close() { this.closed = true }
  }
  const clients: Client[] = []
  const connection = new CodexInspectorConnection('/isolated/native-home', () => {
    const client = new Client(); clients.push(client); return client as unknown as CodexAppServerClient
  })
  try {
    await connection.list('thread')
    clients[0].emit('exit', 1)
    await connection.list('thread')
    assert.equal(clients.length, 2)
    clients[0].emit('exit', 1)
    clients[0].emit('error', new Error('late failure'))
    await connection.list('thread')
    assert.equal(clients.length, 2)
    assert.equal(clients[1].closed, false)
    clients[1].emit('error', new Error('pipe broken'))
    await connection.list('thread')
    assert.equal(clients.length, 3)
    assert.ok(clients.every(client => client.initialized === 1))
  } finally { connection.close() }
})
