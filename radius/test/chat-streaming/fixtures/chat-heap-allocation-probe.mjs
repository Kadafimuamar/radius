import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { setTimeout, clearTimeout } from 'node:timers'

/** Serialized into the owned app main process; never exports heap objects to its inspector. */
export async function installChatHeapProbe(contents, directory, fs, createHash, limits = {}) {
  const client = contents.debugger
  if (client.isAttached()) throw Error('Refusing to replace an existing debugger')
  const filePrefix = limits.filePrefix ?? 'chat-host'
  if (!['chat-host', 'chat-page'].includes(filePrefix)) throw Error('Invalid owned capture prefix')
  const maxSnapshotBytes = limits.maxSnapshotBytes ?? 512 * 1024 ** 2
  const timeoutMs = limits.timeoutMs ?? 120000
  const commandTimeoutMs = limits.commandTimeoutMs ?? 5000
  const command = async (method, params) => {
    let timer
    try {
      return await Promise.race([
        client.sendCommand(method, params),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error(method + ' command timeout')), commandTimeoutMs) }),
      ])
    } finally { clearTimeout(timer) }
  }
  let attached = false, sampling = false, disposed = false
  const assertOpen = () => {
    if (disposed || !sampling || !client.isAttached()) throw Error('Heap probe is not active')
    if (fs.existsSync(directory + '/abort.json')) throw Error('Host storage reserve abort')
  }
  const path = (label, suffix) => {
    if (!/^[a-z0-9-]+$/.test(label)) throw Error('Invalid owned capture label')
    return directory + '/' + filePrefix + '-' + label + suffix
  }
  const dispose = async () => {
    if (disposed) return
    disposed = true
    try {
      if (sampling && client.isAttached()) await command('HeapProfiler.stopSampling')
    } finally {
      sampling = false
      if (attached && client.isAttached()) client.detach()
      attached = false
    }
  }
  try {
    client.attach('1.3'); attached = true
    await command('HeapProfiler.enable')
    await command('HeapProfiler.startSampling', { samplingInterval: 32768 })
    sampling = true
  } catch (error) {
    await dispose()
    throw error
  }
  return {
    pid: contents.getOSProcessId(),
    async heapUsage() { assertOpen(); return command('Runtime.getHeapUsage') },
    async sample(label) {
      assertOpen()
      const heap = await command('Runtime.getHeapUsage')
      const { profile } = await command('HeapProfiler.getSamplingProfile')
      if (!profile?.head || !Array.isArray(profile.samples)) throw Error('Missing allocation profile')
      const bytes = Buffer.from(JSON.stringify({ at: new Date().toISOString(), heap, profile }))
      if (bytes.length > 64 * 1024 ** 2) throw Error('Allocation profile exceeded capture cap')
      const file = path(label, '.heapprofile.json')
      fs.writeFileSync(file, bytes, { flag: 'wx' })
      return { file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), heap }
    },
    async snapshot(label) {
      assertOpen()
      const file = path(label, '.heapsnapshot'), partial = file + '.partial'
      const fd = fs.openSync(partial, 'wx'), hash = createHash('sha256')
      let bytes = 0, failure, timer
      const receive = (_event, method, params) => {
        if (method !== 'HeapProfiler.addHeapSnapshotChunk' || failure) return
        try {
          assertOpen()
          if (typeof params.chunk !== 'string') throw Error('Invalid heap snapshot chunk')
          const chunk = Buffer.from(params.chunk)
          if (bytes + chunk.length > maxSnapshotBytes) throw Error('Heap snapshot exceeded capture cap')
          let written = 0
          while (written < chunk.length) {
            const count = fs.writeSync(fd, chunk, written, chunk.length - written)
            if (!count) throw Error('Heap snapshot write made no progress')
            written += count
          }
          hash.update(chunk); bytes += chunk.length
        } catch (error) { failure = error }
      }
      client.on('message', receive)
      try {
        await Promise.race([
          client.sendCommand('HeapProfiler.takeHeapSnapshot', { reportProgress: false }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Heap snapshot capture timeout')), timeoutMs) }),
        ])
        if (failure) throw failure
        if (!bytes) throw Error('Empty heap snapshot')
        fs.fsyncSync(fd)
      } catch (error) {
        // Detach before closing the stream after a timeout. A partial capture
        // remains explicitly partial and is never promoted into evidence.
        if (attached && client.isAttached()) client.detach()
        attached = false; sampling = false
        throw error
      } finally {
        clearTimeout(timer)
        client.removeListener('message', receive)
        fs.closeSync(fd)
      }
      fs.renameSync(partial, file)
      return { file, bytes, sha256: hash.digest('hex') }
    },
    dispose,
  }
}

/** Attach only between interaction cycles: the wheel probe owns the page
 * debugger during each gesture. This is a point-in-time snapshot, not a live
 * allocation profile, and never interferes with another debugger owner. */
