import assert from 'node:assert/strict'
import { log } from 'node:console'
import { performance } from 'node:perf_hooks'
import { Buffer } from 'node:buffer'
import { createSocket } from 'node:dgram'
import { networkInterfaces } from 'node:os'
/* global window, document, AudioContext, RTCPeerConnection, MediaStream, setInterval, clearInterval */

/** Runs inside a synthetic localhost page. No microphone, camera or external peers. */
export async function startLoopbackMedia(stunURL) {
  if (!/^stun:[\d.]+:\d+$/.test(stunURL)) throw Error('An explicit isolated IPv4 STUN fixture is required')
  if (window.__combinedMedia) throw Error('Media fixture already started')
  const canvas = document.querySelector('canvas'), context = canvas.getContext('2d')
  const audio = new AudioContext(), oscillator = audio.createOscillator(), destination = audio.createMediaStreamDestination()
  const state = window.__combinedMedia = { audio, oscillator, errors: [], phase: 'audio-resume' }
  oscillator.frequency.value = 440
  oscillator.connect(destination); oscillator.start(); await audio.resume()
  state.phase = 'capture-and-peer-setup'
  let tick = 0
  const timer = setInterval(() => {
    context.fillStyle = tick % 2 ? '#268040' : '#204080'; context.fillRect(0, 0, canvas.width, canvas.height)
    context.fillStyle = 'white'; context.font = '32px sans-serif'; context.fillText('Frame ' + tick++, 30, 80)
  }, 1000 / 30)
  const stream = canvas.captureStream(30)
  for (const track of destination.stream.getAudioTracks()) stream.addTrack(track)
  const configuration = { iceServers: [{ urls: stunURL }] }
  const sender = new RTCPeerConnection(configuration), receiver = new RTCPeerConnection(configuration)
  const errors = [], received = new MediaStream(), video = document.querySelector('video')
  Object.assign(state, { canvas, timer, stream, sender, receiver, video,
    errors, received, presentedFrames: 0, maxFrameCallbackGapMs: 0 })
  const toReceiver = [], toSender = []
  const transfer = (peer, pending, candidate) => {
    if (!candidate) return
    if (!peer.remoteDescription) pending.push(candidate)
    else peer.addIceCandidate(candidate).catch(e => errors.push(String(e)))
  }
  sender.onicecandidate = event => transfer(receiver, toReceiver, event.candidate)
  receiver.onicecandidate = event => transfer(sender, toSender, event.candidate)
  receiver.ontrack = event => received.addTrack(event.track)
  for (const track of stream.getTracks()) sender.addTrack(track, stream)
  state.phase = 'offer'
  await sender.setLocalDescription(await sender.createOffer())
  await receiver.setRemoteDescription(sender.localDescription)
  for (const candidate of toReceiver.splice(0)) await receiver.addIceCandidate(candidate)
  await receiver.setLocalDescription(await receiver.createAnswer())
  await sender.setRemoteDescription(receiver.localDescription)
  for (const candidate of toSender.splice(0)) await sender.addIceCandidate(candidate)
  state.phase = 'video-play'
  video.srcObject = received
  await video.play()
  let previous
  const onFrame = now => {
    if (previous !== undefined) state.maxFrameCallbackGapMs = Math.max(state.maxFrameCallbackGapMs, now - previous)
    previous = now; state.presentedFrames++
    state.callback = video.requestVideoFrameCallback(onFrame)
  }
  state.callback = video.requestVideoFrameCallback(onFrame)
  state.phase = 'ready'
  return true
}

/** Private fixture subset of RFC 8489 section 14.2, not a general STUN service. */
export function stunBindingResponse(request, address, port) {
  const octets = address.split('.').map(Number)
  if (request.length < 20 || request.length > 1024 || request.readUInt16BE(0) !== 1
    || request.readUInt16BE(2) + 20 !== request.length || request.readUInt32BE(4) !== 0x2112a442
    || octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)
    || !Number.isInteger(port) || port < 1 || port > 65535) return null
  const response = Buffer.alloc(32)
  request.copy(response, 0, 0, 20)
  response.writeUInt16BE(0x0101, 0); response.writeUInt16BE(12, 2)
  response.writeUInt16BE(0x0020, 20); response.writeUInt16BE(8, 22)
  response[25] = 1; response.writeUInt16BE(port ^ 0x2112, 26)
  octets.forEach((value, index) => { response[28 + index] = value ^ request[4 + index] })
  return response
}

export async function startLocalStunFixture(address) {
  address ??= Object.values(networkInterfaces()).flat().find(n => n.family === 'IPv4' && !n.internal)?.address
  assert(address, 'The isolated VM must have an IPv4 interface')
  const socket = createSocket('udp4'), state = { requests: 0, rejected: 0, sendErrors: 0 }
  socket.on('message', (message, remote) => {
    // Respond only to this machine, never expose an Internet-facing reflector.
    const response = remote.address === address ? stunBindingResponse(message, remote.address, remote.port) : null
    if (!response) { state.rejected++; return }
    state.requests++; socket.send(response, remote.port, remote.address, error => { if (error) state.sendErrors++ })
  })
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.bind(0, address, resolve) })
  return { url: `stun:${address}:${socket.address().port}`, state,
    close: () => new Promise(resolve => socket.close(resolve)) }
}

