import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  ConversationRecorder,
  ConversationReplay,
  interceptTurn,
  retimeRecorded,
  stopReplayedTurn,
  turnRecordingConfig,
} from '../../src/main/lib/agent-runtime/extensions/turn-recording.ts'
import { CodexCanonicalEventNormalizer } from '../../src/main/lib/codex/codex-canonical-events.ts'
import { ClaudeCodeCanonicalEventNormalizer } from '../../src/main/lib/claude-code/claude-code-canonical-events.ts'

type Call = { call: string; value: unknown; at: number }

function collectingSink(clock: () => number = () => 0) {
  const calls: Call[] = []
  return {
    calls,
    sink: {
      emitEvent: (event: unknown, modelId: string) => { calls.push({ call: 'emitEvent', value: { event, modelId }, at: clock() }) },
      emitCanonicalEvents: (events: unknown[], modelId: string) => { calls.push({ call: 'emitCanonicalEvents', value: { events, modelId }, at: clock() }) },
      updateConversationTitle: (update: unknown) => { calls.push({ call: 'updateConversationTitle', value: update, at: clock() }) },
      end: (payload: unknown) => { calls.push({ call: 'end', value: payload, at: clock() }) },
    },
  }
}

const eventsOf = (call: Call) => (call.value as { events: Array<Record<string, unknown>> }).events
const withoutTimes = (events: Array<Record<string, unknown>>) => JSON.parse(JSON.stringify(events, (key, value) => (key === 'createdAt' ? undefined : value)))
const turn = { extensionId: 'codex', provider: 'codex-bridge', modelId: 'gpt-test', userText: 'write the report' }
const codexFactory = async (kind: string) => (kind === 'codex'
  ? (args: unknown[]) => new CodexCanonicalEventNormalizer(...(args as ConstructorParameters<typeof CodexCanonicalEventNormalizer>))
  : null)

test('recording and replay are refused outside evaluation builds', () => {
  const env = { RADIUS_CHAT_TURN_RECORD_DIR: '/tmp/r', RADIUS_CHAT_TURN_REPLAY: '/tmp/r/a.jsonl', RADIUS_CHAT_TURN_REPLAY_SPEED: '4' }
  assert.deepEqual(turnRecordingConfig(env), { recordDir: null, replayPath: null, replaySpeed: 1 })
  assert.deepEqual(turnRecordingConfig({ ...env, INSPECTOR_AGENT_HARNESS: '1' }), { recordDir: '/tmp/r', replayPath: '/tmp/r/a.jsonl', replaySpeed: 4 })
  assert.equal(turnRecordingConfig({ INSPECTOR_AGENT_HARNESS: '1', RADIUS_CHAT_TURN_REPLAY_SPEED: '-1' }).replaySpeed, 1)
})

