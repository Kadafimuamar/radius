import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

// Execute the production transport, including completion recovery.
// Only Electron IPC and the surrounding host services are substituted.
const compiled = ts.transpileModule(readFileSync(new URL(
  '../../src/renderer/features/chat/transport/browser-shell-chat-transport.ts', import.meta.url,
), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

type Event = { eventId: string; seq: number; kind: string; payload: Record<string, unknown> }
type End = { reportedRunId?: string; ok: boolean; reason?: string; message?: string }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

async function fixture(options: { onTurnAssigned?: (id: string, turn: string, index: number) => void; assigned?: number; failCancel?: boolean; failEnd?: boolean; duringContinue?: 'complete' | 'fail' } = {}) {
  let onEnd!: (end: End) => void
  let resumeTick!: () => void
  let replayCount = 0
  let cancels = 0
  let detached = 0
  let state = 'idle'
  const ends: End[] = []
  const warnings: string[] = []
  const replay = deferred<{ ok: boolean; events: Event[]; end?: End }>()
  const context = {
    identity: { scopeId: 'scope', sessionId: 'session', conversationId: 'chat' },
    runtime: { provider: 'codex-bridge', model: 'test' }, openBrowserTabs: [],
  }
  const noop = () => {}
  const imports = {
    startChatSubmissionTrace: () => ({ trace: {}, finish: noop }),
    getBrowserShellChatContext: () => context,
    browserShellRadiusTurnStore: {
      beginTurn: () => { state = 'streaming' },
      endTurn: ({ end }: { end: End }) => {
        state = 'ended'; ends.push(end)
        if (options.failEnd) throw new Error('Turn listener failed')
      },
    },
    setUnthrottledInterval: (callback: () => void) => {
      resumeTick = callback
      return () => { detached++ }
    },
    debugChatSend: noop, warnChatSend: (name: string) => warnings.push(name),
    debugHarnessSelection: noop, warnHarnessSelection: noop,
    runtimeSelectionForProviderExecution: (value: unknown) => value,
    resolveChatRequestActiveTurnIndex: () => 0,
    observeBrowserShellChatTurn: () => ({ release: noop }),
  }
  const exports = {} as { browserShellChatTransport: {
    sendEvents: (request: unknown, options: { signal: AbortSignal; onTurnAssigned?: (id: string, turn: string, index: number) => void }) => Promise<AsyncIterable<unknown>>
  } }
  vm.runInNewContext(compiled, {
    exports, require: () => imports, Error, Date, Math, Promise, Set, Map,
    performance, TextEncoder, Response, ReadableStream,
    window: { browserShell: {
      chatTurnStart: async () => ({ ok: true, turnId: 'turn', requestId: 'request', activeTurnIndex: options.assigned, events: [] }),
      chatTurnContinue: async () => {
        if (options.duringContinue === 'complete') onEnd({ ok: true })
        if (options.duringContinue === 'fail') {
          onEnd({ ok: false, reason: 'error', message: 'Turn failed before continue ACK' })
        }
        return { ok: true }
      },
      onChatTurnEvents: () => { throw Error('Unexpected host event subscriber') },
      onChatTurnEnd: (_id: string, callback: typeof onEnd) => { onEnd = callback; return noop },
      chatTurnResume: (request: { completionOnly?: boolean }) => { assert.equal(request.completionOnly, true); replayCount++; return replay.promise },
      chatTurnCancel: () => { cancels++; if (options.failCancel) throw new Error('IPC closed') },
    } },
  })
  const controller = new AbortController()
  const user = Object.freeze({ id: 'question', role: 'user', metadata: { clientMessageId: 'client' } })
  const iterable = await exports.browserShellChatTransport.sendEvents({ id: 'session', scopeId: 'scope', messages: [user] }, { signal: controller.signal, onTurnAssigned: options.onTurnAssigned })
  const chunks: unknown[] = []
  let settled = false
  let failure: Error | null = null
  const consumed = (async () => {
    try { for await (const chunk of iterable) chunks.push(chunk) }
    catch (error) { failure = error as Error }
    finally { settled = true }
  })()
  return {
    end: (payload: End = { ok: true }) => onEnd(payload),
    poll: () => resumeTick(),
    controller, replay, consumed, chunks, ends, warnings,
    snapshot: () => ({ state, settled, failure, replayCount, cancels, detached }),
  }
}

test('only the page subscribes to events, the host commits one final reply', async () => {
  const f = await fixture()
  assert.deepEqual(f.chunks, [])
  f.end({ ok: true, completion: { reply: { text: 'Final reply', runId: 'run' }, hasFileChanges: true } })
  await f.consumed
  assert.deepEqual(structuredClone(f.chunks), [
    { type: 'text-start', id: 'turn' }, { type: 'text-delta', id: 'turn', delta: 'Final reply' },
    { type: 'text-end', id: 'turn' }, { type: 'finish' },
  ])
  assert.equal(f.snapshot().detached, 1)
  assert.equal(f.snapshot().cancels, 0)
  assert.equal(f.ends.length, 1)
})

test('a missed end recovers without replaying the transcript', async () => {
  const f = await fixture()
  f.poll()
  f.replay.resolve({ ok: true, events: [], end: { ok: true } })
  await f.consumed
  f.end()
  assert.equal(f.ends.length, 1)
  assert.equal(f.snapshot().replayCount, 1)
})

test('a failed cancel still releases the session', async () => {
  const f = await fixture({ failCancel: true })
  f.controller.abort()
  await f.consumed
  assert.equal(f.snapshot().failure?.name, 'AbortError')
  assert.equal(f.snapshot().state, 'ended')
  assert(f.warnings.includes('chat-transport:cancel-failed'))
})

test('a replay rejection after explicit stop cannot settle a replacement turn', async () => {
  const f = await fixture()
  f.poll()
  await setImmediate()
  f.controller.abort()
  f.replay.reject(new Error('Late old-run failure'))
  await setImmediate()
  assert.equal(f.snapshot().settled, true)
  assert.equal(f.snapshot().failure?.name, 'AbortError')
  assert.equal(f.ends.length, 1)
  assert.equal(f.ends[0].reason, 'aborted')
  assert.equal(f.snapshot().cancels, 1)
})

test('a periodic recovery-poll failure stays retryable while live delivery succeeds', async () => {
  const f = await fixture()
  f.poll()
  f.replay.reject(new Error('Transient poll error'))
  await setImmediate()
  assert.equal(f.snapshot().settled, false)
  assert.equal(f.snapshot().cancels, 0)
  f.end()
  await setImmediate()
  assert.equal(f.snapshot().failure, null)
  assert.equal(f.ends[0].ok, true)
})

test('completion before the continue ACK is consumed, not discarded as AbortError', async () => {
  const f = await fixture({ duringContinue: 'complete' })
  await setImmediate()
  assert.equal(f.snapshot().settled, true)
  assert.equal(f.snapshot().failure, null)
  assert.deepEqual(JSON.parse(JSON.stringify(f.chunks)), [{ type: 'finish' }])
})

test('a turn failure before the continue ACK retains its actual error', async () => {
  const f = await fixture({ duringContinue: 'fail' })
  await setImmediate()
  assert.equal(f.snapshot().settled, true)
  assert.equal(f.snapshot().failure?.message, 'Turn failed before continue ACK')
  assert.equal(f.snapshot().failure?.name, 'Error')
})

test('a failed completion listener cannot strand the transport consumer', async () => {
  const f = await fixture({ failEnd: true })
  f.end()
  await f.consumed
  assert.equal(f.snapshot().settled, true)
  assert.equal(f.snapshot().failure, null)
  assert(f.warnings.includes('chat-transport:completion-listener-failed'))
})

test('the failed stream keeps the main report ID without changing the visible error', async () => {
  const f = await fixture()
  f.end({ ok: false, reason: 'error', message: 'Turn failed', reportedRunId: 'run-id' })
  await setImmediate()
  const error = f.snapshot().failure
  assert.equal(error?.message, 'Turn failed')
  assert.equal(Reflect.get(error!, 'reportedRunId'), 'run-id')
})

test('a session receives the assigned turn once before a failed continue completes', async () => {
  const assigned: unknown[] = []
  const f = await fixture({ assigned: 5, duringContinue: 'fail', onTurnAssigned: (...args) => assigned.push(args) })
  await f.consumed
  assert.deepEqual(assigned, [['question', 'turn', 5]])
  assert.equal(f.chunks.length, 0)
  assert.equal(f.snapshot().failure?.message, 'Turn failed before continue ACK')
})
