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
import { installScopedRuntimeHandler, installSyntheticRuntime, installTranscriptWheelProbe, transcriptWheelResponse, packagedExport, percentile, packagedHeavyChatConfig, readHeavyChatHost } from './fixtures/packaged-heavy-chat-probe.mjs'

test('long chat-only control matches the combined replay without silently adding browser load', () => {
  assert.deepEqual(packagedHeavyChatConfig(false, false, true), packagedHeavyChatConfig(true, true))
  assert.throws(() => packagedHeavyChatConfig(true, false, true), /must exclude/)
  assert.throws(() => packagedHeavyChatConfig(true, true, true), /must exclude/)
  assert.throws(() => packagedHeavyChatConfig(false, false, 'yes'))
})

test('serialized chat host observation preserves native selection and backlog without renderer execution', () => {
  const electron = { app: { getBrowserResourceBudget: () => ({ successfulPasses: 3 }) } }
  const window = { id: 9, getActiveBrowserTabId: () => 42,
    getBrowserTabs: () => [{ id: 42, discarded: false, crashed: false, webContents: { getOSProcessId: () => 101 } },
      { id: 43, discarded: true, crashed: false }],
    webContents: { getOSProcessId: () => 100, getRestorableHostState: () => ({ phase: 'ready' }),
      getBrowserResourceState: () => ({ hostRendererActivity: [{ source: 'message-delivery', pending: 100 }] }),
      executeJavaScript: () => { throw Error('Observation must not run renderer JavaScript') } } }
  const actual = runInNewContext(`(${readHeavyChatHost.toString()})(electron, window)`, { electron, window })
  assert.equal(actual.activeTabId, 42)
  assert.equal(actual.resource.hostRendererActivity[0].pending, 100)
  assert.equal(actual.tabs[0].pid, 101)
  assert.equal(actual.tabs[1].pid, 0)
  assert.equal(actual.tabs[1].discarded, true)
  assert.equal(actual.budget.successfulPasses, 3)
})

test('long combined mode streams for 900 seconds with interaction through 840 seconds', () => {
  const short = packagedHeavyChatConfig(true), long = packagedHeavyChatConfig(true, true)
  assert.equal(short.durationSeconds, 60); assert.equal(short.interactionCount, 16)
  assert.equal(packagedHeavyChatConfig(false).durationSeconds, 30)
  assert.equal(long.durationSeconds, 900); assert.equal((long.interactionCount - 1) * 2, 840)
  assert.equal(long.hz, 60); assert.equal(long.conversationIds.length, 8)
  assert.equal(long.historyTurnsPerConversation * long.conversationIds.length, 5000)
  assert.throws(() => packagedHeavyChatConfig(false, true), /complete combined/)
  assert.throws(() => packagedHeavyChatConfig(true, 'yes'))
})

test('wheel measurement survives the observed pre-scroll reflow without relaxing displacement checks', () => {
  const wheel = { trusted: true, deltaY: -200, time: 45424.5, top: 580031,
    anchor: { key: 'original-message', top: -19967.25, bottom: 505 } }
  const events = [
    { time: 45643.8, top: 580031, anchor: { key: 'original-message', top: -20005.75, bottom: 505 } },
    { time: 45755.4, top: 579831, anchor: { key: 'original-message', top: -19806, bottom: 666.25 } },
    { time: 45932.7, top: 579631, anchor: { key: 'original-message', top: -19606, bottom: 4423 } },
  ]
  assert.equal(transcriptWheelResponse(wheel, events.slice(0, 1)), null)
  assert.equal(transcriptWheelResponse(wheel, events)?.anchorDisplacement, 199.75)
  assert.equal(transcriptWheelResponse(wheel, events.map(e => ({ ...e, top: wheel.top }))), null)
  assert.equal(transcriptWheelResponse(wheel, events.map(e => ({ ...e, anchor: { ...e.anchor, top: wheel.anchor.top } }))), null)
})

test('wheel response requires upward scrolling and a stable message origin, not a fixed message height', () => {
  const wheel = { trusted: true, deltaY: -200, time: 10, top: 560000, anchor: { key: 'row', top: -871, bottom: 25 } }
  const event = { time: 11, top: 559819, anchor: { key: 'row', top: -690, bottom: 206 } }
  assert.equal(transcriptWheelResponse(wheel, [event])?.anchorDisplacement, 181)
  assert.equal(transcriptWheelResponse({ ...wheel, trusted: false }, [event]), null)
  assert.equal(transcriptWheelResponse({ ...wheel, deltaY: 200 }, [event]), null)
  assert.equal(transcriptWheelResponse(wheel, [{ ...event, time: 9 }]), null)
  assert.equal(transcriptWheelResponse(wheel, [{ ...event, anchor: { ...event.anchor, key: 'other' } }]), null)
  assert.equal(transcriptWheelResponse(wheel, [{ ...event, anchor: { ...event.anchor, bottom: 400 } }])?.anchorDisplacement, 181)
  assert.equal(transcriptWheelResponse(wheel, [{ ...event, top: wheel.top }]), null)
  assert.equal(transcriptWheelResponse(wheel, [{ ...event, top: wheel.top - 100 }]), null)
  const growing = { trusted: true, deltaY: -200, time: 45263.5, top: 605971,
    anchor: { key: 'streaming-turn', top: -45946, bottom: 913.75 } }
  assert.equal(transcriptWheelResponse(growing, [{ time: 46088.9, top: 605771,
    anchor: { key: 'streaming-turn', top: -45746, bottom: 1341.25 } }])?.anchorDisplacement, 200)
  assert.equal(transcriptWheelResponse(wheel, []), null)
})