/** Observer failures must fail the test, never escape an EventEmitter callback. */
export function collectDownloadEvidence(snapshot, expectedPath, readFile, hashBytes) {
  const status = snapshot.state
  const result = { done: status !== 'active' && status !== 'paused', status }
  try {
    if (status !== 'completed') return result
    const savePath = snapshot.file?.savePath ?? snapshot.savePath ?? ''
    if (savePath !== expectedPath) return { ...result, error: 'Unexpected native snapshot download path', actualPath: savePath }
    const bytes = readFile(expectedPath)
    return { ...result, bytes: bytes.length, sha256: hashBytes(bytes) }
  } catch (error) { return { ...result, error: String(error) } }
}

export function installNativePreparationObserver(electron) {
  const prototype = electron.BrowserWindow.prototype, original = prototype.prepareBrowserWindowPresentation
  const records = []
  const describe = window => window.isDestroyed() ? { id: window.id, destroyed: true } : {
    id: window.id, loading: window.webContents.isLoading(), url: window.webContents.getURL(),
    activeTabId: window.getActiveBrowserTabId(), bounds: window.getMainWebContentsViewBounds(),
    presentation: window.getBrowserViewportPresentation(),
  }
  const wrapped = function (target, ...args) {
    const record = { at: Date.now(), before: { source: describe(this), target: describe(target) } }
    if (records.length < 512) records.push(record)
    const result = original.call(this, target, ...args)
    result.then(value => {
      record.value = value
      try { record.after = { source: describe(this), target: describe(target) } }
      catch (error) { record.observerError = String(error) }
    }, error => { record.error = String(error) })
    return result
  }
  prototype.prepareBrowserWindowPresentation = wrapped
  return { records, dispose() { if (prototype.prepareBrowserWindowPresentation === wrapped) prototype.prepareBrowserWindowPresentation = original } }
}

export async function readLoopbackMedia() {
  const m = window.__combinedMedia
  if (!m) throw Error('Media fixture is not running')
  m.lastStatsPhase = 'requested'
  const inbound = [...(await m.receiver.getStats()).values()].filter(s => s.type === 'inbound-rtp')
  m.lastStatsPhase = 'received'
  return { connection: m.receiver.connectionState, audioContext: m.audio.state,
    pip: document.pictureInPictureElement === m.video, paused: m.video.paused, currentTime: m.video.currentTime,
    presentedFrames: m.presentedFrames, maxFrameCallbackGapMs: m.maxFrameCallbackGapMs, errors: m.errors,
    inbound: inbound.map(s => ({ kind: s.kind, bytesReceived: s.bytesReceived, packetsLost: s.packetsLost,
      framesDecoded: s.framesDecoded, totalSamplesReceived: s.totalSamplesReceived, concealedSamples: s.concealedSamples })) }
}

export async function stopLoopbackMedia() {
  const m = window.__combinedMedia
  if (!m) return
  if (document.pictureInPictureElement) await document.exitPictureInPicture()
  clearInterval(m.timer); m.video?.cancelVideoFrameCallback(m.callback)
  for (const track of [...(m.stream?.getTracks() ?? []), ...(m.received?.getTracks() ?? [])]) track.stop()
  m.sender?.close(); m.receiver?.close(); m.oscillator.stop(); await m.audio.close()
  if (m.video) m.video.srcObject = null
  delete window.__combinedMedia
}

export function combinedPageHtml() {
  return '<!doctype html><meta charset="utf-8"><title>Combined local workload</title>' +
    '<style>body{font:16px system-ui;margin:20px}textarea{width:80%;height:100px}canvas,video{width:320px;height:180px}</style>' +
    '<h1>Isolated combined workload</h1><button id="media-start">Start loopback call</button><button id="pip-start">Picture in Picture</button><textarea id="document">Unsaved document draft</textarea>' +
    '<canvas width="640" height="360"></canvas><video muted playsinline></video>' +
    Array.from({ length: 500 }, (_, i) => '<p>Document row ' + i + ': deterministic browser workload text.</p>').join('')
}

export async function inspectDocumentExecution(contents, expected, timeoutMs = 2000) {
  if (!contents || contents.isDestroyed()) return { unavailable: 'destroyed' }
  const debuggerAPI = contents.debugger
  if (debuggerAPI.isAttached()) return { unavailable: 'debugger-already-attached' }
  let timer
  debuggerAPI.attach('1.3')
  try {
    return await Promise.race([
      debuggerAPI.sendCommand('Runtime.evaluate', { returnByValue: true,
        expression: `(()=>{const value=document.querySelector('#document')?.value;return {readyState:document.readyState,visibility:document.visibilityState,valueLength:value?.length,valueMatchesExpected:value===${JSON.stringify(expected)}}})()` }),
      new Promise(resolve => { timer = globalThis.setTimeout(() => resolve({ timeout: true }), timeoutMs) }),
    ])
  } finally { globalThis.clearTimeout(timer); if (debuggerAPI.isAttached()) debuggerAPI.detach() }
}

