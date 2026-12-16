import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import { isDeepStrictEqual } from 'node:util'
import * as channels from '../../src/shared/tabs/agent-tabs'
import { AgentTabsOwnershipStore } from '../../src/shared/tabs/agent-tabs-ownership-store'

function fixture() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const frame = { url: 'radius://trusted-shell' }
  const sent: unknown[] = []
  const sender = Object.assign(new EventEmitter(), { id: 5, mainFrame: frame, isDestroyed: () => false,
    send: (channel: string, payload: unknown) => { sent.push({channel,payload}) } })
  const window = { webContents: sender, isDestroyed: () => false }
  const policy = new AgentTabsOwnershipStore()
  policy.set(42, { ownership: 'owned', controlLease: { requestId: 'request', turnId: 'turn', token: 'secret' } }, 'private-owner-key')
  const file = resolve(import.meta.dirname, '../../src/main/features/browser-harness/agent-tabs/agent-tabs-projection-ipc.ts')
  const compiled = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const module = { exports: {} as typeof import('../../src/main/features/browser-harness/agent-tabs/agent-tabs-projection-ipc') }
  runInNewContext(compiled, { module, exports: module.exports,
    require: (id: string) => {
      if (id === 'node:util') return { isDeepStrictEqual }
      if (id === 'electron') return { BrowserWindow: { fromWebContents: (value: unknown) => value === sender ? window : null },
        ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) } }
      if (id === '@shared/tabs/agent-tabs') return channels
      if (id === './native-agent-tabs-registry') return { agentTabsProjection: () => policy.snapshot(new Set([42])),
        observeAgentTabsProjection: policy.subscribe }
      throw new Error(`Unexpected dependency: ${id}`)
    },
  }, { filename: file })
  module.exports.registerAgentTabsProjectionIpc((_window, url) => url === 'radius://trusted-shell')
  const event = { sender, senderFrame: frame }
  const invoke = (channel: string, token: unknown) => handlers.get(channel)?.(event, token)
  return { event, invoke, sender, sent, policy }
}

test('only the trusted owning document receives agent policy and lease projections', () => {
  const f = fixture()
  f.event.senderFrame = { url: f.sender.mainFrame.url }
  assert.throws(() => f.invoke(channels.AGENT_TABS_CONNECT, 'token'), /Untrusted/)
  f.event.senderFrame = f.sender.mainFrame
  f.sender.mainFrame.url = 'https://unrelated.test/'
  assert.throws(() => f.invoke(channels.AGENT_TABS_CONNECT, 'token'), /Untrusted/)
  f.sender.mainFrame.url = 'radius://trusted-shell'
  for (const token of ['', null, 'x'.repeat(129)]) assert.throws(() => f.invoke(channels.AGENT_TABS_CONNECT, token), /Invalid/)
  const initial = f.invoke(channels.AGENT_TABS_CONNECT, 'owner')
  assert.equal(JSON.stringify(initial).includes('private-owner-key'), false)
  assert.equal(JSON.stringify(initial).includes('secret'), true)
  f.policy.setOwnerControlState('private-owner-key', 'stale')
  assert.equal(f.sent.length, 1)
  f.sender.emit('did-start-navigation', {}, 'https://replacement.test/', false, true)
  f.policy.setOwnerControlState('private-owner-key', 'active')
  assert.equal(f.sent.length, 1, 'navigation detaches secret-bearing projections immediately')
  assert.deepEqual([...f.policy.ownedTabIds()], [42], 'UI detachment does not release policy')
})

test('late disconnect cannot dispose a replacement subscription; crash detaches only UI', () => {
  const f = fixture()
  f.invoke(channels.AGENT_TABS_CONNECT, 'old')
  f.invoke(channels.AGENT_TABS_CONNECT, 'new')
  f.invoke(channels.AGENT_TABS_DISCONNECT, 'old')
  f.policy.deleteOwner('private-owner-key')
  assert.equal(f.sent.length, 1)
  f.sender.emit('render-process-gone')
  f.policy.set(42, {ownership:'borrowed'}, 'new-owner')
  assert.equal(f.sent.length, 1)
})

test('foreign revisions and equivalent ownership do not send an unchanged window projection', () => {
  const f = fixture()
  f.invoke(channels.AGENT_TABS_CONNECT, 'owner')
  for (let i = 0; i < 40; i++) f.policy.set(99, { ownership: 'borrowed', groupTitle: String(i) }, 'foreign')
  const same = f.policy.get(42, 'private-owner-key')!
  f.policy.set(42, { ...same }, 'private-owner-key')
  assert.equal(f.sent.length, 0)
  f.policy.set(42, { ...same, controlLease: { ...same.controlLease!, token: 'replacement' } }, 'private-owner-key')
  assert.equal(f.sent.length, 1, 'changed control authority must publish even if other fields match')
  f.policy.deleteOwner('private-owner-key')
  assert.equal(f.sent.length, 2, 'final local release publishes an empty projection')
  f.policy.setOwnerControlState('foreign', 'stale')
  assert.equal(f.sent.length, 2)
})

test('a failed publication remains retryable on the next notification', () => {
  const f = fixture()
  f.invoke(channels.AGENT_TABS_CONNECT, 'owner')
  const send = f.sender.send
  f.sender.send = () => { throw Error('delivery failed') }
  assert.throws(() => f.policy.setOwnerControlState('private-owner-key', 'stale'), /delivery failed/)
  f.sender.send = send
  f.policy.set(99, { ownership: 'borrowed' }, 'foreign')
  assert.equal(f.sent.length, 1)
  assert.equal(JSON.stringify(f.sent).includes('stale'), true)
})

test('reentrant publication preserves its newer state instead of resending it', () => {
  const f = fixture()
  f.invoke(channels.AGENT_TABS_CONNECT, 'owner')
  const send = f.sender.send
  let nested = false
  f.sender.send = (channel, payload) => {
    send(channel, payload)
    if (!nested) { nested = true; f.policy.setOwnerControlState('private-owner-key', 'active') }
  }
  f.policy.setOwnerControlState('private-owner-key', 'stale')
  assert.equal(f.sent.length, 2)
  f.policy.set(99, { ownership: 'borrowed' }, 'foreign')
  assert.equal(f.sent.length, 2)
})
