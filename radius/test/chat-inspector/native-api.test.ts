import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { CodexAppServerClient } from '../../src/main/lib/codex/app-server-client'
import { decodeCodexAttachment } from '../../src/main/lib/codex/inspector-attachments'

test('real pinned Codex binary persists and removes thread attachments without running a turn', {
  skip: process.env.RADIUS_INSPECTOR_NATIVE_SMOKE !== '1', timeout: 30_000,
}, async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'radius-inspector-codex-'))
  const require = createRequire(import.meta.url)
  const fromCodex = createRequire(require.resolve('@openai/codex/package.json'))
  const platform = fromCodex.resolve('@openai/codex-darwin-arm64/package.json')
  const command = path.join(path.dirname(platform), 'vendor/aarch64-apple-darwin/bin/codex')
  const client = new CodexAppServerClient({ command, cwd: home, env: { ...process.env, CODEX_HOME: home }, startupRequestTimeoutMs: 10_000 })
  const reader = new CodexAppServerClient({ command, cwd: home, env: { ...process.env, CODEX_HOME: home }, startupRequestTimeoutMs: 10_000 })
  client.on('error', () => {})
  reader.on('error', () => {})
  try {
    await client.initialize()
    const started = await client.request<{ thread: { id: string } }>('thread/start', {
      cwd: home, model: 'gpt-5.4', approvalPolicy: 'never', sandbox: 'read-only', experimentalRawEvents: false,
    })
    const threadId = started.thread.id
    // A new empty Codex thread is only in memory. Persist a harmless test
    // history item without asking a model to execute a turn.
    await client.request('thread/inject_items', { threadId, items: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Attachment transport fixture only.' }] },
    ] })
    const attachment = { attachmentType: 'pull_request', identityKey: 'github.com/example/project#42', payload: { url: 'https://github.com/example/project/pull/42', label: 'Test PR' } }
    await client.request('thread/attachment/add', { threadId, ...attachment })
    await reader.initialize()
    const listed = await reader.request<{ data: typeof attachment[]; nextCursor: string | null }>('thread/attachment/list', { threadId, cursor: null, limit: 100 })
    assert.equal(listed.data.length, 1)
    assert.equal(decodeCodexAttachment(listed.data[0])?.label, 'Test PR')
    await client.request('thread/attachment/remove', { threadId, attachmentType: attachment.attachmentType, identityKey: attachment.identityKey })
    const empty = await client.request<{ data: unknown[] }>('thread/attachment/list', { threadId, cursor: null, limit: 100 })
    assert.deepEqual(empty.data, [])
  } finally {
    client.close()
    reader.close()
    // Child shutdown can briefly flush files after close() signals termination.
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