/** Failure-only causal probe, never an acceptance fallback or app workaround. */
export async function probeDocumentWithBackgroundLease(contents, expected, timeoutMs = 5000) {
  if (!contents || contents.isDestroyed()) return { unavailable: 'destroyed' }
  const lease = contents._acquireBackgroundRendering()
  let timer
  const startedAt = Date.now()
  const result = { released: false }
  try {
    result.nativeStateWithLease = contents.getBrowserResourceState()
    result.execution = await Promise.race([
      contents.executeJavaScript('document.querySelector("#document")?.value', false).then(value =>
        ({ responded: true, valueMatchesExpected: value === expected, valueLength: value?.length })),
      new Promise(resolve => { timer = globalThis.setTimeout(() => resolve({ timeout: true }), timeoutMs) }),
    ])
    result.elapsedMs = Date.now() - startedAt
  } finally {
    globalThis.clearTimeout(timer)
    result.released = contents._releaseBackgroundRendering(lease)
  }
  if (!result.released) throw Error('Diagnostic background rendering lease was not released')
  return result
}

/** Failure-only host probe. It never selects a Space or enables retirement. */
export async function probeHostWithBackgroundLease(contents, code, timeoutMs = 2000) {
  if (!contents || contents.isDestroyed()) return { unavailable: 'destroyed' }
  const lease = contents._acquireBackgroundRendering()
  const result = { released: false }, startedAt = Date.now()
  let timer
  try {
    result.stateWithLease = contents.getRestorableHostState()
    result.execution = await Promise.race([
      contents.executeJavaScript(code, false).then(value => ({ responded: true, value })),
      new Promise(resolve => { timer = globalThis.setTimeout(() => resolve({ timeout: true }), timeoutMs) }),
    ])
    result.elapsedMs = Date.now() - startedAt
  } finally {
    globalThis.clearTimeout(timer)
    result.released = contents._releaseBackgroundRendering(lease)
  }
  if (!result.released) throw Error('Diagnostic host rendering lease was not released')
  return result
}

export function combinedSpaceIndex(iteration, lifecycle = false) {
  assert(Number.isSafeInteger(iteration) && iteration >= 0)
  assert.equal(typeof lifecycle, 'boolean')
  // Visit every Space during warm-up, then keep four genuinely inactive for
  // longer than the production grace. Continue switching among the other
  // three Spaces (including the chat/media source) throughout the workload.
  return iteration % (lifecycle && iteration >= 30 ? 2 : 6) + 1
}

export function summarizeCombinedLifecycle(observations) {
  const checkpointed = new Map(), wakes = [], discardedTabs = new Set()
  let activeAfterGrace = false, stableCheckpoint = false
  for (const observation of observations) {
    if (observation.elapsedMs >= 660000 && observation.runtime.active === 8 && !observation.runtime.finishedAt)
      activeAfterGrace = true
    for (const host of observation.hosts) {
      for (const tab of host.tabs) if (tab.discarded) discardedTabs.add(tab.id)
      if (host.coldCandidate) {
        const first = checkpointed.get(host.windowId)
        if (host.state?.phase === 'checkpointed' && host.state.checkpointBytes > 0) {
          if (first === undefined) checkpointed.set(host.windowId, observation.elapsedMs)
          else if (observation.elapsedMs - first >= 15000) stableCheckpoint = true
        } else if (first !== undefined) wakes.push({ windowId: host.windowId, elapsedMs: observation.elapsedMs, phase: host.state?.phase ?? null })
      }
    }
  }
  return { activeAfterGrace, stableCheckpoint, checkpointedWindowIds: [...checkpointed.keys()],
    discardedTabIds: [...discardedTabs], unexpectedColdHostObservations: wakes }
}

/** Serialized into main; reads native state without waking any renderer. */
export function readCombinedLifecycleHosts(electron, spaces) {
  return spaces.map((space, index) => {
    const target = electron.BrowserWindow.fromId(space.windowId), contents = target.webContents
    return { windowId: target.id, coldCandidate: index >= 3, pid: contents.getOSProcessId(),
      state: contents.getRestorableHostState?.() ?? null, resource: contents.getBrowserResourceState?.() ?? null,
      tabs: target.getBrowserTabs().map(tab => ({ id: tab.id, discarded: tab.discarded,
        crashed: tab.crashed, pid: tab.webContents?.getOSProcessId() ?? 0 })) }
  })
}

