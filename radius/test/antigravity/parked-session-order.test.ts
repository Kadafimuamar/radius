import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

// Execute the private production handoff without exporting a test-only API.
// ACP starts notification handlers without awaiting their completion; deliver
// adjacent notifications before the previous handler's promise settles.
const source = readFileSync(new URL('../../src/main/lib/antigravity/runner.ts', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('runner.ts', source, ts.ScriptTarget.Latest, true)
const declaration = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'parkAntigravitySession')
assert(declaration)
const executable = ts.transpileModule(declaration.getText(parsed), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

type Notification = { sessionId: string; update: { sessionUpdate: string; content?: { text: string } } }
function fixture(lazyService = false) {
  const outcomes: Array<{ updates: string[]; ok: boolean }> = []
  const activeRuns = new Map(), checkedOutSessions = new Map()
  const peer = {
    sessionId: 'session', child: new EventEmitter(), supportsSteering: false,
    sessionUpdate: undefined as ((event: Notification) => void | Promise<void>) | undefined,
    requestPermission: undefined as ((event: unknown) => unknown) | undefined,
    idle() { this.sessionUpdate = undefined; this.requestPermission = undefined },
    attach() { this.sessionUpdate = undefined; this.requestPermission = undefined },
    async close() {},
  }
  const sessions = new Map([['key', peer]])
  let starts = 0
  const startAgentTurn = () => {
    starts++
    const updates: string[] = []
    return { requestId: `background-${starts}`, runId: 'run', turnId: 'turn',
      sink: { updates, end(result: { ok: boolean }) { outcomes.push({ updates, ok: result.ok }) } } }
  }
  const park = runInNewContext(`${executable}\nparkAntigravitySession`, {
    require(name: string) {
      assert.equal(name, '@main/lib/chat/chat-turn-service.ts')
      return { chatTurnService: { startAgentInitiatedTurn: startAgentTurn } }
    },
    sessions, activeRuns, checkedOutSessions,
    holdSession(key: string) { checkedOutSessions.set(key, true); return () => checkedOutSessions.delete(key) },
    AntigravityTranscript: class {
      updates: string[]
      constructor(input: { sink: { updates: string[] } }) { this.updates = input.sink.updates }
      update(update: Notification['update']) { this.updates.push(update.content?.text ?? update.sessionUpdate) }
      finish() { this.updates.push('finish') }
    },
    requestAntigravityPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    setTimeout: () => ({ unref() { return this }, refresh() {} }), clearTimeout() {}, setImmediate,
  })
  park('key', peer, { request: { conversationId: 'chat', context: { runtime: { model: 'model' } } } },
    lazyService ? undefined : startAgentTurn)
  const send = (event: Notification) => peer.sessionUpdate!(event)
  return { peer, outcomes, activeRuns, checkedOutSessions, starts: () => starts, send,
    revoke: () => sessions.delete('key') }
}
const message = (text: string): Notification => ({ sessionId: 'session', update: { sessionUpdate: 'agent_message_chunk', content: { text } } })
const usage = (): Notification => ({ sessionId: 'session', update: { sessionUpdate: 'usage_update' } })

test('parked session delivers the initiating reply before an adjacent usage completion', async () => {
  const f = fixture()
  const first = f.send(message('follow-up'))
  const completion = f.send(usage())
  await Promise.all([first, completion])
  assert.deepEqual(f.outcomes, [{ updates: ['follow-up', 'usage_update', 'finish'], ok: true }])
  assert.equal(f.activeRuns.size, 0)
  assert.equal(f.checkedOutSessions.size, 0)
})

test('adjacent parked replies retain wire order across consecutive background turns', async () => {
  const f = fixture()
  await Promise.all([f.send(message('first')), f.send(usage()), f.send(message('second')), f.send(usage())])
  assert.deepEqual(f.outcomes, [
    { updates: ['first', 'usage_update', 'finish'], ok: true },
    { updates: ['second', 'usage_update', 'finish'], ok: true },
  ])
  assert.equal(f.starts(), 2)
  assert.equal(f.activeRuns.size, 0)
})

test('usage alone and foreign-session replies cannot create a background turn', async () => {
  const f = fixture()
  await f.send(usage())
  await f.send({ ...message('foreign'), sessionId: 'other' })
  assert.equal(f.starts(), 0)
})

test('packets received during lazy service loading remain ordered across background turn boundaries', async () => {
  const f = fixture(true)
  await Promise.all([f.send(message('first')), f.send(usage()), f.send(message('second')), f.send(usage())])
  assert.deepEqual(f.outcomes, [
    { updates: ['first', 'usage_update', 'finish'], ok: true },
    { updates: ['second', 'usage_update', 'finish'], ok: true },
  ])
  assert.equal(f.starts(), 2)
  assert.equal(f.activeRuns.size, 0)
  assert.equal(f.checkedOutSessions.size, 0)
})

test('a permission-initiated wake preserves adjacent reply and completion order', async () => {
  const f = fixture(true)
  await Promise.all([f.peer.requestPermission!({ sessionId: 'session' }), f.send(message('reply')), f.send(usage())])
  assert.deepEqual(f.outcomes, [{ updates: ['reply', 'usage_update', 'finish'], ok: true }])
  assert.equal(f.starts(), 1)
})

test('a burst of parked completions settles every turn and releases checkout ownership', async () => {
  const f = fixture(true)
  const pending = Array.from({ length: 100 }, (_, index) => [f.send(message(String(index))), f.send(usage())]).flat()
  await Promise.all(pending)
  assert.deepEqual(f.outcomes.map(outcome => outcome.updates), Array.from({ length: 100 }, (_, index) => [String(index), 'usage_update', 'finish']))
  assert.equal(f.starts(), 100)
  assert.equal(f.activeRuns.size, 0)
  assert.equal(f.checkedOutSessions.size, 0)
})

test('a revoked peer cannot create or forward a background turn after lazy service loading', async () => {
  const f = fixture(true)
  const pending = f.send(message('old'))
  f.revoke()
  await pending
  assert.equal(f.starts(), 0)
  assert.deepEqual(f.outcomes, [])
})
