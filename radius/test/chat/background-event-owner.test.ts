import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

// Execute the real main-process fan-out, independent of Electron UI startup.
// The journal boundary is observable, not moved into a renderer notification API.
const source = ts.createSourceFile('chat-turn-service.ts', readFileSync(new URL(
  '../../src/main/lib/chat/chat-turn-service.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true)
const service = source.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'ChatTurnService') as ts.ClassDeclaration
const methods = ['persistAndBroadcast', 'broadcastToSubscribers'].map(name => {
  const member = service.members.find(node => node.name?.getText(source) === name)
  assert(member)
  return member.getText(source)
})
const compiled = ts.transpileModule(`class Service { ${methods.join('\n')} }; exports.Service = Service`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

for (const retiredSubscriber of [false, true]) {
  test(`main journals background task events without a live UI (retired subscriber: ${retiredSubscriber})`, () => {
    const persisted: unknown[] = [], order: string[] = []
    const exports = {} as { Service: new () => { persistAndBroadcast(active: unknown, events: unknown[]): void } }
    vm.runInNewContext(compiled, {
      exports, updateBrowserHarnessCursorEvents() {}, noteTurnActivity() {}, turnStallContext() {}, reportTurnStallToSentry() {},
      eventForRenderers: (event: unknown) => event,
      chatTurnEventsChannel: (id: string) => `events:${id}`, logChatSendDebug() {},
      chatTurnTelemetryRecorder: { recordEvents() {} }, chatTurnSentryRecorder: { record() {} },
    })
    const owner = Object.assign(new exports.Service(), {
      journal: { fileBackEventImages: (event: unknown) => event, appendEvents(events: unknown[]) {
        persisted.push(...events); order.push('journal')
      } },
    })
    const subscribers = new Map<unknown, unknown>()
    if (retiredSubscriber) subscribers.set({ isDestroyed: () => true, send() { throw new Error('Retired UI cannot receive') } }, {})
    const active = { turnId: 'turn', subscribers, deliveredPayloadCount: 0 }
    const completion = { kind: 'task.completed', seq: 1, payload: { title: 'Background work finished' } }
    owner.persistAndBroadcast(active, [completion])
    assert.deepEqual(persisted, [completion])
    assert.equal(active.deliveredPayloadCount, 0)
    assert.equal(subscribers.size, 0)

    const received: unknown[] = []
    subscribers.set({ isDestroyed: () => false, send(_channel: string, payload: unknown) {
      order.push('send'); received.push(payload)
    } }, {})
    const next = { kind: 'message.delta', seq: 2, payload: { text: 'Follow-up' } }
    owner.persistAndBroadcast(active, [next])
    assert.deepEqual(persisted, [completion, next], 'history remains available after UI reattachment')
    assert.deepEqual(order, ['journal', 'journal', 'send'], 'persist before delivery')
    assert.equal(received.length, 1, 'reattachment does not replay a duplicate live alert')
    assert.equal(active.deliveredPayloadCount, 1)
  })
}