export function createCombinedBrowserLoad({ evaluate, until, pause, url, report, save, sample, stun, collectNativeSample, combinedLifecycle = false, hostDeliveryDiagnostic = false, installDeliveryProbe, requireMemoryOptimizations = true }) {
  assert.equal(typeof requireMemoryOptimizations, 'boolean')
  if (!requireMemoryOptimizations) {
    assert.equal(report.manifest?.packageReceipt?.optimizationRole, 'baseline', 'Only an explicitly identified stable baseline may lack candidate APIs')
    assert.equal(hostDeliveryDiagnostic, false, 'Native activity attribution requires the candidate')
    report.comparisonOnly = true
  }
  assert(stun?.url, 'Combined call must use the isolated STUN helper without a privacy-policy override')
  if (hostDeliveryDiagnostic) assert.equal(typeof installDeliveryProbe, 'function')
  const result = report.combinedBrowser = { passed: false, spaces: [], switches: [], documents: [], mediaSamples: [],
    stun: stun.state, requireMemoryOptimizations,
    scope: 'Short combined functional load. Real Spaces, materialized native tabs, unsaved edits, native download and synthetic localhost WebRTC audio/video/PiP alongside chat replay. Not microphone/camera quality, physical pressure, retirement, frame-latency or full combined acceptance.' }
  const main = body => evaluate(`(async()=>{const {e,w}=globalThis.__memoryFixture;${body}})()`)
  const page = (id, script, gesture = false) => main(`return e.webContents.fromId(${id}).executeJavaScript(${JSON.stringify(script)},${gesture});`)
  let current, source, mediaPage, startedAt, downloadURL
  if (hostDeliveryDiagnostic) result.hostDeliveries = { observations: [],
    scope: 'Diagnostic JS delivery call counts and native protection snapshots; no payload retention, execution-policy override, acknowledgement timing or performance comparison.' }
  const snapshotDeliveries = async label => {
    if (!hostDeliveryDiagnostic) return
    const value = await main(`const probe=globalThis.__combinedHostDeliveries;if(!probe)return null;
      return {delivery:probe.snapshot(),hosts:${JSON.stringify(result.spaces)}.map(space=>{
        const c=e.BrowserWindow.fromId(space.windowId).webContents;
        return {windowId:space.windowId,state:c.getRestorableHostState(),resource:c.getBrowserResourceState()};})};`)
    assert(value, 'Host delivery observer disappeared')
    assert.equal(value.hosts.length, result.spaces.length)
    for (const host of value.hosts) {
      assert(Array.isArray(host.resource.pendingHostActivities), 'Runtime lacks native activity-kind diagnostics')
      assert.equal(host.resource.hasPendingHostActivity, host.resource.pendingHostActivities.length > 0)
    }
    result.hostDeliveries.observations.push({ at: new Date().toISOString(), label, ...value })
    save()
  }
  if (combinedLifecycle) result.lifecycle = { observations: [], policyModified: false,
    scope: '900-second combined continuous-stream control; four Spaces left inactive after warm-up, native-only passive observations, normal automatic budget and visibility grace. No forced retirement or metrics requests.' }
  const operation = name => { result.operation = { name, at: new Date().toISOString() }; save() }
  const documentPolicyCode = document => '(()=>{const d=window.webContents.fromId(' + document.tabId + ').getBrowserSurfaceDiagnostics();return {frozen:d.frozen,pageVisible:d.pageVisible,process:d.primaryMainFrameProcess,hiddenPriorityState:d.hiddenBackgroundPriorityBudgetState,hiddenPriorityApplies:d.hiddenBackgroundPriorityBudgetApplyCount,hiddenLifecycle:d.hiddenBackgroundLifecycle}})()'
  const documentMetadata = document => main(`const c=e.webContents.fromId(${document.pageId});if(!c||c.isDestroyed())return {unavailable:'destroyed'};
    const state={pid:c.getOSProcessId(),loading:c.isLoading(),loadingMainFrame:c.isLoadingMainFrame(),resource:c.getBrowserResourceState?.()??null};
    const owner=e.BrowserWindow.fromId(${document.windowId});
    state.host={pageId:owner.webContents.id,pid:owner.webContents.getOSProcessId(),loading:owner.webContents.isLoading(),resource:owner.webContents.getBrowserResourceState?.()??null,lifecycle:owner.webContents.getRestorableHostState?.()??null,presentation:owner.getBrowserViewportPresentation()};return state;`)
  const documentNative = async document => {
    const state = await documentMetadata(document)
    state.policy = await main(`return e.BrowserWindow.fromId(${document.windowId}).webContents.executeJavaScript(${JSON.stringify(documentPolicyCode(document))});`)
    assert.equal(state.policy.process.osProcessId, state.pid, 'Document diagnostics target the wrong process')
    return state
  }
  const select = async target => {
    if (current.windowId === target.windowId) return
    const before = performance.now()
    await main(`const source=e.BrowserWindow.fromId(${current.windowId});
      await e.ipcMain._invokeHandlers.get('browser-shell:spaces:switch')({sender:source.webContents,senderFrame:source.webContents.mainFrame},${JSON.stringify(target.spaceId)});
      if(source.getBrowserViewportPresentation().activeSourceWindowId!==${target.windowId})throw Error('Wrong native Space source');return true;`)
    current = target
    result.switches.push({ spaceId: target.spaceId, automationRoundTripMs: performance.now() - before })
  }
  const readMedia = async () => {
    const native = await main(`const c=e.webContents.fromId(${mediaPage});return {resource:c.getBrowserResourceState?.()??null,loading:c.isLoading(),loadingMainFrame:c.isLoadingMainFrame(),url:c.getURL(),pid:c.getOSProcessId()};`)
    const { resource } = native
    result.pendingMediaRead = { at: new Date().toISOString(), pageId: mediaPage, ...native }; save()
    const value = await page(mediaPage, `(${readLoopbackMedia.toString()})()`)
    assert.equal(value.connection, 'connected'); assert.equal(value.audioContext, 'running')
    assert.equal(value.pip, true); assert.equal(value.paused, false); assert.deepEqual(value.errors, [])
    if (requireMemoryOptimizations) assert(resource, 'Candidate native media diagnostics are required')
    if (resource) {
      assert(!resource.cannotDiscardReasons.includes("The user has edited the tab's content"), 'Media protection must not be confounded by an unsaved edit')
      assert(resource.cannotDiscardReasons.some(reason => /webrtc|picture.in.picture|playing|captur/i.test(reason)), 'Actual native media protection is required')
    }
    value.nativeResource = resource
    delete result.pendingMediaRead
    for (const kind of ['audio', 'video']) assert(value.inbound.some(s => s.kind === kind && s.bytesReceived > 0), kind + ' must actually arrive')
    result.mediaSamples.push({ at: new Date().toISOString(), ...value }); save(); return value
  }
  const initializeMedia = async id => {
    mediaPage = id
    const button = await page(id, `(()=>{const b=document.querySelector('#media-start');
      b.onclick=event=>{window.__mediaStart={trusted:event.isTrusted,active:navigator.userActivation.isActive};
        (${startLoopbackMedia.toString()})(${JSON.stringify(stun.url)}).then(()=>{window.__mediaStart.done=true},error=>{window.__mediaStart.error=String(error)});};
      const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`)
    await main(`const d=e.webContents.fromId(${id}).debugger;if(d.isAttached())throw Error('Unexpected existing debugger');d.attach('1.3');return true;`)
    try {
      await main(`const d=e.webContents.fromId(${id}).debugger;for(const type of ['mousePressed','mouseReleased'])await d.sendCommand('Input.dispatchMouseEvent',{type,x:${button.x},y:${button.y},button:'left',clickCount:1});return true;`)
      await until('trusted media start finishes', async () => {
        const value = await page(id, `(()=>{const m=window.__combinedMedia;return {start:window.__mediaStart,phase:m?.phase,audio:m?.audio.state,
          visibility:document.visibilityState,connection:m?.receiver?.connectionState,ice:m?.receiver?.iceConnectionState,
          video:m?.video?{readyState:m.video.readyState,paused:m.video.paused,time:m.video.currentTime,tracks:m.received.getTracks().map(t=>({kind:t.kind,readyState:t.readyState,muted:t.muted}))}:null}})()`)
        result.mediaSetup = value; save()
        return value.start?.done && value
      }, 15000)
      assert.equal(result.mediaSetup.start.trusted, true)
      assert.equal(result.mediaSetup.start.active, true)
      await until('loopback audio and video received', () => page(id, `(${readLoopbackMedia.toString()})().then(v=>v.connection==='connected'&&v.inbound.some(s=>s.kind==='audio'&&s.bytesReceived>0)&&v.inbound.some(s=>s.kind==='video'&&s.framesDecoded>0))`))
      const pipButton = await page(id, `(()=>{const b=document.querySelector('#pip-start');b.onclick=()=>{
        document.querySelector('video').requestPictureInPicture().catch(error=>{window.__pipError=String(error)});};
        const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`)
      await main(`const d=e.webContents.fromId(${id}).debugger;for(const type of ['mousePressed','mouseReleased'])await d.sendCommand('Input.dispatchMouseEvent',{type,x:${pipButton.x},y:${pipButton.y},button:'left',clickCount:1});return true;`)
      await until('trusted PiP click acknowledged', () => page(id, 'Boolean(document.pictureInPictureElement)'), 10000)
      await readMedia()
    } finally { await main(`const d=e.webContents.fromId(${id}).debugger;if(d.isAttached())d.detach();return true;`) }
  }
  return {
    async prepare() {
      await main(`globalThis.__combinedPreparationObserver=(${installNativePreparationObserver.toString()})(e);return true;`)
      source = await main(`const spaces=await w.webContents.executeJavaScript('window.browserShell.profiles.listSpaces()');
        if(spaces.length!==1||!spaces[0].id)throw Error('Fixture requires exactly one initial Space');return {windowId:w.id,spaceId:spaces[0].id};`)
      current = source; result.spaces.push(source)
      save()
      for (let index = 1; index < 7; index++) {
        const created = await main(`const source=e.BrowserWindow.fromId(${current.windowId});
          const created=await e.ipcMain._invokeHandlers.get('browser-shell:spaces:create')({sender:source.webContents,senderFrame:source.webContents.mainFrame},
          {profileId:'default',name:'Combined Space ${index}',color:'blue'},'combined-space-${index}');
          const windowId=source.getBrowserViewportPresentation().activeSourceWindowId;
          if(!windowId||windowId===source.id)throw Error('Space creation failed');return {spaceId:created.id,windowId};`)
        current = created; result.spaces.push(created)
        save()
        await until('combined Space product ready', () => main(`const target=e.BrowserWindow.fromId(${created.windowId});return !target.webContents.isLoading()&&await target.webContents.executeJavaScript('Boolean(document.querySelector("[data-native-browser-content-host]"))');`))
      }
      for (const [spaceIndex, space] of result.spaces.entries()) {
        await select(space)
        await until('Space command subscription', () => main(`return Boolean(globalThis.__commandObserver.token(e.BrowserWindow.fromId(${space.windowId})));`))
        const count = await main(`return e.BrowserWindow.fromId(${space.windowId}).getBrowserTabs().length;`)
        assert(count <= 10, 'Unexpected initial cardinality')
        for (let index = count; index < 10; index++) {
          const targetURL = url + 'combined?space=' + spaceIndex + '&tab=' + index
          const opened = await main(`return globalThis.__commandObserver.command(e.BrowserWindow.fromId(${space.windowId}),
            {type:'capability',capability:'tab-creation',command:'open',argument:{url:${JSON.stringify(targetURL)},active:true,focus:'page'}});`)
          assert(opened.tabId > 0, 'Product command must return a native tab')
          await until('product-created document ' + spaceIndex + ':' + index, () => main(`const t=e.BrowserWindow.fromId(${space.windowId}).getBrowserTab(${opened.tabId});
            return t&&!t.loading&&t.webContents?.getOSProcessId()>0&&t.url===${JSON.stringify(targetURL)};`))
        }
        const tabs = await main(`return e.BrowserWindow.fromId(${space.windowId}).getBrowserTabs().map(t=>({id:t.id,url:t.url}));`)
        assert.equal(tabs.length, 10)
        await until('all ten tabs materialized ' + spaceIndex, () => main(`return e.BrowserWindow.fromId(${space.windowId}).getBrowserTabs().every(t=>t.materialized&&!t.loading&&t.webContents?.getOSProcessId()>0);`), 120000)
        const browser = tabs.find(t => t.url.startsWith(url + 'combined'))
        assert(browser, 'Need a real browser document in each Space')
        await main(`const target=e.BrowserWindow.fromId(${space.windowId});return target.webContents.executeJavaScript('window.__browserShellBenchmark.focusTab(${browser.id},{settleMs:0,forceFocus:true})');`)
        const id = await main(`return e.BrowserWindow.fromId(${space.windowId}).getBrowserTab(${browser.id}).webContents.id;`)
        await until('document loaded', () => page(id, 'Boolean(document.querySelector("#document"))'))
        await page(id, 'document.querySelector("#document").focus()')
        await main(`const c=e.webContents.fromId(${id});c.sendInputEvent({type:'keyDown',keyCode:'X'});c.sendInputEvent({type:'char',keyCode:'x'});c.sendInputEvent({type:'keyUp',keyCode:'X'});return true;`)
        const draft = await until('native document edit acknowledged', () => page(id, '(()=>{const value=document.querySelector("#document").value;return value.includes("x")&&value})()'), 10000)
        result.documents.push({ pageId: id, tabId: browser.id, windowId: space.windowId, draft })
        log('combined: materialized Space', spaceIndex, 'tabs', tabs.length); save()
        if (spaceIndex === 0) {
          const mediaTab = tabs.find(t => t.url === url)
          assert(mediaTab, 'Keep the untouched original tab separate from edited documents')
          const mediaId = await main(`const target=e.BrowserWindow.fromId(${space.windowId});
            await target.webContents.executeJavaScript('window.__browserShellBenchmark.focusTab(${mediaTab.id},{settleMs:0,forceFocus:true})');
            const c=target.getBrowserTab(${mediaTab.id}).webContents;await c.loadURL(${JSON.stringify(url + 'combined?media')});return c.id;`)
          result.mediaPrivacyPolicy = await main(`return e.webContents.fromId(${mediaId}).session.getPrivacySecurityPrefs().webrtcIpHandlingPolicy;`)
          assert.equal(result.mediaPrivacyPolicy, 'default_public_interface_only')
          await initializeMedia(mediaId)
        }
      }
      result.materializedTabs = await main(`return ${JSON.stringify(result.spaces.map(s => s.windowId))}.reduce((n,id)=>n+e.BrowserWindow.fromId(id).getBrowserTabs().filter(t=>t.materialized).length,0);`)
      assert.equal(result.materializedTabs, 70)
      if (hostDeliveryDiagnostic) await main(`globalThis.__combinedHostDeliveries=(${installDeliveryProbe.toString()})(${JSON.stringify(result.spaces)}.map(space=>{
        const contents=e.BrowserWindow.fromId(space.windowId).webContents;return {windowId:space.windowId,contents,frame:contents.mainFrame};}));return true;`)
      await snapshotDeliveries('prepared')
      await readMedia()
      downloadURL = url + 'combined-download'
      await main(`const fs=process.mainModule.require('node:fs'),p=process.mainModule.require('node:path');
        const page=e.webContents.fromId(${mediaPage}),url=${JSON.stringify(downloadURL)};
        const directory=p.join(process.cwd(),'downloads');fs.mkdirSync(directory,{recursive:true});
        const previous=page.session.getDownloadPrefs();
        if(!page.session.setDownloadPrefs({defaultDirectory:directory,promptForDownload:false}))throw Error('Native download preferences rejected isolated directory');
        const state=globalThis.__combinedDownload={url,done:false,previous,snapshotSource:'native-session-snapshot'};
        if(typeof page.session.getDownloadSnapshots!=='function')throw Error('Required native download snapshots unavailable');
        state.session=page.session;state.listener=(_event,snapshot)=>{if(snapshot?.url!==url)return;
          Object.assign(state,(${collectDownloadEvidence.toString()})(snapshot,
            p.join(directory,'combined-download.bin'),fs.readFileSync,bytes=>process.mainModule.require('node:crypto').createHash('sha256').update(bytes).digest('hex')));};
        state.refresh=async()=>{for(const snapshot of await page.session.getDownloadSnapshots({rich:true}))state.listener(null,snapshot);};
        page.session.on('download-snapshot-updated',state.listener);return true;`)
      await select(source); await sample('combined-prepared'); log('combined: browser load prepared')
    },
    async interleave(iteration) {
      if (startedAt === undefined) {
        startedAt = performance.now()
        await main(`e.webContents.fromId(${mediaPage}).downloadURL(${JSON.stringify(downloadURL)});return true;`)
      }
      const remaining = startedAt + iteration * 2000 - performance.now()
      if (remaining > 0) await pause(remaining)
      operation('interleave-' + iteration + ':select-space')
      await select(result.spaces[combinedSpaceIndex(iteration, combinedLifecycle)])
      const document = result.documents.find(d => d.windowId === current.windowId)
      operation('interleave-' + iteration + ':document-read')
      assert.equal(await page(document.pageId, 'document.querySelector("#document").value'), document.draft)
      if (iteration % 4 === 0) { operation('interleave-' + iteration + ':media-read'); await readMedia() }
      operation('interleave-' + iteration + ':return-to-chat-space')
      await select(source)
      if (iteration % 4 === 0) await snapshotDeliveries('interleave-' + iteration)
      operation('interleave-' + iteration + ':complete')
    },
    async observeLifecycle(runtime) {
      assert(combinedLifecycle && startedAt !== undefined)
      // Native getters only: executing in a cold renderer would itself wake it.
      const hosts = await main(`return (${readCombinedLifecycleHosts.toString()})(e,${JSON.stringify(result.spaces)});`)
      const budget = await main('return e.app.getBrowserResourceBudget?.()??null;')
      if (requireMemoryOptimizations) {
        assert(budget?.automatic && budget.enabled, 'Keep the production automatic budget')
        assert(hosts.every(host => host.state && host.resource), 'Candidate lifecycle diagnostics are required')
      }
      result.lifecycle.observations.push({ at: new Date().toISOString(), elapsedMs: performance.now() - startedAt, runtime, budget, hosts })
      result.lifecycle.summary = summarizeCombinedLifecycle(result.lifecycle.observations)
      save()
    },
    async verifyLifecycle() {
      assert(combinedLifecycle)
      const summary = result.lifecycle.summary = summarizeCombinedLifecycle(result.lifecycle.observations)
      save()
      assert(summary.activeAfterGrace, 'Eight streams must remain active beyond the untouched-Space grace')
      if (!requireMemoryOptimizations) {
        result.lifecycle.qualification = 'unavailable-in-stable-baseline'
        result.lifecycle.passed = null
        save()
        return
      }
      assert(summary.discardedTabIds.length > 0, 'Require an observed native discard, not merely a budget attempt')
      assert(summary.checkpointedWindowIds.length > 0 && summary.stableCheckpoint, 'Require an actual stable cold UI checkpoint while output continues')
      assert.deepEqual(summary.unexpectedColdHostObservations, [], 'Background output must not repeatedly revive an untouched UI')
      result.lifecycle.passed = true
      save()
    },
    async verify() {
      await snapshotDeliveries('verify')
      operation('verify:media-read')
      const last = await readMedia(), first = result.mediaSamples[0]
      assert(last.presentedFrames > first.presentedFrames && last.currentTime > first.currentTime)
      for (const kind of ['audio', 'video']) assert(last.inbound.find(s => s.kind === kind).bytesReceived > first.inbound.find(s => s.kind === kind).bytesReceived)
      for (const document of result.documents) {
        // This is an explicit user return after passive cold observations.
        // Restore a retired host through normal Space activation before reading
        // its renderer-owned diagnostics and retained document draft.
        if (combinedLifecycle) await select(result.spaces.find(s => s.windowId === document.windowId))
        result.pendingDocumentRead = { pageId: document.pageId, tabId: document.tabId, windowId: document.windowId }
        operation('verify:document-' + document.windowId + ':native-state')
        result.pendingDocumentRead.native = await documentNative(document)
        operation('verify:document-' + document.windowId + ':value')
        assert.equal(await page(document.pageId, 'document.querySelector("#document").value'), document.draft)
        operation('verify:document-' + document.windowId + ':resource')
        document.resource = await main(`return e.webContents.fromId(${document.pageId}).getBrowserResourceState?.()??null;`)
        if (requireMemoryOptimizations) assert(document.resource, 'Candidate document protection diagnostics are required')
        if (document.resource) assert(document.resource.cannotDiscardReasons.includes("The user has edited the tab's content"))
        delete result.pendingDocumentRead
      }
      operation('verify:download')
      result.download = await until('real native download completed', () => main(`const d=globalThis.__combinedDownload;await d.refresh();return d.done&&{status:d.status,error:d.error,actualPath:d.actualPath,bytes:d.bytes,sha256:d.sha256,snapshotSource:d.snapshotSource};`))
      assert.equal(result.download.status, 'completed'); assert.equal(result.download.error, undefined)
      assert.equal(result.download.bytes, 4 * 1024 * 1024)
      const expected = await main(`return process.mainModule.require('node:crypto').createHash('sha256').update(Buffer.alloc(4*1024*1024,37)).digest('hex');`)
      assert.equal(result.download.sha256, expected)
      operation('verify:privacy')
      result.stun = { ...stun.state, scope: 'Same-VM IPv4 binding replies; no public STUN or policy override' }
      assert(result.stun.requests > 0); assert.equal(result.stun.sendErrors, 0)
      assert.equal(await main(`return e.webContents.fromId(${mediaPage}).session.getPrivacySecurityPrefs().webrtcIpHandlingPolicy;`), result.mediaPrivacyPolicy)
      if (combinedLifecycle) await select(source)
      result.passed = true; operation('verify:complete'); log('combined: media, download, documents and switching verified')
    },
    async diagnose() {
      // Preserve actual discard/checkpoint state before any renderer-side
      // failure probe, debugger attachment, background lease or cleanup.
      // A UI timeout must not leave the last native snapshot minutes old.
      if (combinedLifecycle) {
        try {
          const snapshot = await main(`return {runtime:globalThis.__heavyRuntime?.state?.(),
            budget:e.app.getBrowserResourceBudget?.()??null,
            hosts:(${readCombinedLifecycleHosts.toString()})(e,${JSON.stringify(result.spaces)})};`)
          result.lifecycle.failureObservation = { at: new Date().toISOString(),
            elapsedMs: startedAt === undefined ? null : performance.now() - startedAt, ...snapshot }
        } catch (error) { result.lifecycle.failureSnapshotError = String(error) }
        save()
      }
      if (result.pendingDocumentRead) {
        const document = result.documents.find(d => d.pageId === result.pendingDocumentRead.pageId)
        if (result.operation.name.endsWith(':native-state')) {
          // Do not retry the same stalled host renderer before recording its
          // native identity. This branch must work even if the policy read never replied.
          result.hostFailureMetadata = await documentMetadata(document).catch(error => ({ error: String(error) }))
          const host = result.hostFailureMetadata.host
          if (host?.pid > 0 && collectNativeSample) {
            result.hostNativeSample = await collectNativeSample(host.pid, 'host').catch(error => ({ error: String(error) }))
          }
          result.hostBackgroundLeaseProbe = await main(`return (${probeHostWithBackgroundLease.toString()})(e.BrowserWindow.fromId(${document.windowId}).webContents,${JSON.stringify(documentPolicyCode(document))});`).catch(error => ({ error: String(error) }))
          result.hostStateAfterLease = await documentMetadata(document).catch(error => ({ error: String(error) }))
          save()
        } else {
          result.documentFailureState = await documentNative(document).catch(error => ({ error: String(error) }))
          if (result.documentFailureState.pid > 0 && collectNativeSample) {
            result.documentNativeSample = await collectNativeSample(result.documentFailureState.pid, 'document').catch(error => ({ error: String(error) }))
          }
          // Capture native scheduling before attaching: a debugger can change it.
          result.documentRendererDiagnostic = await main(`return (${inspectDocumentExecution.toString()})(e.webContents.fromId(${document.pageId}),${JSON.stringify(document.draft)});`).catch(error => ({ error: String(error) }))
          result.documentStateAfterDebugger = await documentNative(document).catch(error => ({ error: String(error) }))
          result.documentBackgroundLeaseProbe = await main(`return (${probeDocumentWithBackgroundLease.toString()})(e.webContents.fromId(${document.pageId}),${JSON.stringify(document.draft)});`).catch(error => ({ error: String(error) }))
          result.documentStateAfterLease = await documentNative(document).catch(error => ({ error: String(error) }))
          save()
        }
      }
      result.preparationTrace = await main('return globalThis.__combinedPreparationObserver?.records;').catch(error => ({ error: String(error) }))
      result.download = await main(`const d=globalThis.__combinedDownload;if(d)await d.refresh();return d?{done:d.done,status:d.status,error:d.error,actualPath:d.actualPath,bytes:d.bytes,sha256:d.sha256,snapshotSource:d.snapshotSource}:null;`).catch(error => ({ error: String(error) }))
      if (mediaPage) {
        result.mediaFailureState = await main(`const c=e.webContents.fromId(${mediaPage});return c?{pid:c.getOSProcessId(),loading:c.isLoading(),loadingMainFrame:c.isLoadingMainFrame(),url:c.getURL(),resource:c.getBrowserResourceState?.()??null}:null;`).catch(error => ({ error: String(error) }))
        // Only after failure: bypass executeJavaScript's loading gate to tell
        // an unresponsive renderer from a pending page getStats() or load wait.
        // Never displace an existing debugger, and bound/detach our own probe.
        result.mediaRendererDiagnostic = await main(`const c=e.webContents.fromId(${mediaPage});if(!c||c.isDestroyed())return {unavailable:'destroyed'};
          const d=c.debugger;if(d.isAttached())return {unavailable:'debugger-already-attached'};
          let timer;d.attach('1.3');try{return await Promise.race([
            d.sendCommand('Runtime.evaluate',{returnByValue:true,expression:'(()=>{const m=window.__combinedMedia;return {readyState:document.readyState,visibility:document.visibilityState,phase:m?.phase,statsPhase:m?.lastStatsPhase,connection:m?.receiver?.connectionState,presentedFrames:m?.presentedFrames,currentTime:m?.video?.currentTime,paused:m?.video?.paused}})()'}),
            new Promise(resolve=>{timer=setTimeout(()=>resolve({timeout:true}),2000)})]);
          }finally{clearTimeout(timer);if(d.isAttached())d.detach();}`).catch(error => ({ error: String(error) }))
      }
      save()
    },
    async cleanup() {
      if (hostDeliveryDiagnostic) {
        await snapshotDeliveries('cleanup').catch(error => { result.hostDeliveries.error = String(error) })
        await main('globalThis.__combinedHostDeliveries?.cleanup();delete globalThis.__combinedHostDeliveries;return true;').catch(error => { result.hostDeliveries.cleanupError = String(error) })
      }
      await main('globalThis.__combinedPreparationObserver?.dispose();return true;').catch(error => { result.cleanupError = String(error) })
      if (mediaPage) await page(mediaPage, `(${stopLoopbackMedia.toString()})()`).catch(error => { result.cleanupError = String(error) })
      await main(`const d=globalThis.__combinedDownload;if(d){d.session.removeListener('download-snapshot-updated',d.listener);
        if(!d.session.setDownloadPrefs({defaultDirectory:d.previous.defaultDirectory,promptForDownload:d.previous.promptForDownload}))throw Error('Could not restore fixture download preferences');}
        delete globalThis.__combinedDownload;return true;`).catch(error => { result.cleanupError = String(error) })
      save()
    },
  }
}