test('a replay feeds the recorded provider messages to the current normalizer, at the recorded pace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-recording-'))
  try {
    const file = join(dir, 'conversation.codex.jsonl')
    // Record a live Codex turn: the harness calls the normalizer and passes
    // its output to the sink.
    let liveNow = 1_000
    const live = collectingSink(() => liveNow)
    let ready = false
    const recorder = new ConversationRecorder({ file, now: () => liveNow })
    const sink = recorder.turnSink({ ...live.sink, readyForSteer: () => { ready = true } }, turn)
    sink.readyForSteer?.()
    assert.equal(ready, true)
    const normalizer = recorder.normalizer('codex', ['run-1', 'request-1'], new CodexCanonicalEventNormalizer('run-1', 'request-1'))
    const diff = (lines: number) => `diff --git a/a.json b/a.json\nnew file mode 100644\n--- /dev/null\n+++ b/a.json\n@@ -0,0 +1,${lines} @@\n${'+row\n'.repeat(lines)}`
    const messages = [
      { method: 'item/started', params: { turnId: 't', item: { id: 'file-1', type: 'file_change', status: 'in_progress', changes: [] } } },
      { method: 'turn/diff/updated', params: { turnId: 't', diff: diff(2) } },
      { method: 'turn/diff/updated', params: { turnId: 't', diff: diff(2) } },
      { method: 'turn/diff/updated', params: { turnId: 't', diff: diff(3) } },
    ]
    for (const message of messages) {
      liveNow += 100
      sink.emitCanonicalEvents?.(normalizer.normalize(message), 'gpt-test')
    }
    liveNow += 50
    // The harness also emits things the normalizer did not produce.
    sink.emitCanonicalEvents?.([normalizer.systemNotice('Heads up', { method: 'local' }), { kind: 'system.notice', payload: { level: 'info', message: 'made by the harness' } }], 'gpt-test')
    sink.updateConversationTitle?.({ title: 'Report' })
    liveNow += 50
    sink.end({ ok: true })

    const recorded = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(recorded[0].format, 'radius.chat-turn-recording')
    assert.deepEqual(recorded.slice(1).map((entry) => entry.call), [
      'turn.start', 'normalizer.new',
      'normalizer.call', 'emitCanonicalEvents', 'normalizer.call', 'emitCanonicalEvents',
      'normalizer.call', 'emitCanonicalEvents', 'normalizer.call', 'emitCanonicalEvents',
      'normalizer.call', 'emitCanonicalEvents', 'updateConversationTitle', 'end',
    ])
    // A call's whole output is recorded as that call, harness-made events as content.
    assert.deepEqual(recorded.at(-3).events.map((event: Record<string, unknown>) => Object.keys(event)[0]), ['all', 'event'])
    // Each call is recorded with how many events it returned.
    assert.deepEqual(recorded.slice(1).filter((entry) => entry.call === 'normalizer.call').map((entry) => entry.outputs), [1, 1, 0, 1, 1])
    // The second, unchanged diff produced nothing; an empty batch is still a call.
    assert.deepEqual(recorded[8].events, [])

    let replayNow = 50_000
    const replayed = collectingSink(() => replayNow)
    const replay = new ConversationReplay({ file, speed: 2, normalizerFactory: codexFactory, now: () => replayNow, sleep: async (ms) => { replayNow += ms } })
    const result = await replay.replayTurn(replayed.sink)
    replay.close()
    assert.deepEqual(result, { calls: 13, normalizedEvents: 4, verbatimEvents: 1, normalizerCalls: 5, normalizerErrors: 0, missingOutputs: 0, addedEvents: 0, unplacedOutputs: 0, untrackedCalls: 0, ended: true, stopped: false })
    // Same events as the live sink received, at half the recorded intervals.
    const liveBatches = live.calls.filter((call) => call.call === 'emitCanonicalEvents')
    const replayedBatches = replayed.calls.filter((call) => call.call === 'emitCanonicalEvents')
    assert.deepEqual(replayedBatches.map((call) => withoutTimes(eventsOf(call))), liveBatches.filter((call) => eventsOf(call).length > 0).map((call) => withoutTimes(eventsOf(call))))
    assert.deepEqual(replayedBatches.map((call) => call.at - 50_000), [50, 100, 200, 225])
    assert.deepEqual(replayed.calls.at(-1), { call: 'end', value: { ok: true }, at: 50_250 })
    assert.deepEqual(await new ConversationReplay({ file, normalizerFactory: codexFactory, sleep: async () => {} }).replayTurn(collectingSink().sink).then((first) => first?.ended), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a replay reflects a normalizer that has changed since the recording', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-recording-'))
  try {
    const file = join(dir, 'c.jsonl')
    // The recorded normalizer sent every file on every update, the way the
    // Codex bridge did before it sent changed files only.
    class Resending { normalize(message: { files: string[] }) { return message.files.map((path) => ({ kind: 'file.patch.updated', payload: { file: { path } } })) } }
    class ChangedOnly {
      private seen = new Set<string>()
      normalize(message: { files: string[] }) {
        const fresh = message.files.filter((path) => !this.seen.has(path))
        fresh.forEach((path) => this.seen.add(path))
        return fresh.map((path) => ({ kind: 'file.patch.updated', payload: { file: { path } } }))
      }
    }
    const recorder = new ConversationRecorder({ file })
    const live = collectingSink()
    const sink = recorder.turnSink(live.sink, turn)
    const normalizer = recorder.normalizer('fake', [], new Resending())
    sink.emitCanonicalEvents?.(normalizer.normalize({ files: ['a'] }) as never, 'm')
    sink.emitCanonicalEvents?.(normalizer.normalize({ files: ['a', 'b'] }) as never, 'm')
    sink.end({ ok: true })
    assert.equal(live.calls.filter((call) => call.call === 'emitCanonicalEvents').flatMap(eventsOf).length, 3)

    const replayed = collectingSink()
    const replay = new ConversationReplay({ file, normalizerFactory: async () => () => new ChangedOnly(), sleep: async () => {} })
    const result = await replay.replayTurn(replayed.sink)
    replay.close()
    // Two events now; the third recorded output no longer exists and is counted.
    assert.deepEqual(replayed.calls.filter((call) => call.call === 'emitCanonicalEvents').flatMap(eventsOf).map((event) => (event.payload as { file: { path: string } }).file.path), ['a', 'b'])
    assert.deepEqual({ normalized: result?.normalizedEvents, missing: result?.missingOutputs }, { normalized: 2, missing: 1 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('events a changed normalizer adds are replayed where the harness passed the call on whole, and counted where it did not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-recording-'))
  try {
    const event = (text: string) => ({ kind: 'message.delta', payload: { itemId: 'm', text, role: 'assistant' } })
    // The recorded normalizer said nothing about a started item and one thing
    // about a finished one. The current one reports both, in more detail.
    class Recorded { normalize(message: { step: string }) { return message.step === 'done' ? [event('done')] : [] } }
    class Current { normalize(message: { step: string }) { return message.step === 'done' ? [event('done'), event('summary'), event('usage')] : [event(`${message.step} started`)] } }
    const texts = (calls: Call[]) => calls.filter((call) => call.call === 'emitCanonicalEvents').map((call) => eventsOf(call).map((item) => (item.payload as { text: string }).text))
    const record = (file: string, forwards: string[]) => {
      const recorder = new ConversationRecorder({ file })
      const sink = recorder.turnSink(collectingSink().sink, turn)
      const normalizer = recorder.normalizer('fake', [], new Recorded(), forwards)
      // As the Codex bridge does: the result goes to the sink whole, and an empty one is not sent.
      for (const step of ['read', 'done']) {
        const events = normalizer.normalize({ step })
        if (events.length > 0) sink.emitCanonicalEvents?.(events as never, 'gpt-live')
      }
      sink.end({ ok: true })
    }
    const replay = async (file: string, current: () => object = () => new Current()) => {
      const replayed = collectingSink()
      const player = new ConversationReplay({ file, normalizerFactory: async () => current, sleep: async () => {} })
      const result = await player.replayTurn(replayed.sink)
      player.close()
      return { replayed, result }
    }

    // The harness declared that `normalize`'s result is forwarded whole: the
    // call that was empty when recorded now sends its event, and the other
    // sends all three.
    const forwarded = join(dir, 'forwarded.jsonl')
    record(forwarded, ['normalize'])
    const whole = await replay(forwarded)
    assert.deepEqual(texts(whole.replayed.calls), [['read started'], ['done', 'summary', 'usage']])
    assert.deepEqual({ normalized: whole.result?.normalizedEvents, added: whole.result?.addedEvents, unplaced: whole.result?.unplacedOutputs, missing: whole.result?.missingOutputs },
      { normalized: 4, added: 3, unplaced: 0, missing: 0 })
    // The event with no recorded batch to ride in is sent for the turn's model.
    assert.equal((whole.replayed.calls[0].value as { modelId: string }).modelId, 'gpt-test')

    // Without that declaration the recording does not say what the harness
    // does with a result that was empty: the new event is not sent, and says so.
    const undeclared = join(dir, 'undeclared.jsonl')
    record(undeclared, [])
    const partly = await replay(undeclared)
    assert.deepEqual(texts(partly.replayed.calls), [['done', 'summary', 'usage']])
    assert.deepEqual({ added: partly.result?.addedEvents, unplaced: partly.result?.unplacedOutputs }, { added: 2, unplaced: 1 })

    // A harness that passes on only some of a call's events (Claude Code's
    // subagent tracker does) is replayed by index, and the rest is counted.
    const filtered = join(dir, 'filtered.jsonl')
    const recorder = new ConversationRecorder({ file: filtered })
    const sink = recorder.turnSink(collectingSink().sink, turn)
    class Pair { normalize() { return [event('kept'), event('dropped by the harness')] } }
    class Trio { normalize() { return [event('kept'), event('dropped by the harness'), event('new')] } }
    const pair = recorder.normalizer('fake', [], new Pair())
    sink.emitCanonicalEvents?.([pair.normalize()[0]] as never, 'm')
    sink.end({ ok: true })
    const some = await replay(filtered, () => new Trio())
    assert.deepEqual(texts(some.replayed.calls), [['kept']])
    assert.deepEqual({ added: some.result?.addedEvents, unplaced: some.result?.unplacedOutputs }, { added: 0, unplaced: 1 })

    // A recording made before output counts were kept cannot show added events; that is counted too.
    const old = join(dir, 'old.jsonl')
    writeFileSync(old, readFileSync(forwarded, 'utf8').trim().split('\n').map((line) => {
      const { outputs: _outputs, forward: _forward, ...entry } = JSON.parse(line)
      return JSON.stringify(entry)
    }).join('\n') + '\n')
    assert.deepEqual(await replay(old).then(({ result }) => ({ untracked: result?.untrackedCalls, unplaced: result?.unplacedOutputs })), { untracked: 2, unplaced: 0 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a conversation replays turn by turn, stops when cancelled, and ends a recording that was cut short', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-recording-'))
  try {
    const file = join(dir, 'two-turns.jsonl')
    const header = { format: 'radius.chat-turn-recording', version: 1, recordedAt: '2026-11-16T00:00:00.000Z' }
    const start = (at: number, userText: string) => ({ at, call: 'turn.start', extensionId: 'claude-code', provider: 'claude-code', modelId: null, userText })
    const delta = (at: number, text: string) => ({ at, call: 'emitCanonicalEvents', modelId: 'm', events: [{ event: { kind: 'message.delta', createdAt: 5, payload: { itemId: 'm-1', text, role: 'assistant' } } }] })
    writeFileSync(file, [header, start(0, 'first'), delta(10, 'a'), { at: 20, call: 'end', payload: { ok: true } }, start(60_000, 'second'), delta(60_010, 'b'), delta(60_020, 'c')]
      .map((line) => JSON.stringify(line)).join('\n') + '\n')

    let now = 0
    const replay = new ConversationReplay({ file, normalizerFactory: async () => null, now: () => now, sleep: async (ms) => { now += ms } })
    const first = collectingSink(() => now)
    assert.deepEqual(await replay.replayTurn(first.sink), { calls: 2, normalizedEvents: 0, verbatimEvents: 1, normalizerCalls: 0, normalizerErrors: 0, missingOutputs: 0, addedEvents: 0, unplacedOutputs: 0, untrackedCalls: 0, ended: true, stopped: false })
    // Recorded timestamps are dropped: events are stamped when replayed.
    assert.equal('createdAt' in eventsOf(first.calls[0])[0], false)
    // The minute between the turns is not replayed: a turn starts when it is asked for.
    now = 500
    const second = collectingSink(() => now)
    const cut = await replay.replayTurn(second.sink)
    assert.deepEqual(second.calls.map((call) => [call.call, call.at]), [['emitCanonicalEvents', 510], ['emitCanonicalEvents', 520], ['end', 520]])
    assert.equal(cut?.ended, true)
    assert.equal(await replay.replayTurn(collectingSink().sink), null)
    replay.close()

    const cancelled = collectingSink()
    let active = true
    const cancelReplay = new ConversationReplay({ file, normalizerFactory: async () => null, sleep: async () => {} })
    const stopped = await cancelReplay.replayTurn({ ...cancelled.sink, emitCanonicalEvents: (events, modelId) => { cancelled.sink.emitCanonicalEvents(events, modelId); active = false } }, () => active)
    cancelReplay.close()
    assert.deepEqual({ stopped: stopped?.stopped, ended: stopped?.ended, calls: cancelled.calls.length }, { stopped: true, ended: false, calls: 1 })

    writeFileSync(file, `${JSON.stringify({ format: 'something-else', version: 1 })}\n${JSON.stringify(start(0, 'x'))}\n`)
    await assert.rejects(new ConversationReplay({ file, normalizerFactory: async () => null }).replayTurn(collectingSink().sink), /not a version 1 chat turn recording/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recorded clock times move to the replay\'s clock', async () => {
  const base = Date.parse('2026-11-15T23:38:00.000Z')
  const retime = (epochMs: number) => (epochMs > base - 3_600_000 && epochMs < base + 86_400_000 ? 1_000_000 + (epochMs - base) / 2 : null)
  const payload = { startedAtMs: base + 4_000, count: 12, big: 9_007_199_254_740_000, observedAt: '2026-11-15T23:38:10.000Z', text: 'at 2026-11-15T23:38:10.000Z we saw 5', nested: [{ completedAtMs: base + 6_000 }], other: '2020-01-01T00:00:00.000Z' }
  assert.deepEqual(retimeRecorded(payload, retime), { startedAtMs: 1_002_000, count: 12, big: 9_007_199_254_740_000, observedAt: new Date(1_005_000).toISOString(), text: payload.text, nested: [{ completedAtMs: 1_003_000 }], other: payload.other })
  // Untouched data is returned as it is, not copied.
  const plain = { text: 'x', list: [1, 2, { a: 'b' }] }
  assert.equal(retimeRecorded(plain, retime), plain)

  const dir = mkdtempSync(join(tmpdir(), 'turn-recording-'))
  try {
    const file = join(dir, 'times.jsonl')
    writeFileSync(file, [
      { format: 'radius.chat-turn-recording', version: 1, recordedAt: new Date(base).toISOString() },
      { at: 60_000, call: 'turn.start', extensionId: 'codex', provider: 'codex-bridge', modelId: null, userText: 'go' },
      { at: 61_000, call: 'emitCanonicalEvents', modelId: 'm', events: [{ event: { kind: 'tool.completed', payload: { toolId: 't', startedAtMs: base + 60_500, completedAtMs: base + 61_000 } } }] },
      { at: 62_000, call: 'end', payload: { ok: true, durationMs: 2_000 } },
    ].map((line) => JSON.stringify(line)).join('\n') + '\n')
    let now = 5_000_000
    const sink = collectingSink(() => now)
    const replay = new ConversationReplay({ file, speed: 2, normalizerFactory: async () => null, now: () => now, sleep: async (ms) => { now += ms } })
    await replay.replayTurn(sink.sink)
    replay.close()
    // The tool started 500 ms into the recorded turn: 250 ms into the replayed one at 2x.
    assert.deepEqual((eventsOf(sink.calls[0])[0].payload), { toolId: 't', startedAtMs: 5_000_250, completedAtMs: 5_000_500 })
    assert.equal(sink.calls[0].at, 5_000_500)
    // Durations are not times.
    assert.deepEqual(sink.calls[1].value, { ok: true, durationMs: 2_000 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a Claude Code session replays through its own normalizer, across turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-recording-'))
  try {
    const file = join(dir, 'conversation.claude-code.jsonl')
    const claudeTurn = { extensionId: 'claude-code', provider: 'claude-code', modelId: 'claude-test', userText: 'audit the repo' }
    const toolUse = (toolId: string, toolName: string, input: Record<string, unknown>) => ({
      type: 'assistant', parent_tool_use_id: null,
      message: { id: `msg-${toolId}`, content: [{ type: 'tool_use', id: toolId, name: toolName, input }] },
    })
    const toolResult = (toolId: string, text: string) => ({
      type: 'user', parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: [{ type: 'text', text }] }] },
    })
    const task = { task_id: 'agent-1', task_type: 'local_agent', description: 'Audit' }

    // The session's normalizer outlives a turn: it is created once and used by both.
    const recorder = new ConversationRecorder({ file })
    const live = collectingSink()
    const args: ConstructorParameters<typeof ClaudeCodeCanonicalEventNormalizer> = ['claude-run-1', true, '/workspace']
    const normalizer = recorder.normalizer('claude-code', args, new ClaudeCodeCanonicalEventNormalizer(...args))
    const firstTurn = recorder.turnSink(live.sink, claudeTurn)
    for (const message of [
      toolUse('tool-1', 'Read', { file_path: '/workspace/README.md' }),
      toolResult('tool-1', '# Readme'),
      { type: 'system', subtype: 'task_started', ...task },
      { type: 'system', subtype: 'task_progress', ...task, summary: 'Reading files' },
    ]) firstTurn.emitCanonicalEvents?.(normalizer.normalize(message as never), 'claude-test')
    firstTurn.end({ ok: true })
    const secondTurn = recorder.turnSink(live.sink, { ...claudeTurn, userText: 'now fix it' })
    for (const message of [
      toolUse('tool-2', 'Edit', { file_path: '/workspace/a.ts', old_string: 'a', new_string: 'b' }),
      toolResult('tool-2', 'The file /workspace/a.ts has been updated.'),
    ]) secondTurn.emitCanonicalEvents?.(normalizer.normalize(message as never), 'claude-test')
    secondTurn.end({ ok: true })

    const liveEvents = live.calls.filter((call) => call.call === 'emitCanonicalEvents').flatMap(eventsOf)
    assert.ok(liveEvents.length >= 4, `the live session produced ${liveEvents.length} events`)

    const factory = async (kind: string) => (kind === 'claude-code'
      ? (recorded: unknown[]) => new ClaudeCodeCanonicalEventNormalizer(...(recorded as ConstructorParameters<typeof ClaudeCodeCanonicalEventNormalizer>))
      : null)
    const replay = new ConversationReplay({ file, normalizerFactory: factory, sleep: async () => {} })
    const replayed = collectingSink()
    const first = await replay.replayTurn(replayed.sink)
    const second = await replay.replayTurn(replayed.sink)
    replay.close()
    assert.deepEqual([first?.normalizerErrors, first?.missingOutputs, first?.verbatimEvents, second?.normalizerErrors, second?.missingOutputs, second?.verbatimEvents], [0, 0, 0, 0, 0, 0])
    assert.equal((first?.normalizedEvents ?? 0) + (second?.normalizedEvents ?? 0), liveEvents.length)
    assert.deepEqual(withoutTimes(replayed.calls.filter((call) => call.call === 'emitCanonicalEvents').flatMap(eventsOf)), withoutTimes(liveEvents))
    assert.deepEqual(replayed.calls.filter((call) => call.call === 'end').length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the process about to start a harness records the turn, or replays one and does not start it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-recording-'))
  try {
    const base = { extension: { id: 'claude-code', provider: 'claude-code' }, requestId: 'request-1', modelId: 'claude-test', userText: 'hello', isActive: () => true, normalizerFactory: async () => null }
    // Neither: the harness gets the turn's own sink.
    const plain = collectingSink()
    assert.equal(interceptTurn({ ...base, chatId: 'chat-plain', sink: plain.sink, config: { recordDir: null, replayPath: null, replaySpeed: 1 } }), plain.sink)

    // Recording: the harness gets a sink that also writes <chat>.<extension>.jsonl.
    const live = collectingSink()
    const recording = interceptTurn({ ...base, chatId: 'chat/1', sink: live.sink, config: { recordDir: dir, replayPath: null, replaySpeed: 1 } })
    assert.notEqual(recording, live.sink)
    recording?.emitCanonicalEvents?.([{ kind: 'message.completed', payload: { itemId: 'm', text: 'Hi.', role: 'assistant' } }], 'claude-test')
    recording?.end({ ok: true })
    const file = join(dir, 'chat_1.claude-code.jsonl')
    assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').slice(1).map((line) => JSON.parse(line).call), ['turn.start', 'emitCanonicalEvents', 'end'])

    // Replay: no sink is returned, so the harness is not started; the recording plays into the turn's sink.
    const replayed = collectingSink()
    const logs: string[] = []
    const settled = new Promise<void>((resolve) => {
      assert.equal(interceptTurn({ ...base, chatId: 'chat-replayed', sink: replayed.sink, log: (message) => logs.push(message), onReplaySettled: resolve,
        config: { recordDir: null, replayPath: file, replaySpeed: 1_000 } }), null)
    })
    await settled
    assert.deepEqual(replayed.calls.map((call) => call.call), ['emitCanonicalEvents', 'end'])
    assert.match(logs.at(-1) ?? '', /^\[chat-turn-replay\] \{"requestId":"request-1","extensionId":"claude-code","calls":2,/)

    // Stop ends a replayed turn at once, though its next recorded call is a minute away.
    const slow = join(dir, 'slow.jsonl')
    writeFileSync(slow, [
      { format: 'radius.chat-turn-recording', version: 1, recordedAt: '2026-11-16T00:00:00.000Z' },
      { at: 0, call: 'turn.start', extensionId: 'claude-code', provider: 'claude-code', modelId: 'claude-test', userText: 'hello' },
      { at: 0, call: 'emitCanonicalEvents', modelId: 'claude-test', events: [{ event: { kind: 'message.delta', payload: { itemId: 'm', text: 'Thinking', role: 'assistant' } } }] },
      { at: 60_000, call: 'end', payload: { ok: true } },
    ].map((line) => JSON.stringify(line)).join('\n') + '\n')
    const stoppable = collectingSink()
    let firstEvent = () => {}
    const sawFirstEvent = new Promise<void>((resolve) => { firstEvent = resolve })
    const stoppedAt = Date.now()
    const stoppedTurn = new Promise<void>((resolve) => {
      interceptTurn({ ...base, requestId: 'request-stopped', chatId: 'chat-stopped', log: () => {}, onReplaySettled: resolve,
        sink: { ...stoppable.sink, emitCanonicalEvents: (events, modelId) => { stoppable.sink.emitCanonicalEvents(events, modelId); firstEvent() } },
        config: { recordDir: null, replayPath: slow, replaySpeed: 1 } })
    })
    assert.equal(stopReplayedTurn('some-other-request'), false)
    await sawFirstEvent
    assert.equal(stopReplayedTurn('request-stopped'), true)
    await stoppedTurn
    assert.ok(Date.now() - stoppedAt < 10_000, 'the replay waited for its next recorded call')
    assert.deepEqual(stoppable.calls.map((call) => [call.call, call.value]).at(-1), ['end', { ok: false, reason: 'aborted' }])
    // Once the turn is over there is nothing left to stop.
    assert.equal(stopReplayedTurn('request-stopped'), false)

    // A second turn of that conversation has nothing left to replay: it ends with an error, not silence.
    const extra = collectingSink()
    await new Promise<void>((resolve) => { interceptTurn({ ...base, chatId: 'chat-replayed', sink: extra.sink, log: () => {}, onReplaySettled: resolve, config: { recordDir: null, replayPath: file, replaySpeed: 1_000 } }) })
    assert.deepEqual(extra.calls, [{ call: 'end', value: { ok: false, reason: 'error', message: 'The turn recording has no further turn to replay.' }, at: 0 }])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('replay ignores retired authFallback entries in older recordings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'turn-recording-legacy-auth-fallback-'))
  try {
    const file = join(dir, 'legacy.jsonl')
    writeFileSync(file, [
      { format: 'radius.chat-turn-recording', version: 1, recordedAt: '2026-11-16T00:00:00.000Z' },
      { at: 0, call: 'turn.start', extensionId: 'claude-code', provider: 'claude-code', modelId: 'claude-test', userText: 'hello' },
      { at: 10, call: 'authFallback', message: 'Legacy auth fallback message' },
      { at: 20, call: 'end', payload: { ok: false, reason: 'error', message: 'Legacy auth fallback message' } },
    ].map((line) => JSON.stringify(line)).join('\n') + '\n')
    const replayed = collectingSink()
    const replay = new ConversationReplay({ file, speed: 1_000, sleep: async () => {} })
    const result = await replay.replayTurn(replayed.sink)
    replay.close()
    assert.equal(result.ended, true)
    assert.deepEqual(replayed.calls, [
      { call: 'end', value: { ok: false, reason: 'error', message: 'Legacy auth fallback message' }, at: 0 },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