test('serialized wheel diagnostics identify nested scrolling without moving the transcript', () => {
  const handlers = new Map<string, (event: unknown) => void>()
  const rect = { x: 0, y: 0, top: 0, bottom: 600, width: 800, height: 600 }
  const anchor = { getBoundingClientRect: () => ({ top: -20, bottom: 400 }), getAttribute: () => 'user-fixture' }
  const scroller = { scrollTop: 900, scrollHeight: 2000, clientHeight: 600,
    getBoundingClientRect: () => rect, querySelectorAll: () => [anchor],
    addEventListener: (name: string, listener: (event: unknown) => void) => handlers.set(name, listener),
    removeEventListener: (name: string) => handlers.delete(name) }
  const nested = { tagName: 'PRE', scrollTop: 25, scrollHeight: 500, clientHeight: 200,
    parentElement: scroller, closest: () => null }
  const window = {} as {
    __heavyWheel: { chain: Array<{ top: number }>; anchor: { key: string } }
    __heavyScrollEvents: Array<{ top: number }>
    __heavyStopScrollProbe(): void
  }
  const snapshot = runInNewContext(`(${installTranscriptWheelProbe.toString()})()`, { window,
    document: { querySelector: () => scroller, elementFromPoint: () => nested },
    getComputedStyle: () => ({ overflowY: 'auto' }) })
  assert.equal(snapshot.x, 400); assert.equal(snapshot.y, 300)
  handlers.get('wheel')!({ target: nested, isTrusted: true, deltaY: -600, timeStamp: 70 })
  assert.equal(window.__heavyWheel.chain[0].top, 25)
  assert.equal(window.__heavyWheel.anchor.key, 'user-fixture')
  assert.equal(scroller.scrollTop, 900)
  scroller.scrollTop = 850; handlers.get('scroll')!({ timeStamp: 80 })
  assert.equal(window.__heavyScrollEvents[0].top, 850)
  window.__heavyStopScrollProbe()
  assert.equal(handlers.size, 0)
})

test('packaged heavy chat resolves verified named exports without guessing minified aliases', () => {
  assert.equal(packagedExport('const x=1;export { Service as B, other as c };', 'Service'), 'B')
  assert.equal(packagedExport('export { Store as aJ\n};', 'Store'), 'aJ')
  assert.throws(() => packagedExport('const Service=1; export { Other as B };', 'Service'))
  assert.throws(() => packagedExport('export { Service as B };', 'Service|Other'))
})

test('serialized wheel probe keeps the original message when a preceding row becomes visible', () => {
  const handlers = new Map<string, (event: unknown) => void>()
  let offset = 0, originalMounted = true
  const original = { getAttribute: () => 'message-1248', getBoundingClientRect: () => ({ top: -191 + offset, bottom: 705 + offset }) }
  const preceding = { getAttribute: () => 'message-1246', getBoundingClientRect: () => ({ top: -1087 + offset, bottom: -191 + offset }) }
  const scroller = { scrollTop: 559320, scrollHeight: 561316, clientHeight: 779,
    getBoundingClientRect: () => ({ x: 0, y: 0, top: 0, bottom: 779, width: 1048, height: 779 }),
    querySelectorAll: () => originalMounted ? [preceding, original] : [preceding],
    addEventListener: (name: string, listener: (event: unknown) => void) => handlers.set(name, listener),
    removeEventListener: (name: string) => handlers.delete(name) }
  const window = {} as { __heavyWheel: unknown; __heavyScrollEvents: Array<{ anchor: { key: string } | null }> }
  runInNewContext(`(${installTranscriptWheelProbe.toString()})()`, { window,
    document: { querySelector: () => scroller, elementFromPoint: () => null }, getComputedStyle: () => ({}) })
  handlers.get('wheel')!({ target: scroller, isTrusted: true, deltaY: -200, timeStamp: 10 })
  offset = 200; scroller.scrollTop -= 200
  handlers.get('scroll')!({ timeStamp: 11 })
  assert.equal(window.__heavyScrollEvents[0].anchor?.key, 'message-1248')
  assert.equal(transcriptWheelResponse(window.__heavyWheel, window.__heavyScrollEvents)?.anchorDisplacement, 200)
  originalMounted = false
  handlers.get('scroll')!({ timeStamp: 12 })
  assert.equal(window.__heavyScrollEvents[1].anchor, null, 'Never substitute a different row after virtualization')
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
