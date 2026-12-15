import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { setTimeout as pause } from 'node:timers/promises'
import { openChatTurnJournal } from '../../src/main/lib/chat/chat-turn-journal.ts'
import { projectChatTurnForViewport } from '../../src/main/lib/chat/chat-turn-viewport-projection.ts'
import { installScopedRuntimeHandler, installSyntheticRuntime, packagedExport, percentile } from './fixtures/packaged-heavy-chat-probe.mjs'

test('packaged heavy chat resolves verified named exports without guessing minified aliases', () => {
  assert.equal(packagedExport('const x=1;export { Service as B, other as c };', 'Service'), 'B')
  assert.equal(packagedExport('export { Store as aJ\n};', 'Store'), 'aJ')
  assert.throws(() => packagedExport('const Service=1; export { Other as B };', 'Service'))
  assert.throws(() => packagedExport('export { Service as B };', 'Service|Other'))
})

test('packaged diagnostics never turn an absent sample into zero latency', () => {
  assert.equal(percentile([], 0.95), null)
  assert.equal(percentile([3, 1, 2], 0.95), 3)
  assert.equal(percentile([3, 1, 2], 0.5), 2)
})

test('runtime adapter preserves request/reply and one-way production IPC and restores both', () => {
  const ipc = Object.assign(new EventEmitter(), {
    _invokeHandlers: new Map<string, (...args: unknown[]) => unknown>(),
    handle(channel: string, handler: (...args: unknown[]) => unknown) { this._invokeHandlers.set(channel, handler) },
    removeHandler(channel: string) { this._invokeHandlers.delete(channel) },
  })
  const calls: string[] = [], original = () => 'production'
  ipc.handle('start', original)
  const listener = () => calls.push('production')
  ipc.on('unsubscribe', listener)
  const belongs = (request: { conversationId: string }) => request.conversationId === 'fixture'
  const undoRequest = installScopedRuntimeHandler(ipc, 'start', () => 'fixture', belongs)
  const undoEvent = installScopedRuntimeHandler(ipc, 'unsubscribe', () => calls.push('fixture'), belongs)
  assert.equal(ipc._invokeHandlers.get('start')!({}, { conversationId: 'fixture' }), 'fixture')
  assert.equal(ipc._invokeHandlers.get('start')!({}, { conversationId: 'foreign' }), 'production')
  ipc.emit('unsubscribe', {}, { conversationId: 'fixture' })
  ipc.emit('unsubscribe', {}, { conversationId: 'foreign' })
  assert.deepEqual(calls, ['fixture', 'production'])
  undoRequest(); undoEvent()
  assert.equal(ipc._invokeHandlers.get('start'), original)
  assert.deepEqual(ipc.listeners('unsubscribe'), [listener])
  assert.throws(() => installScopedRuntimeHandler(ipc, 'missing', () => {}, belongs))
})

test('serialized runtime seeds distinct conversations and journals the complete interleaved replay', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'radius-heavy-runtime-'))
  const journal = openChatTurnJournal({ dbPath: join(directory, 'chat.sqlite') })
  const ipc = Object.assign(new EventEmitter(), {
    _invokeHandlers: new Map<string, (...args: unknown[]) => unknown>(),
    handle(channel: string, handler: (...args: unknown[]) => unknown) { this._invokeHandlers.set(channel, handler) },
    removeHandler(channel: string) { this._invokeHandlers.delete(channel) },
  })
  for (const name of ['start', 'continue', 'subscribe', 'control-attach', 'active-for-conversation'])
    ipc.handle('browser-shell:chat.turn.' + name, () => { throw Error('Unexpected external runtime call') })
  for (const name of ['unsubscribe', 'control-detach']) ipc.on('browser-shell:chat.turn.' + name, () => {})
  const require = createRequire(import.meta.url), messages: unknown[] = []
  const context = { performance, setTimeout, clearTimeout, setImmediate,
    process: { cwd: () => directory, env: { RADIUS_HOME: join(directory, 'home') }, versions: { electron: '45.fixture' },
      mainModule: { require: (name: string) => name === 'electron'
        ? { app: { isPackaged: true, getAppPath: () => directory }, ipcMain: ipc }
        : name === 'node:fs' ? { readdirSync: () => ['chat-turn-service-fixture.js'] }
          : name.endsWith('chat-turn-service-fixture.js') ? { chatTurnService: { journal } } : require(name) } } }
  const runtime = runInNewContext(`(async()=>{await (${installSyntheticRuntime.toString()})({conversationIds:['one','two'],historyTurnsPerConversation:2,hz:68,durationSeconds:1},(${installScopedRuntimeHandler.toString()}));return globalThis.__heavyRuntime})()`, context)
  const fixture = await runtime
  try {
    for (const id of ['one', 'two']) {
      assert.equal(await fixture.seed(id), 2)
      const response = ipc._invokeHandlers.get('browser-shell:chat.turn.start')!({ sender: {
        isDestroyed: () => false, send: (...args: unknown[]) => messages.push(args),
      } }, { conversationId: id, requestId: id + '-live' }) as { turnId: string }
      ipc._invokeHandlers.get('browser-shell:chat.turn.continue')!({}, { turnId: response.turnId })
    }
    fixture.start()
    const deadline = Date.now() + 5000
    while (!fixture.state().finishedAt && Date.now() < deadline) await pause(20)
    const result = fixture.verify()
    assert.equal(result.turns.length, 2)
    assert.equal(result.turns.reduce((sum: number, turn: { events: number }) => sum + turn.events, 0), 148)
    assert.equal(messages.length, 150)
    assert.equal(journal.countConversationTurns('one'), 3)
    assert.equal(journal.countConversationTurns('two'), 3)
    const projection = projectChatTurnForViewport(2, journal.getEventsAfter('one-live', 0))
    for (const marker of ['H0Tick63End', 'H0Tick67End'])
      assert.ok(projection.agentRuns.some(run => run.items.some(item => item.kind === 'assistant' && item.text.includes(marker))))
  } finally { fixture.cleanup(); await rm(directory, { recursive: true, force: true }) }
})
