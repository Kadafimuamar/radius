import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import test from 'node:test'

const { observeWindowSessionClients } = createRequire(import.meta.url)('../../scripts/lib/window-session-benchmark-observer.cjs')

function fixture(measurePayloads = false) {
  const app = new EventEmitter()
  const deliveries: unknown[] = [], commands: unknown[] = []
  const window = (id: number) => ({ id, webContents: {
    mainFrame: {}, send(this: unknown, ...args: unknown[]) { deliveries.push({ receiver: this, args }); return 'sent' },
  } })
  const first = window(1), original = first.webContents.send
  const commandHandler = (...args: unknown[]) => { commands.push(args); return 'accepted' }
  const handlers = new Map<string, (...args: unknown[]) => unknown>([
      ['browser-runtime:command', commandHandler],
      ['browser-runtime:connect', () => { throw Error('Must not replace the product client') }],
    ])
  const observer = observeWindowSessionClients({ app, BrowserWindow: { getAllWindows: () => [first] },
    ipcMain: { _invokeHandlers: handlers } }, { measurePayloads })
  return { app, first, window, original, observer, deliveries, commands, handlers, commandHandler }
}

test('benchmark observes and forwards existing delivery without attaching a new client', () => {
  const f = fixture()
  assert.throws(() => f.observer.command(f.first, { type: 'activate', tabId: 7 }), /No observed/)
  const value = { token: 'product-token', type: 'snapshot', snapshot: { revision: 1 } }
  assert.equal(f.first.webContents.send('browser-runtime:event', value), 'sent')
  assert.deepEqual(f.deliveries, [{ receiver: f.first.webContents, args: ['browser-runtime:event', value] }])
  const command = { type: 'activate', tabId: 7 }
  assert.equal(f.observer.command(f.first, command), 'accepted')
  assert.deepEqual(f.commands, [[{ sender: f.first.webContents, senderFrame: f.first.webContents.mainFrame }, 'product-token', command]])
  assert.deepEqual(f.observer.snapshot(), [{ windowId: 1, events: 1, tokenCount: 1, revisions: [1] }])
  assert(!JSON.stringify(f.observer.snapshot()).includes('product-token'))
  f.observer.dispose()
  assert.equal(f.first.webContents.send, f.original)
  assert.equal(f.app.listenerCount('browser-window-created'), 0)
  assert.equal(f.handlers.get('browser-runtime:command'), f.commandHandler)
  assert.throws(() => f.observer.command(f.first, command), /No observed/)
})

test('benchmark records real renderer commands separately from its own direct dispatch', async () => {
  const f = fixture()
  const command = { type: 'capability', capability: 'tab-metadata', command: 'sync-context' }
  await f.handlers.get('browser-runtime:command')!({ sender: { id: 10 } }, 'private-token', command)
  assert.deepEqual(f.observer.productCommands(), [{ senderId: 10, ...command, settled: true, rejected: false }])
  assert(!JSON.stringify(f.observer.productCommands()).includes('private-token'))
  f.first.webContents.send('browser-runtime:event', { token: 'observed' })
  f.observer.command(f.first, command)
  assert.equal(f.observer.productCommands().length, 1)
  f.observer.dispose()
})

test('benchmark preserves real command failures and does not swallow errors', async () => {
  const app = new EventEmitter(), failure = Error('original failure')
  const original = () => { throw failure }
  const handlers = new Map<string, (...args: unknown[]) => unknown>([['browser-runtime:command', original]])
  const observer = observeWindowSessionClients({ app, BrowserWindow: { getAllWindows: () => [] }, ipcMain: { _invokeHandlers: handlers } })
  await assert.rejects(async () => handlers.get('browser-runtime:command')!({ sender: { id: 2 } }, 'token', {}), error => error === failure)
  assert.equal(observer.productCommands()[0].rejected, true)
  observer.dispose()
  assert.equal(handlers.get('browser-runtime:command'), original)
})

test('benchmark follows new Space windows and real reconnects without sharing tokens', () => {
  const f = fixture(), second = f.window(2), originalSecond = second.webContents.send
  f.app.emit('browser-window-created', {}, second)
  f.first.webContents.send('browser-runtime:event', { token: 'first', type: 'change', change: { revision: 4 } })
  second.webContents.send('browser-runtime:event', { token: 'second', type: 'snapshot', snapshot: { revision: 10 } })
  f.first.webContents.send('browser-runtime:event', { token: 'replacement', type: 'snapshot', snapshot: { revision: 8 } })
  assert.equal(f.observer.token(f.first), 'replacement')
  assert.equal(f.observer.token(second), 'second')
  assert.equal(f.observer.snapshot()[0].tokenCount, 2)
  f.observer.dispose(); f.observer.dispose()
  assert.equal(second.webContents.send, originalSecond)
})

test('benchmark does not consume unrelated messages or overwrite a later wrapper during cleanup', () => {
  const f = fixture()
  f.first.webContents.send('other', { token: 'not-a-session-token' })
  assert.equal(f.observer.token(f.first), null)
  const later = () => 'later'
  f.first.webContents.send = later
  f.observer.dispose()
  assert.equal(f.first.webContents.send, later)
})

test('optional payload accounting records UTF-8 estimates without persisting tokens', () => {
  const f = fixture(true)
  const value = { token: 'private-token', type: 'change', change: { revision: 3, title: 'Résumé' } }
  f.first.webContents.send('browser-runtime:event', value)
  f.first.webContents.send('other', { token: 'ignored' })
  const result = f.observer.snapshot()[0]
  assert.equal(result.estimatedJsonBytes, Buffer.byteLength(JSON.stringify(value)))
  assert.equal(result.maximumJsonBytes, result.estimatedJsonBytes)
  assert.equal(result.payloadMeasurementFailures, 0)
  assert.equal(result.events, 1)
  assert(!JSON.stringify(result).includes('private-token'))
  f.observer.dispose()
})

test('a payload measurement failure cannot prevent the original delivery', () => {
  const f = fixture(true)
  const value: { token: string; circular?: unknown } = { token: 'private' }
  value.circular = value
  assert.equal(f.first.webContents.send('browser-runtime:event', value), 'sent')
  assert.equal(f.deliveries.length, 1)
  assert.equal(f.observer.snapshot()[0].payloadMeasurementFailures, 1)
  assert.equal(f.observer.snapshot()[0].estimatedJsonBytes, 0)
  f.observer.dispose()
})
