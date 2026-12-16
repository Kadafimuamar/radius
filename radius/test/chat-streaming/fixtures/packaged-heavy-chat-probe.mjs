import assert from 'node:assert/strict'
import { log } from 'node:console'
import process from 'node:process'
import { performance } from 'node:perf_hooks'
import { clearTimeout, setImmediate, setTimeout } from 'node:timers'
/* global window, document, getComputedStyle */

export function transcriptWheelResponse(wheel, events) {
  if (!wheel?.trusted || wheel.deltaY >= 0) return null
  let previous = wheel
  for (const event of events ?? []) {
    if (event.time < wheel.time || !wheel.anchor || event.anchor?.key !== wheel.anchor.key) continue
    const topDelta = event.anchor.top - previous.anchor.top
    const scrollDelta = previous.top - event.top
    // Require actual upward scrolling and a stable message origin in content
    // coordinates. Its bottom can grow independently while output streams;
    // demanding rigid top/bottom translation would reject real user scrolling.
    // Reflow alone (or a changing origin) cannot satisfy both measurements.
    if (topDelta > 20 && Math.abs(topDelta - scrollDelta) < 2)
      return { top: event.top, wheel, previous, event, anchorDisplacement: topDelta }
    // A reflow between dispatch and the first scroll sample can move the
    // original message's content origin. Keep that same message identity and
    // require a subsequent stable-origin pair; do not widen the tolerance.
    previous = event
  }
  return null
}

/** Observe the real event target and virtualized layout; never change scroll. */
export function installTranscriptWheelProbe() {
  window.__heavyStopScrollProbe?.()
  const s = document.querySelector('[data-streaming-style-part="chat-scroll-container"]')
  if (!s) throw Error('Missing transcript scroller')
  const r = s.getBoundingClientRect(), x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2)
  let gestureAnchorKey
  const anchor = (key = gestureAnchorKey) => {
    for (const node of s.querySelectorAll('[data-message-key]')) {
      const rect = node.getBoundingClientRect()
      const nodeKey = node.getAttribute('data-message-key')
      if (key !== undefined ? nodeKey === key : rect.bottom > r.top && rect.top < r.bottom)
        return { key: nodeKey, top: rect.top, bottom: rect.bottom }
    }
    return null
  }
  window.__heavyWheel = null; window.__heavyScrollEvents = []
  const observe = event => {
    if (window.__heavyScrollEvents.length < 64) window.__heavyScrollEvents.push({
      time: event.timeStamp, top: s.scrollTop, height: s.scrollHeight, anchor: anchor(),
    })
  }
  const wheel = event => {
    const initialAnchor = anchor()
    gestureAnchorKey = initialAnchor?.key
    const chain = []
    for (let node = event.target; node && node !== s && chain.length < 8; node = node.parentElement)
      chain.push({ tag: node.tagName, top: node.scrollTop, height: node.scrollHeight, client: node.clientHeight, overflowY: getComputedStyle(node).overflowY })
    window.__heavyWheel = { trusted: event.isTrusted, deltaY: event.deltaY, time: event.timeStamp,
      top: s.scrollTop, height: s.scrollHeight, anchor: initialAnchor, chain }
  }
  s.addEventListener('wheel', wheel, { once: true, passive: true })
  s.addEventListener('scroll', observe, { passive: true })
  window.__heavyStopScrollProbe = () => { s.removeEventListener('wheel', wheel); s.removeEventListener('scroll', observe) }
  const target = document.elementFromPoint(x, y)
  return { top: s.scrollTop, height: s.scrollHeight, client: s.clientHeight, x, y, anchor: anchor(),
    target: { tag: target?.tagName, editable: Boolean(target?.closest('[contenteditable="true"],textarea,input')) } }
}

export function packagedExport(source, name) {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw Error('Invalid export name')
  const block = source.slice(source.lastIndexOf('export {'))
  const match = block.match(new RegExp('\\b' + name + '\\s+as\\s+([\\w$]+)\\s*[,}]'))
  if (!match && new RegExp('[{,]\\s*' + name + '\\s*[,}]').test(block)) return name
  if (!match) throw Error('Missing packaged export: ' + name)
  return match[1]
}

export function percentile(values, p) {
  if (!values.length) return null
  const sorted = values.slice().sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]
}

export function installScopedRuntimeHandler(ipc, channel, handler, belongs) {
  const original = ipc._invokeHandlers.get(channel)
  if (original) {
    ipc.removeHandler(channel)
    ipc.handle(channel, (event, request) => belongs(request) ? handler(event, request) : original(event, request))
    return () => { ipc.removeHandler(channel); ipc.handle(channel, original) }
  }
  const listeners = ipc.listeners(channel)
  if (!listeners.length) throw Error('Missing production channel: ' + channel)
  ipc.removeAllListeners(channel)
  ipc.on(channel, (event, request) => {
    if (belongs(request)) handler(event, request)
    else for (const listener of listeners) listener.call(ipc, event, request)
  })
  return () => { ipc.removeAllListeners(channel); for (const listener of listeners) ipc.on(channel, listener) }
}

