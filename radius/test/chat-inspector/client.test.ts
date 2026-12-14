import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { inspectorClient, refreshChatInspector } from '../../src/renderer/features/chat/inspector/inspector-client'
import type { ChatInspectorApi, ChatInspectorSnapshot } from '../../src/shared/chat/inspector'

test('remounts and concurrent surfaces share one client without losing mutations', async () => {
  const dom = new JSDOM('', { pretendToBeVisual: true })
  const previous = { window: globalThis.window, document: globalThis.document }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document })
  let reads = 0
  const snapshot: ChatInspectorSnapshot = { conversationId: 'chat', workspace: null, attachments: [], pullRequests: [], primaryPullRequestKey: null, updatedAt: 1 }
  const api: ChatInspectorApi = async request => {
    if (request.action === 'get') reads++
    return { ...snapshot, updatedAt: request.action === 'attach' ? 2 : 1 }
  }
  const releases: (() => void)[] = []
  try {
    const first = inspectorClient(api, 'chat')
    const release = first.subscribe(() => {})
    release() // React StrictMode cleanup before immediate resubscribe.
    releases.push(first.subscribe(() => {}))
    const second = inspectorClient(api, 'chat')
    releases.push(second.subscribe(() => {}))
    await first.refresh()
    assert.equal(reads, 1)
    assert.equal(first.getSnapshot(), second.getSnapshot())
    await second.mutate({ action: 'attach', kind: 'link', target: 'https://example.com' })
    assert.equal(first.getSnapshot().snapshot?.updatedAt, 2)
    const other = inspectorClient(api, 'other')
    assert.equal(other.getSnapshot().snapshot, null)
  } finally {
    releases.forEach(release => release())
    Object.assign(globalThis, previous)
    dom.window.close()
  }
})

test('a change made in the panel reaches the badge client that reads the same chat without a workspace path', async () => {
  const dom = new JSDOM('', { pretendToBeVisual: true })
  const previous = { window: globalThis.window, document: globalThis.document }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document })
  let version = 1
  const reads: (string | null)[] = []
  const api: ChatInspectorApi = async request => {
    if (request.action === 'get') reads.push(request.workspacePath ?? null)
    else version++
    return { conversationId: request.conversationId, workspace: null, attachments: [], pullRequests: [], primaryPullRequestKey: null, updatedAt: version }
  }
  const releases: (() => void)[] = []
  const settled = () => new Promise(resolve => setTimeout(resolve, 0))
  try {
    const badge = inspectorClient(api, 'chat')
    const panel = inspectorClient(api, 'chat', '/workspace')
    const unrelated = inspectorClient(api, 'other')
    const unwatched = inspectorClient(api, 'chat', '/nobody-is-looking')
    releases.push(badge.subscribe(() => {}), panel.subscribe(() => {}), unrelated.subscribe(() => {}))
    await Promise.all([badge.refresh(), panel.refresh(), unrelated.refresh()]); await settled()
    assert.equal(badge.getSnapshot().snapshot?.updatedAt, 1)
    reads.length = 0
    await panel.mutate({ action: 'attach', kind: 'link', target: 'https://example.com' }); await settled()
    assert.equal(panel.getSnapshot().snapshot?.updatedAt, 2)
    assert.equal(badge.getSnapshot().snapshot?.updatedAt, 2, 'the badge follows the panel at once, not at its next poll')
    assert.deepEqual(reads, [null], 'only the other client showing this chat reads again')
    assert.equal(unwatched.getSnapshot().snapshot, null)

    // A chat page changes the chat through the host: the host refreshes its own clients.
    version++; reads.length = 0
    refreshChatInspector(api, 'chat'); await settled()
    assert.equal(badge.getSnapshot().snapshot?.updatedAt, 3)
    assert.equal(panel.getSnapshot().snapshot?.updatedAt, 3)
    assert.deepEqual(reads.sort(), ['/workspace', null].sort())
  } finally {
    releases.forEach(release => release())
    Object.assign(globalThis, previous)
    dom.window.close()
  }
})