export function createChatPageHeapSnapshotProbe({ evaluate, report, save, directory }) {
  assert.equal(report.manifest.longChatOnly, true)
  assert.equal(report.manifest.combinedChatProbe, false)
  const record = report.chatHeapAllocation = { status: 'created', targetRole: 'chat-page', completed: false,
    snapshotAfterMs: 60000, maximumSnapshotBytes: 512 * 1024 ** 2,
    scope: 'Intrusive point-in-time snapshot of the currently selected synthetic chat page after 60 seconds of the unchanged long replay. Does not wake a hidden page or change selection. No interval allocation profile, latency, memory-settlement or workload acceptance.' }
  const main = (body, timeout) => evaluate(`(async()=>{const e=process.mainModule.require('electron');${body}})()`, timeout)
  const ownedPages = new Map()
  return {
    async start({ chatPages } = {}) {
      assert(Array.isArray(chatPages) && chatPages.length > 0, 'Explicit owned chat pages are required')
      for (const page of chatPages) {
        assert(Number.isSafeInteger(page.pageId) && page.pageId > 0 && Number.isSafeInteger(page.tabId) && page.tabId > 0 && /^heavy-fixture-[0-7]$/.test(page.conversationId), 'Invalid owned chat page')
        assert(!ownedPages.has(page.pageId), 'Duplicate owned chat page')
        ownedPages.set(page.pageId, { ...page })
      }
      record.status = 'waiting-for-capture'; save()
    },
    async observe(elapsedMs, { chatPageId } = {}) {
      assert(ownedPages.size, 'Pin the chat pages before observing')
      if (record.completed) return true
      if (elapsedMs < record.snapshotAfterMs) return false
      const page = ownedPages.get(chatPageId)
      assert(page, 'Capture requires the selected owned chat page')
      const targetId = page.pageId
      record.webContentsId = targetId; record.conversationId = page.conversationId
      record.status = 'snapshotting'; record.elapsedMs = elapsedMs; save()
      try {
        const identity = await main(`const c=e.webContents.fromId(${targetId});
          if(!c||c.isDestroyed())throw Error('Owned chat page disappeared');
          const url=new URL(c.getURL());if(url.protocol!=='radius:'||url.hostname!=='chat'||url.searchParams.get('id')!==${JSON.stringify(page.conversationId)})throw Error('Refusing to profile a foreign page');
          if(globalThis.__memoryFixture.w.getActiveBrowserTabId()!==${page.tabId})throw Error('Refusing to wake a nonselected chat page');
          return {pid:c.getOSProcessId(),url:c.getURL(),focused:c.isFocused(),resource:c.getBrowserResourceState()};`)
        Object.assign(record, identity, { stage: 'debugger-initialization' }); save()
        await main(`const c=e.webContents.fromId(${targetId});
          globalThis.__chatHeapProbe=await (${installChatHeapProbe.toString()})(c,${JSON.stringify(directory)},process.mainModule.require('node:fs'),process.mainModule.require('node:crypto').createHash,{filePrefix:'chat-page'});
          return true;`)
        record.stage = 'heap-usage'; save()
        record.heapBeforeSnapshot = await main('return __chatHeapProbe.heapUsage();')
        record.stage = 'heap-snapshot'; save()
        record.snapshot = await main("return __chatHeapProbe.snapshot('at-60s');", 150000)
        record.completed = true; record.status = 'captured'; save()
        return true
      } catch (error) {
        record.status = 'failed'; record.error = String(error); save(); throw error
      }
    },
    async cleanup() {
      try {
        await main('try{await globalThis.__chatHeapProbe?.dispose()}finally{delete globalThis.__chatHeapProbe}return true;')
        record.cleanupSucceeded = true
      } catch (error) { record.cleanupSucceeded = false; record.cleanupError = String(error) }
      save()
    },
  }
}

export function createChatHeapAllocationProbe({ evaluate, report, save, directory, snapshotAfterMs = 300000 }) {
  assert.equal(report.manifest.longChatOnly, true)
  assert.equal(report.manifest.combinedChatProbe, false)
  assert([180000, 300000].includes(snapshotAfterMs), 'Only the bounded three/five-minute capture windows are supported')
  const record = report.chatHeapAllocation = { status: 'created', samples: [], completed: false,
    snapshotAfterMs, maximumSnapshotBytes: 512 * 1024 ** 2,
    scope: 'Intrusive diagnostic only: host debugger allocation sampling plus one heap snapshot. Snapshotting may collect/pause the heap. Not latency, retirement, memory-settlement or full workload acceptance.' }
  const main = (body, timeout) => evaluate(`(async()=>{const {w}=globalThis.__memoryFixture;${body}})()`, timeout)
  const milestones = [60000, 180000, 300000].filter(ms => ms <= snapshotAfterMs)
  return {
    async start() {
      const value = await main(`globalThis.__chatHeapProbe=await (${installChatHeapProbe.toString()})(w.webContents,${JSON.stringify(directory)},process.mainModule.require('node:fs'),process.mainModule.require('node:crypto').createHash);return {pid:__chatHeapProbe.pid};`)
      Object.assign(record, value, { status: 'sampling', startedAt: new Date().toISOString() }); save()
    },
    async observe(elapsedMs) {
      if (!milestones.length || elapsedMs < milestones[0]) return false
      const targetMs = milestones.shift(), label = 'at-' + targetMs / 1000 + 's'
      const sample = await main(`return __chatHeapProbe.sample(${JSON.stringify(label)});`)
      record.samples.push({ targetMs, elapsedMs, ...sample }); save()
      if (milestones.length) return false
      record.status = 'snapshotting'; save()
      try {
        record.snapshot = await main(`return __chatHeapProbe.snapshot(${JSON.stringify('at-' + snapshotAfterMs / 1000 + 's')});`, 150000)
      } catch (error) {
        record.status = 'failed'; record.error = String(error); save(); throw error
      }
      record.completed = true; record.status = 'captured'; save()
      return true
    },
    async cleanup() {
      try {
        await main('try{await globalThis.__chatHeapProbe?.dispose()}finally{delete globalThis.__chatHeapProbe}return true;')
        record.cleanupSucceeded = true
      } catch (error) { record.cleanupSucceeded = false; record.cleanupError = String(error) }
      save()
    },
  }
}