// Serialized into the isolated application's main process. Only synthetic
// runtime lifecycle IPC is substituted. Journal/resume/hydration stay real.
export async function installSyntheticRuntime(config, installBoundary) {
  const require = process.mainModule.require.bind(process.mainModule)
  const e = require('electron'), fs = require('node:fs'), path = require('node:path')
  const { createHash } = require('node:crypto')
  if (!e.app.isPackaged || !process.env.RADIUS_HOME?.startsWith(process.cwd() + '/'))
    throw Error('Disposable packaged app required')
  const chunks = path.join(e.app.getAppPath(), 'out/main/chunks')
  const matches = fs.readdirSync(chunks).filter(name => /^chat-turn-service-[\w-]+\.js$/.test(name))
  if (matches.length !== 1) throw Error('Ambiguous service chunk')
  // Inspector evaluations have no dynamic-import callback. Use the app's own
  // module loader (this exact Electron lane supports synchronous ESM require).
  const module = require(path.join(chunks, matches[0]))
  const journal = module.chatTurnService?.journal
  if (!journal?.appendEvents || !journal?.readEventsAfter) throw Error('Production journal unavailable')
  const turns = new Map(), restores = [], ids = new Set(config.conversationIds)
  const activeIds = new Set(config.activeConversationIds ?? config.conversationIds)
  if (!activeIds.size || [...activeIds].some(id => !ids.has(id))) throw Error('Invalid active conversation subset')
  const historyCount = id => config.historyTurnsByConversation?.[id] ?? config.historyTurnsPerConversation
  let subscription = 0, timer, tick = 0, startedAt, finishedAt
  const lag = []
  const cleanup = () => { clearTimeout(timer); journal.flushAll(); for (const restore of restores.splice(0).reverse()) restore() }
  globalThis.__heavyRuntime = { cleanup }
  const stable = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  const canonical = (turn, kind, payload = {}) => ({ protocol: 'radius.agent.event', version: 1,
    eventId: `${turn.id}:${++turn.seq}`, conversationId: turn.conversationId, turnId: turn.id,
    runId: turn.requestId, seq: turn.seq, createdAt: 1800000000000 + turn.seq, kind, source: 'pi', payload })
  function emit(turn, kind, payload) {
    const event = canonical(turn, kind, payload)
    journal.appendEvents([event])
    turn.digest.update(stable(event) + '\n')
    for (const sender of new Set([turn.sender, ...turn.subscribers.values()])) {
      if (!sender.isDestroyed()) sender.send('browser-shell:chat.turn.events:' + turn.id, { turnId: turn.id, events: [event] })
    }
  }
  function install(name, handler) {
    restores.push(installBoundary(e.ipcMain, 'browser-shell:chat.turn.' + name, handler,
      request => ids.has(request?.conversationId) || turns.has(request?.turnId)))
  }
  install('start', (event, request) => {
    if (!activeIds.has(request.conversationId)) throw Error('Conversation is not in the active stream profile')
    if ([...turns.values()].some(turn => turn.conversationId === request.conversationId)) throw Error('Duplicate synthetic start')
    const id = request.conversationId + '-live', turn = { id, conversationId: request.conversationId,
      requestId: request.requestId, sender: event.sender, subscribers: new Map(), seq: 0,
      digest: createHash('sha256'), continued: false, ended: false, segmentText: '' }
    turns.set(id, turn)
    journal.createTurn({ id, conversationId: turn.conversationId, requestId: turn.requestId,
      model: 'synthetic-replay', status: 'running', activeTurnIndex: historyCount(turn.conversationId), createdAt: 1800000010000 })
    return { ok: true, turnId: id, requestId: request.requestId, activeTurnIndex: historyCount(turn.conversationId), events: [] }
  })
  install('continue', (_event, request) => { turns.get(request.turnId).continued = true; return { ok: true } })
  install('subscribe', (event, request) => {
    const turn = turns.get(request.turnId), id = 'heavy-sub-' + ++subscription
    if (!turn || turn.ended) return { ok: true, active: false }
    turn.subscribers.set(id, event.sender)
    return { ok: true, active: true, subscriptionId: id }
  })
  install('unsubscribe', (_event, request) => { turns.get(request.turnId)?.subscribers.delete(request.subscriptionId); return { ok: true } })
  install('control-attach', () => ({ ok: true, active: true, attachmentId: 'synthetic-no-browser-authority' }))
  install('control-detach', () => ({ ok: true }))
  install('active-for-conversation', (_event, request) => {
    const turn = [...turns.values()].find(turn => turn.conversationId === request.conversationId && !turn.ended)
    return { ok: true, turnId: turn?.id ?? null, requestId: turn?.requestId ?? null,
      activeTurnIndex: turn ? historyCount(turn.conversationId) : null }
  })
  const fixture = globalThis.__heavyRuntime = {
    journal,
    async seed(conversationId) {
      if (!ids.has(conversationId)) throw Error('Foreign conversation')
      for (let index = 0; index < historyCount(conversationId); index++) {
        const turn = { id: `${conversationId}-history-${index}`, conversationId, requestId: `${conversationId}-history-${index}`, seq: 0 }
        journal.createTurn({ id: turn.id, conversationId, requestId: turn.requestId,
          model: 'synthetic-replay', status: 'running', activeTurnIndex: index, createdAt: 1800000000000 + index })
        journal.appendEvents([canonical(turn, 'turn.started'), canonical(turn, 'message.completed',
          { itemId: 'answer', text: `History ${index}: ` + 'historical text '.repeat(260) }), canonical(turn, 'turn.completed')])
        journal.completeTurn(turn.id, 'completed', undefined, 1800000000000 + index + 1)
        if (index % 32 === 0) await new Promise(resolve => setImmediate(resolve))
      }
      journal.flushAll()
      return journal.countConversationTurns(conversationId)
    },
    start() {
      if (startedAt || turns.size !== activeIds.size || [...turns.values()].some(turn => !turn.continued))
        throw Error('All production transports must be attached before replay')
      startedAt = performance.now()
      for (const turn of turns.values()) { emit(turn, 'turn.started', {}); emit(turn, 'tool.started', { toolId: 'read', toolName: 'Read' }) }
      function pump() {
        tick++
        lag.push(Math.max(0, performance.now() - startedAt - tick * 1000 / config.hz))
        for (const turn of turns.values()) {
          const index = config.conversationIds.indexOf(turn.conversationId)
          const tool = tick % 4 === 0
          const text = ` H${index}Tick${tick}End ` + 's'.repeat(240)
          if (!tool) turn.segmentText += text
          emit(turn, tool ? 'tool.output.delta' : 'message.delta', {
            ...(tool ? { toolId: 'read' } : { itemId: 'answer-' + Math.floor((tick - 1) / 64) }), text,
          })
          // Completion replaces accumulated deltas with the provider's full
          // message. Bounded segments also avoid exceeding per-item limits.
          if (tick % 64 === 0) {
            emit(turn, 'message.completed', { itemId: 'answer-' + Math.floor((tick - 1) / 64), text: turn.segmentText })
            turn.segmentText = ''
          }
        }
        if (tick < config.durationSeconds * config.hz) {
          timer = setTimeout(pump, Math.max(0, startedAt + (tick + 1) * 1000 / config.hz - performance.now()))
        } else {
          for (const turn of turns.values()) {
            emit(turn, 'tool.completed', { toolId: 'read', toolName: 'Read' })
            if (turn.segmentText) emit(turn, 'message.completed', {
              itemId: 'answer-' + Math.floor((tick - 1) / 64), text: turn.segmentText,
            })
            emit(turn, 'turn.completed', {})
            journal.completeTurn(turn.id, 'completed', undefined, 1800000020000)
            turn.ended = true
            for (const sender of new Set([turn.sender, ...turn.subscribers.values()]))
              if (!sender.isDestroyed()) sender.send('browser-shell:chat.turn.end:' + turn.id, { ok: true })
          }
          journal.flushAll(); finishedAt = performance.now()
        }
      }
      timer = setTimeout(pump, 1000 / config.hz)
      return true
    },
    state() { return { count: turns.size, continued: [...turns.values()].filter(turn => turn.continued).length,
      tick, startedAt, finishedAt, active: [...turns.values()].filter(turn => !turn.ended).length } },
    verify() {
      if (!finishedAt) throw Error('Replay not finished')
      return { ...this.state(), producerScheduleLatenessMs: lag, turns: [...turns.values()].map(turn => {
        const events = journal.getEventsAfter(turn.id, 0), hash = createHash('sha256')
        for (const [index, event] of events.entries()) {
          if (event.seq !== index + 1) throw Error('Sequence loss')
          hash.update(stable(event) + '\n')
        }
        const expected = turn.digest.digest('hex'), actual = hash.digest('hex')
        if (actual !== expected || events.length !== turn.seq) throw Error('Persisted output differs')
        return { conversationId: turn.conversationId, events: events.length, sha256: actual }
      }) }
    },
    cleanup,
  }
  return { installed: true, electron: process.versions.electron, productionJournal: Boolean(fixture.journal) }
}

