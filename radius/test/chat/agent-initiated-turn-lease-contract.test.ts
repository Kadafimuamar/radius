import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const servicePath = new URL('../../src/main/lib/chat/chat-turn-service.ts', import.meta.url)

// A background wake-up (task notification, auto-continuation) mints an
// agent-initiated turn with no chat surface attached. Nothing heartbeats its
// browser-control lease, so without a hold every browser tool call fails with
// "requires an active visible chat connection" 20 s after the turn starts.

test('agent-initiated turns hold the browser-control lease instead of scheduling expiry', async () => {
  const source = await readFile(servicePath, 'utf8')
  const start = source.indexOf('startAgentInitiatedTurn(args: {')
  const end = source.indexOf('private broadcastConversationTurnStarted(')
  const block = source.slice(start, end)
  assert.ok(block.length > 0, 'located startAgentInitiatedTurn')
  assert.match(block, /this\.holdBrowserControlWhileDetached\(active\)/,
    'agent-initiated turns must hold the lease like a detached surface')
  assert.doesNotMatch(block, /this\.scheduleBrowserControlExpiry\(active\)/,
    'the bare expiry timer would stale the lease with nothing to refresh it')
})

test('a turn without an originating renderer counts as hosted while any window exists', async () => {
  const source = await readFile(servicePath, 'utf8')
  const start = source.indexOf('private isTurnHostAlive(active: ActiveTurn): boolean {')
  const end = source.indexOf('private holdBrowserControlWhileDetached(')
  const block = source.slice(start, end)
  assert.ok(block.length > 0, 'located isTurnHostAlive')
  assert.match(block, /BrowserWindow\.getAllWindows\(\)\.some\(\(window\) => !window\.isDestroyed\(\)\)/,
    'the detached hold must not end an agent-initiated turn for lacking a renderer host')
})

test('the agent-turn handle carries its lease and the Claude Code session hands it to the browser tools', async () => {
  const source = await readFile(servicePath, 'utf8')
  const start = source.indexOf('startAgentInitiatedTurn(args: {')
  const end = source.indexOf('private broadcastConversationTurnStarted(')
  assert.match(source.slice(start, end), /return \{ requestId, turnId, runId, controlLease: active\.controlLease, sink:/,
    'startAgentInitiatedTurn must return the lease the tools have to present')
  const sessionManager = await readFile(new URL('../../src/main/lib/claude-code/session-manager.ts', import.meta.url), 'utf8')
  const begin = sessionManager.indexOf('private async beginAgentInitiatedTurn(')
  const attach = sessionManager.indexOf('this.attachTurn(session, turn)', begin)
  assert.match(sessionManager.slice(begin, attach),
    /session\.harnessContext\.current = toBrowserHarnessContext\(session\.lastStartRequest, handle\.controlLease\)/,
    'the browser-tool context must switch to the agent turn lease before the turn attaches')
})