export function packagedHeavyChatConfig(combined, lifecycle = false, longChatOnly = false) {
  assert.equal(typeof combined, 'boolean')
  assert.equal(typeof lifecycle, 'boolean')
  assert.equal(typeof longChatOnly, 'boolean')
  assert(!lifecycle || combined, 'Long lifecycle requires the complete combined workload')
  assert(!longChatOnly || (!combined && !lifecycle), 'Long chat-only control must exclude the combined workload')
  return { conversationIds: Array.from({ length: 8 }, (_, i) => `heavy-fixture-${i}`),
    historyTurnsPerConversation: 625, hz: 60, durationSeconds: lifecycle || longChatOnly ? 900 : combined ? 60 : 30,
    interactionCount: lifecycle || longChatOnly ? 421 : 16 }
}

/** Distinct durable conversations per cycle: never erase history or reuse a
 * previous journal merely to make the next open/stream/close cycle cheaper. */
export function packagedChatCycleConfig(cycle) {
  assert(Number.isSafeInteger(cycle) && cycle >= 0 && cycle < 3, 'Expected one of three bounded close cycles')
  const config = packagedHeavyChatConfig(false)
  return { ...config, cycle, conversationIds: config.conversationIds.map(id => `cycle-${cycle}-${id}`) }
}

/** Independent packaged comparisons, not replacements for the long primary
 * profiles. Conversation count, payload text, drafts, actions and duration stay
 * fixed; only the named axis changes relative to baseline. */
export function packagedChatAxisConfig(name) {
  const profiles = {
    baseline: [1000, 4, 20], 'history-100': [100, 4, 20], 'history-5000': [5000, 4, 20],
    'streams-1': [1000, 1, 20], 'streams-8': [1000, 8, 20],
    'rate-5': [1000, 4, 5], 'rate-60': [1000, 4, 60], 'all-high': [5000, 8, 60],
  }
  assert(typeof name === 'string' && Object.hasOwn(profiles, name), 'Unknown packaged chat axis profile')
  const [historyTurnsTotal, concurrentStreams, hz] = profiles[name]
  const conversationIds = Array.from({ length: 8 }, (_, i) => `heavy-fixture-${i}`)
  return { axisProfile: name, conversationIds, historyTurnsTotal, concurrentStreams,
    historyTurnsByConversation: Object.fromEntries(conversationIds.map((id, i) =>
      [id, Math.floor(historyTurnsTotal / 8) + (i < historyTurnsTotal % 8 ? 1 : 0)])),
    activeConversationIds: conversationIds.slice(0, concurrentStreams), hz,
    durationSeconds: 60, interactionCount: 16 }
}

export function packagedHistoryTurns(config, id) {
  assert(config.conversationIds.includes(id), 'Foreign history conversation')
  const count = config.historyTurnsByConversation?.[id] ?? config.historyTurnsPerConversation
  assert(Number.isSafeInteger(count) && count >= 0, 'Invalid history count')
  return count
}

/** Passive main-process getters: no renderer execution, focus, leases or policy changes. */
export function readHeavyChatHost(electron, window) {
  return { windowId: window.id, pid: window.webContents.getOSProcessId(),
    activeTabId: window.getActiveBrowserTabId(),
    // The same external replay also runs against the unmodified stable fork.
    // Absence is unavailable, not a zero measurement or a ready lifecycle.
    state: window.webContents.getRestorableHostState?.() ?? null,
    resource: window.webContents.getBrowserResourceState?.() ?? null,
    budget: electron.app.getBrowserResourceBudget?.() ?? null,
    tabs: window.getBrowserTabs().map(tab => ({ id: tab.id, discarded: tab.discarded, crashed: tab.crashed,
      pid: tab.webContents?.getOSProcessId() ?? 0 })) }
}

/** Closing membership and destroying a page are different: Undo Close may keep
 * a native live-restore entry. Observe it without waking renderer JavaScript. */
export function readRetainedClosedChatPages(electron, pageIds) {
  return pageIds.flatMap(pageId => {
    const contents = electron.webContents.fromId(pageId)
    if (!contents || contents.isDestroyed()) return []
    return [{ pageId, pid: contents.getOSProcessId(), url: contents.getURL(),
      resource: contents.getBrowserResourceState?.() ?? null }]
  })
}

export function hasClosedChatPagesSettled(cycles) {
  return cycles.length === 3 && cycles.every(cycle => cycle.passed === true &&
    cycle.closeSettlement?.allObservedPagesDestroyed === true)
}

/** Early diagnostic exits must never be promoted into workload acceptance. */
export function isHeavyChatAcceptance(report) {
  return report.heavyChat?.passed === true && report.heavyChat?.diagnosticOnly !== true &&
    report.diagnosticOnly !== true && report.manifest?.heapAllocationDiagnostic !== true &&
    report.manifest?.nativeMemoryDiagnostic !== true && report.manifest?.nativeHeapProfile !== true &&
    report.manifest?.chatTransportVolume !== true && !report.manifest?.chatAxisProfile &&
    report.comparisonOnly !== true && !report.heavyChat?.config?.axisProfile
}

export async function exercisePackagedHeavyChat({ evaluate, until, pause, report, save, sample, browserLoad, combinedLifecycle = false, longChatOnly = false, allocationProbe, axisProfile, closeCycle }) {
  assert(!allocationProbe || longChatOnly, 'Memory attribution must run as an explicit chat-only diagnostic')
  assert(!axisProfile || (!browserLoad && !combinedLifecycle && !longChatOnly && !allocationProbe), 'Axis comparisons must be separate from primary lifecycle and memory diagnostics')
  assert(closeCycle === undefined || (!browserLoad && !combinedLifecycle && !longChatOnly && !allocationProbe && !axisProfile), 'Close cycles require their own workload')
  const config = closeCycle !== undefined ? packagedChatCycleConfig(closeCycle)
    : axisProfile ? packagedChatAxisConfig(axisProfile) : packagedHeavyChatConfig(Boolean(browserLoad), combinedLifecycle, longChatOnly)
  const activeConversationIds = config.activeConversationIds ?? config.conversationIds
  const streamCount = activeConversationIds.length
  const result = report.heavyChat = { config, passed: false, steps: [], typing: [], switching: [], scrolling: [],
    inputPaths: { typing: 'webContents.sendInputEvent', scrolling: 'Three fixed -200px CDP wheel packets per gesture; trusted event-to-scroll anchor displacement; debugger detached after each check' },
    scope: 'Synthetic runtime lifecycle IPC; actual packaged journal, resume/hydration, streaming service, chat pages and native tab activation. Not a live provider, physical-input/presented-frame measurement, retirement or combined browser qualification.' }
  if (axisProfile) {
    report.comparisonOnly = true
    result.scope += ' Explicit 60-second independent-axis comparison; cannot satisfy the long primary profiles.'
  }
  const step = name => { result.steps.push({ name, at: new Date().toISOString() }); save(); log('heavy-chat:', name) }
  const main = body => evaluate(`(async()=>{const {e,w}=globalThis.__memoryFixture;${body}})()`)
  const host = script => main(`return w.webContents.executeJavaScript(${JSON.stringify(script)});`)
  const page = (id, script) => main(`return e.webContents.fromId(${id}).executeJavaScript(${JSON.stringify(script)});`)
  const tabs = []
  const attachedDebuggers = new Set()
  let selectedTab
  let replayStarted
  if (longChatOnly) {
    result.hostObservations = []
    result.scope += ' Explicit 900-second chat-only control, with the combined profile\'s history, stream rate and interaction count but without extra browser Spaces, documents or media.'
  }
  if (combinedLifecycle) {
    assert.equal(typeof browserLoad.observeLifecycle, 'function')
    assert.equal(typeof browserLoad.verifyLifecycle, 'function')
    result.scope += ' Explicit 900-second continuous-stream combined lifecycle control; repeated turns/cycles, complete attachment/selection restoration and physical-frame acceptance remain separate gates.'
  }
  try {
    await until('heavy chat test bridge', () => host('Boolean(window.__browserShellBenchmark?.seedChatConversation)'))
    result.runtime = await evaluate(`(${installSyntheticRuntime.toString()})(${JSON.stringify(config)},(${installScopedRuntimeHandler.toString()}))`)
    assert.match(result.runtime.electron, /^45\./)
    step('runtime-boundary-installed')
    const modules = await main(`const fs=process.mainModule.require('node:fs'),p=process.mainModule.require('node:path');
      const dir=p.join(e.app.getAppPath(),'out/renderer/assets');
      const select=(prefix,name)=>{const matches=fs.readdirSync(dir).filter(n=>n.startsWith(prefix+'-')&&n.endsWith('.js'));
        if(matches.length!==1)throw Error('Ambiguous '+prefix);return {file:matches[0],exportName:(${packagedExport.toString()})(fs.readFileSync(p.join(dir,matches[0]),'utf8'),name)}};
      return {service:select('browser-shell-queued-messages-store','BrowserShellStreamingSessionService'),
        context:select('renderer-window-context-store','getBrowserShellChatContext'),store:select('renderer-chat-host-store','rendererChatHostStore')};`)
    await host(`(async()=>{const m=${JSON.stringify(modules)};window.__heavyHost={};for(const [key,v]of Object.entries(m))window.__heavyHost[key]=(await import('./assets/'+v.file))[v.exportName];window.__heavyHost.failures=[];return true})()`)
    for (const [index, conversationId] of config.conversationIds.entries()) {
      const historyTurns = packagedHistoryTurns(config, conversationId)
      const count = await main(`return __heavyRuntime.seed(${JSON.stringify(conversationId)});`)
      assert.equal(count, historyTurns)
      const tabId = await host(`(()=>{const tab=window.webContents.createTab({url:'about:blank',active:true,reusePrewarmed:false});window.__browserShellBenchmark.seedChatConversation({browserTabId:tab.id,conversationId:${JSON.stringify(conversationId)},label:'Heavy chat ${index}'});window.webContents.fromId(tab.id).loadURL(${JSON.stringify('radius://chat/?id=' + conversationId)});return tab.id})()`)
      const pageId = await until('chat page ' + index, () => main(`return e.webContents.getAllWebContents().find(c=>c.getURL()===${JSON.stringify('radius://chat/?id=' + conversationId)})?.id;`))
      await until('composer ' + index, () => page(pageId, `Boolean(document.querySelector('[contenteditable="true"]'))`))
      const scope = await until('conversation context ' + index, () => host(`(()=>{const h=window.__heavyHost;const entry=Object.entries(h.store.getSnapshot().conversationsByScopeId).find(([,cs])=>cs.some(c=>c.id===${JSON.stringify(conversationId)}));return entry&&h.context(entry[0],${JSON.stringify(conversationId)})&&entry[0]})()`))
      const seeded = await host(`(()=>{const h=window.__heavyHost,scope=${JSON.stringify(scope)},id=${JSON.stringify(conversationId)};
        h.service.getOrCreateSession(scope,id);h.service.setMessages(scope,id,Array.from({length:${historyTurns * 2}},(_,i)=>({id:id+'-message-'+i,role:i%2?'assistant':'user',
          metadata:{activeTurnIndex:i>>1,turnId:id+'-history-'+(i>>1)},parts:[{type:'text',text:i%2?'History '+(i>>1)+': '+'historical text '.repeat(260):'Question '+(i>>1)}]})));
        return h.service.getSession(scope,id).state.messages.length})()`)
      assert.equal(seeded, historyTurns * 2)
      const draft = `Surface ${index} draft ` + 'draft '.repeat(5500)
      await page(pageId, `(()=>{const input=document.querySelector('[contenteditable="true"]');input.focus();document.execCommand('selectAll');document.execCommand('insertText',false,${JSON.stringify(draft)});return input.textContent})()`)
      await until('long draft ' + index, async () => await page(pageId, `document.querySelector('[contenteditable="true"]')?.textContent`) === draft)
      tabs.push({ tabId, pageId, conversationId, scope, draft })
      step('seeded-chat-' + index)
    }
    result.history = { totalTurns: config.conversationIds.reduce((n, id) => n + packagedHistoryTurns(config, id), 0), conversations: tabs.length, rendererHistorySeed: 'real service setMessages API, not a startup persistence test' }
    await browserLoad?.prepare()
    await sample('heavy-chat-seeded')
    for (const tab of tabs.filter(tab => activeConversationIds.includes(tab.conversationId))) await host(`(()=>{const h=window.__heavyHost;void h.service.sendMessage(${JSON.stringify(tab.scope)},${JSON.stringify(tab.conversationId)},
      {text:'Synthetic heavy replay: no external model call.'}).catch(error=>h.failures.push(String(error)));return true})()`)
    await until('attached streams', () => main(`const s=__heavyRuntime.state();return s.count===${streamCount}&&s.continued===${streamCount}&&s;`))
    await allocationProbe?.start({ chatPages: tabs.map(({ pageId, tabId, conversationId }) => ({ pageId, tabId, conversationId })) })
    await main('__heavyRuntime.start();return true;')
    replayStarted = performance.now()
    step(streamCount === 8 ? 'eight-streams-running' : `${streamCount}-streams-running`)
    for (let iteration = 0; iteration < config.interactionCount; iteration++) {
      if (allocationProbe && await allocationProbe.observe(performance.now() - replayStarted, { chatPageId: selectedTab?.pageId })) {
        result.diagnosticOnly = true
        step('memory-diagnostic-captured-not-a-workload-pass')
        return
      }
      if (longChatOnly) {
        // Match the combined profile's absolute two-second schedule. A slow
        // interaction must not shift every subsequent deadline later.
        await pause(Math.max(0, replayStarted + iteration * 2000 - performance.now()))
        if (iteration % 8 === 0) {
          const snapshot = await main(`return (${readHeavyChatHost.toString()})(e,w);`)
          result.hostObservations.push({ iteration, at: new Date().toISOString(), elapsedMs: performance.now() - replayStarted, ...snapshot })
          await sample('chat-only-long-' + iteration)
          step('chat-only-long-interaction-' + iteration)
        }
      }
      await browserLoad?.interleave(iteration)
      const tab = tabs[iteration % tabs.length], before = performance.now()
      selectedTab = tab
      result.pendingInteraction = { iteration, tabId: tab.tabId, phase: 'focus-command', at: new Date().toISOString() }
      save()
      await host(`window.__browserShellBenchmark.focusTab(${tab.tabId},{settleMs:0,forceFocus:true})`)
      result.pendingInteraction.phase = 'native-selection-confirmation'
      save()
      await until('native chat selected', () => host(`window.webContents.tabStripStore.getSnapshot().activeTabId===${tab.tabId}`))
      delete result.pendingInteraction
      result.switching.push({ iteration, automationRoundTripMs: performance.now() - before })
      assert.equal(await page(tab.pageId, `document.querySelector('[contenteditable="true"]')?.textContent`), tab.draft,
        'Surface-local draft must survive native tab switching')
      await page(tab.pageId, `(()=>{const input=document.querySelector('[contenteditable="true"]');input.focus();const range=document.createRange();range.selectNodeContents(input);range.collapse(false);const selection=getSelection();selection.removeAllRanges();selection.addRange(range);return true})()`)
      const activity = await main('return __heavyRuntime.state();')
      assert(activity.active === streamCount && activity.tick > 0 && !activity.finishedAt, 'Typing must overlap every configured stream')
      if (combinedLifecycle && iteration % 8 === 0) {
        await browserLoad.observeLifecycle(activity)
        await sample('combined-lifecycle-' + iteration)
        step('lifecycle-interaction-' + iteration)
      }
      const typingStart = performance.now()
      await main(`const c=e.webContents.fromId(${tab.pageId});c.sendInputEvent({type:'keyDown',keyCode:'X'});c.sendInputEvent({type:'char',keyCode:'x'});c.sendInputEvent({type:'keyUp',keyCode:'X'});return true;`)
      tab.draft += 'x'
      await until('typed text acknowledgment', async () => await page(tab.pageId, `document.querySelector('[contenteditable="true"]')?.textContent`) === tab.draft)
      result.typing.push({ iteration, tick: activity.tick, automationRoundTripToDomAckMs: performance.now() - typingStart })
      const scroll = await page(tab.pageId, `(${installTranscriptWheelProbe.toString()})()`)
      result.pendingScroll = { iteration, ...scroll }; save()
      assert(scroll.height > scroll.client, 'Historical transcript must really be scrollable')
      assert(scroll.top > 50, 'Need room to scroll upward before the wheel check')
      await main(`const d=e.webContents.fromId(${tab.pageId}).debugger;if(d.isAttached())throw Error('Unexpected existing debugger');d.attach('1.3');return true;`)
      attachedDebuggers.add(tab.pageId)
      for (let packet = 0; packet < 3; packet++) {
        await main(`await e.webContents.fromId(${tab.pageId}).debugger.sendCommand('Input.dispatchMouseEvent',{type:'mouseWheel',x:${scroll.x},y:${scroll.y},deltaX:0,deltaY:-200});return true;`)
        if (packet < 2) await pause(100)
      }
      const scrolled = await until('trusted upward gesture moves a stable message anchor', () => page(tab.pageId,
        `(${transcriptWheelResponse.toString()})(window.__heavyWheel,window.__heavyScrollEvents)`), 5000)
      await main(`e.webContents.fromId(${tab.pageId}).debugger.detach();return true;`)
      attachedDebuggers.delete(tab.pageId)
      const scrollEvents = await page(tab.pageId, 'window.__heavyStopScrollProbe();window.__heavyScrollEvents')
      result.scrolling.push({ iteration, before: scroll.top, after: scrolled.top, wheel: scrolled.wheel, scrollEvents })
      delete result.pendingScroll
      await pause(150)
      if (iteration === 7) await sample('heavy-chat-streaming')
      save()
    }
    step('typing-switching-and-scroll-completed-during-streams')
    await until('replay finished', () => main('return __heavyRuntime.state().finishedAt;'), combinedLifecycle || longChatOnly ? 180000 : 90000)
    result.replay = await main('return __heavyRuntime.verify();')
    assert.deepEqual(result.replay.turns.map(turn => turn.conversationId).sort(), [...activeConversationIds].sort(), 'Replay must contain exactly the configured active conversations')
    await sample('heavy-chat-streams-finished')
    await until('all real streaming sessions ended', () => host(`(()=>{const h=window.__heavyHost;return ${JSON.stringify(tabs.map(({scope,conversationId})=>({scope,conversationId})))}.every(t=>!h.service.isStreaming(t.scope,t.conversationId))})()`))
    result.failures = await host('window.__heavyHost.failures')
    assert.deepEqual(result.failures, [])
    step('all-real-streaming-sessions-ended')
    result.restoredDrafts = []
    for (const tab of tabs) {
      await host(`window.__browserShellBenchmark.focusTab(${tab.tabId},{settleMs:0})`)
      const text = await page(tab.pageId, `document.querySelector('[contenteditable="true"]')?.textContent`)
      assert.equal(text, tab.draft)
      // The user scrolled away from the tail. Explicitly return before testing
      // virtualized live output; an unmounted offscreen row is not output loss.
      await page(tab.pageId, `(()=>{const s=document.querySelector('[data-streaming-style-part="chat-scroll-container"]');s.scrollTop=s.scrollHeight;return true})()`)
      const finalTick = config.hz * config.durationSeconds
      const lastAssistantTick = finalTick % 4 === 0 ? finalTick - 1 : finalTick
      if (activeConversationIds.includes(tab.conversationId)) {
        await until('final assistant output reaches chat UI', () => page(tab.pageId,
          `document.body.textContent.includes('H${tabs.indexOf(tab)}Tick${lastAssistantTick}End')`))
      } else {
        await until('inactive conversation retains its historical response', () => page(tab.pageId,
          `document.body.textContent.includes(${JSON.stringify('History ' + (packagedHistoryTurns(config, tab.conversationId) - 1) + ':')})`))
      }
      result.restoredDrafts.push({ conversationId: tab.conversationId, chars: text.length })
    }
    result.metrics = { typingAutomationRoundTripP95Ms: percentile(result.typing.map(x=>x.automationRoundTripToDomAckMs),0.95),
      switchingAutomationRoundTripP95Ms: percentile(result.switching.map(x=>x.automationRoundTripMs),0.95) }
    await browserLoad?.verify()
    if (combinedLifecycle) await browserLoad.verifyLifecycle()
    if (closeCycle !== undefined) {
      // Release only the test producer's handlers/references. Do not evict the
      // real journal, clear product stores, request GC, or destroy renderers.
      await main('globalThis.__heavyRuntime.cleanup();delete globalThis.__heavyRuntime;return true;')
      await sample(`close-cycle-${closeCycle}-before-close`)
      const ids = tabs.map(tab => tab.tabId), pageIds = tabs.map(tab => tab.pageId)
      await host(`window.__browserShellBenchmark.closeTabs(${JSON.stringify(ids)})`)
      await host('delete window.__heavyHost;true')
      result.closeSettlement = await until('normal product close removes all replay tabs from the native model', () => main(`
        const ids=${JSON.stringify(ids)},pageIds=${JSON.stringify(pageIds)},remaining=w.getBrowserTabs().map(tab=>tab.id);
        if(ids.some(id=>remaining.includes(id)))return false;
        return {closedTabIds:ids,observedPageIds:pageIds,remainingTabIds:remaining};`))
      result.closeSettlement.sampleLabels = []
      result.closeSettlement.retainedPageObservations = []
      result.closeSettlement.scope = 'Normal product close, including its live Undo Close cache; distinct histories retained on disk; no forced GC or live-cache eviction. Membership closure is not page destruction or a memory-bound pass.'
      const closedAt = performance.now()
      for (const targetMs of [0, 15000, 30000, 60000]) {
        await pause(Math.max(0, closedAt + targetMs - performance.now()))
        const label = `close-cycle-${closeCycle}-idle-${targetMs / 1000}s`
        await sample(label)
        const pages = await main(`return (${readRetainedClosedChatPages.toString()})(e,${JSON.stringify(pageIds)});`)
        result.closeSettlement.retainedPageObservations.push({ targetMs, elapsedMs: performance.now() - closedAt, pages })
        result.closeSettlement.sampleLabels.push(label)
        save()
      }
      result.closeSettlement.allObservedPagesDestroyed = result.closeSettlement.retainedPageObservations.at(-1).pages.length === 0
    }
    result.passed = true
    step('journal-output-ui-and-drafts-verified')
  } catch (error) {
    result.failureHostObservation = await main(`return (${readHeavyChatHost.toString()})(e,w);`)
      .then(snapshot => ({ at: new Date().toISOString(), elapsedMs: replayStarted === undefined ? null : performance.now() - replayStarted, ...snapshot }))
      .catch(failure => ({ error: String(failure) }))
    save()
    await browserLoad?.diagnose()
    result.failureDiagnostic = await main(`const c=e.webContents.fromId(${selectedTab?.pageId ?? 0});return {runtime:globalThis.__heavyRuntime?.state?.(),
      page:c?{id:c.id,url:c.getURL(),focused:c.isFocused(),resource:c.getBrowserResourceState?.()??null,dom:await c.executeJavaScript(${JSON.stringify(`(()=>{const s=document.querySelector('[data-streaming-style-part="chat-scroll-container"]');return {visibility:document.visibilityState,width:innerWidth,height:innerHeight,wheel:window.__heavyWheel,scrollEvents:window.__heavyScrollEvents,scroll:s?{top:s.scrollTop,height:s.scrollHeight,client:s.clientHeight,rect:s.getBoundingClientRect().toJSON()}:null,tail:document.body.innerText.slice(-800)}})()`)} )}:null};`)
      .catch(failure => ({ error: String(failure) }))
    throw error
  } finally {
    await allocationProbe?.cleanup()
    await browserLoad?.cleanup()
    for (const id of attachedDebuggers) await main(`const d=e.webContents.fromId(${id})?.debugger;if(d?.isAttached())d.detach();return true;`).catch(() => {})
    await main('globalThis.__heavyRuntime?.cleanup();return true;').catch(() => {})
    save()
  }
}
