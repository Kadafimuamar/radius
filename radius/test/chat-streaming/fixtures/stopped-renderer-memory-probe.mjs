import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import console from 'node:console'
import { performance } from 'node:perf_hooks'
import process from 'node:process'

const identityKeys = ['appPid', 'contentsId', 'pid', 'creationTime', 'windowId', 'url', 'executable', 'parentPid', 'uid', 'started']

export function assertOwnedRenderer(identity, { appPid, appRoot, url, uid }, expected) {
  assert(Number.isSafeInteger(appPid) && appPid > 1)
  assert(Number.isSafeInteger(identity.pid) && identity.pid > 1 && identity.pid !== appPid)
  assert(Number.isSafeInteger(identity.contentsId) && identity.contentsId > 0)
  assert(Number.isSafeInteger(identity.windowId) && identity.windowId > 0)
  assert(Number.isFinite(identity.creationTime) && identity.creationTime > 0)
  assert.equal(identity.appPid, appPid)
  assert.equal(identity.parentPid, appPid)
  assert.equal(identity.uid, uid)
  assert.equal(identity.url, url)
  assert.equal(identity.type, 'remote')
  assert.equal(identity.processType, 'Tab')
  assert.equal(identity.nativeTabOwned, true)
  assert.equal(identity.resourceState?.pageType, 'tab', 'Target must participate in the performance graph')
  assert.equal(identity.resourceState?.hasLifecycleUnit, true)
  assert.equal(identity.active, false, 'The stopped renderer must be a background tab')
  assert.equal(identity.contentsSharingPid, 1, 'Never suspend a process shared with another surface')
  assert(identity.executable.startsWith(appRoot + '/'), 'Process executable must belong to the exact staged app')
  assert(identity.started.length > 0)
  if (expected) for (const key of identityKeys) assert.equal(identity[key], expected[key], `Renderer identity changed: ${key}`)
  return identity
}

/** Always attempt a guarded resume, including a stop syscall or body failure.
 * Never signal a replaced/unverifiable process just to make cleanup look green. */
export async function withStoppedRenderer({ inspect, ownership, signal, waitForState, body, record }) {
  const identity = assertOwnedRenderer(await inspect(), ownership)
  let result, failure, attempted = false
  try {
    attempted = true
    await signal(identity.pid, 'SIGSTOP')
    await waitForState(true, identity)
    record({ event: 'stopped', identity })
    result = await body(identity)
  } catch (error) {
    failure = error
  } finally {
    if (attempted) {
      try {
        assertOwnedRenderer(await inspect(), ownership, identity)
        await signal(identity.pid, 'SIGCONT')
        await waitForState(false, identity)
        record({ event: 'resumed', identity })
      } catch (error) {
        record({ event: 'resume-failed', error: String(error) })
        failure = failure ? new AggregateError([failure, error], 'Probe and guarded resume failed') : error
      }
    }
  }
  if (failure) throw failure
  return result
}

export async function waitForFreshMemorySample({ read, pause, now, minimumSamples, check, record, timeoutMs = 180000 }) {
  assert(Number.isSafeInteger(minimumSamples) && minimumSamples >= 0)
  assert(Number.isSafeInteger(timeoutMs) && timeoutMs > 0)
  const deadline = now() + timeoutMs
  while (now() < deadline) {
    await check()
    const budget = await read()
    record(budget)
    await check()
    if (Number.isSafeInteger(budget.samples) && budget.samples > minimumSamples
      && budget.metricsFresh === true && Number.isFinite(budget.sampleAgeMs)
      && budget.sampleAgeMs >= 0 && budget.sampleAgeMs <= 60000
      && Number.isFinite(budget.measuredRendererMemoryMB) && budget.measuredRendererMemoryMB > 0) return budget
    await pause(1000)
  }
  throw Error('No new fresh nonzero memory sample within the normal periodic-query observation window')
}

function osProcess(pid) {
  assert(Number.isSafeInteger(pid) && pid > 1)
  const result = spawnSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'pid=,ppid=,uid=,state=,lstart=,comm='], {
    env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 5000,
  })
  assert.equal(result.status, 0, 'Owned renderer no longer exists')
  const fields = result.stdout.trim().split(/\s+/)
  assert(fields.length >= 10, 'Unrecognized process identity response')
  return { pid: Number(fields[0]), parentPid: Number(fields[1]), uid: Number(fields[2]),
    state: fields[3], started: fields.slice(4, 9).join(' '), executable: fields.slice(9).join(' ') }
}

/** Dedicated VM control, not a heavy-workload or latency benchmark. */
export async function exerciseStoppedRendererMemory({ evaluate, until, pause, url, appPid, appRoot, report, save, sample }) {
  const result = report.stoppedRendererMemory = {
    passed: false, events: [], budgets: [], processStates: [], policyModified: false,
    scope: 'Owned renderer SIGSTOP/SIGCONT and deliberate crash/reload in an isolated VM. Natural periodic collection only; no GC, forced discard, immediate metrics request or memory-policy change.',
  }
  const record = event => { result.events.push({ at: new Date().toISOString(), ...event }); save() }
  const budget = () => evaluate('globalThis.__memoryFixture.e.app.getBrowserResourceBudget()')
  const ownership = { appPid, appRoot, url, uid: process.getuid() }
  await until('exclusive owned document renderer', () => evaluate(`(()=>{
    const {e,w}=globalThis.__memoryFixture,c=e.webContents.getAllWebContents().find(c=>c.getURL()===${JSON.stringify(url)});
    if(!c||c.isLoading()||!c.getOSProcessId()||!w.getBrowserTab(c.id))return false;
    if(typeof c.forcefullyCrashRenderer!=='function')throw Error('Native crash/reload API unavailable');
    globalThis.__stoppedMemoryFixture={c,w,events:[]};
    c.on('render-process-gone',(_event,details)=>globalThis.__stoppedMemoryFixture.events.push({event:'gone',details,at:Date.now()}));
    return true;
  })()`))
  await evaluate(`(()=>{
    const {w}=globalThis.__stoppedMemoryFixture;
    const control=w.createBrowserTab({url:${JSON.stringify(url + '?memory-control=1')},partition:'persist:profile-default',active:true});
    if(!control||w.getActiveBrowserTabId()!==control.id)throw Error('Native control tab creation failed');
    globalThis.__stoppedMemoryFixture.controlId=control.id;
  })()`)
  await until('native control tab loaded', () => evaluate(`(()=>{
    const {w,controlId}=globalThis.__stoppedMemoryFixture,c=w.getBrowserTab(controlId)?.webContents;
    return c&&!c.isLoading()&&c.getOSProcessId()>0;
  })()`))
  const inspect = async () => {
    const native = await evaluate(`(()=>{
      const {e}=globalThis.__memoryFixture,{c,w}=globalThis.__stoppedMemoryFixture;
      if(c.isDestroyed())throw Error('Owned contents destroyed');
      const pid=c.getOSProcessId(),metric=e.app.getAppMetrics().find(m=>m.pid===pid);
      return {appPid:process.pid,contentsId:c.id,pid,creationTime:metric?.creationTime,windowId:w.id,
        url:c.getURL(),type:c.getType(),processType:metric?.type,nativeTabOwned:Boolean(w.getBrowserTab(c.id)),active:w.getActiveBrowserTabId()===c.id,
        contentsSharingPid:e.webContents.getAllWebContents().filter(x=>x.getOSProcessId()===pid).length,
        resourceState:c.getBrowserResourceState()};
    })()`)
    const os = osProcess(native.pid)
    assert.equal(os.pid, native.pid)
    result.lastInspectedIdentity = { ...native, ...os }
    return assertOwnedRenderer(result.lastInspectedIdentity, ownership)
  }
  const checkState = async (stopped, expected) => {
    const identity = assertOwnedRenderer(await inspect(), ownership, expected)
    result.processStates.push({ at: new Date().toISOString(), expectedStopped: stopped,
      pid: identity.pid, creationTime: identity.creationTime, state: identity.state })
    assert.equal(identity.state.includes('T'), stopped, 'Renderer stop state changed')
  }
  const waitForState = (stopped, expected) => until('renderer ' + (stopped ? 'stopped' : 'resumed'), async () => {
    await checkState(stopped, expected)
    return true
  }, 5000)
  const readAndRecord = label => async () => {
    const value = await budget()
    result.budgets.push({ label, at: new Date().toISOString(), ...value }); save()
    return value
  }
  try {
    result.initial = await inspect()
    await evaluate(`globalThis.__stoppedMemoryFixture.c.executeJavaScript('globalThis.__memoryHeartbeat=0;setInterval(()=>globalThis.__memoryHeartbeat++,50);true')`)
    console.log('memory-process: owned renderer identified')
    result.whileStopped = await withStoppedRenderer({
      inspect, ownership, signal: (pid, signal) => process.kill(pid, signal), waitForState, record,
      body: async identity => {
        // The production collector rejects results after 15s. Drain longer
        // than that before choosing the baseline counter, so an already queued
        // pre-stop result cannot satisfy the post-stop assertion.
        const drainStarted = performance.now()
        while (performance.now() - drainStarted < 20000) {
          await checkState(true, identity)
          await pause(1000)
        }
        const initial = await readAndRecord('stopped-baseline')()
        console.log('memory-process: stopped; awaiting a natural periodic sample')
        return waitForFreshMemorySample({
          read: readAndRecord('stopped'), pause, now: () => performance.now(), minimumSamples: initial.samples,
          check: () => checkState(true, identity), record: () => {},
        })
      },
    })
    await sample('stopped-renderer-resumed')
    const resumedCounter = await evaluate('globalThis.__stoppedMemoryFixture.c.executeJavaScript("globalThis.__memoryHeartbeat")')
    await until('resumed renderer executes again', () => evaluate(`globalThis.__stoppedMemoryFixture.c.executeJavaScript('globalThis.__memoryHeartbeat>${Number(resumedCounter)}')`), 10000)
    console.log('memory-process: sampling continued while renderer was stopped; renderer resumed')

    const old = await inspect()
    assertOwnedRenderer(old, ownership, result.initial)
    await evaluate('globalThis.__stoppedMemoryFixture.c.forcefullyCrashRenderer()')
    result.exit = await until('owned renderer exit observed', () => evaluate(`(()=>{
      const {e}=globalThis.__memoryFixture,{events}=globalThis.__stoppedMemoryFixture;
      if(!events.some(x=>x.event==='gone')||e.app.getAppMetrics().some(m=>m.pid===${old.pid}&&m.creationTime===${old.creationTime}))return false;
      return {events,remainingPids:e.app.getAppMetrics().map(m=>m.pid)};
    })()`), 30000)
    await evaluate('globalThis.__stoppedMemoryFixture.c.reload()')
    result.restarted = await until('new renderer loaded', async () => {
      const current = await inspect()
      if (current.pid === old.pid && current.creationTime === old.creationTime) return false
      const ready = await evaluate(`globalThis.__stoppedMemoryFixture.c.executeJavaScript(${JSON.stringify('document.readyState === "complete"')})`)
      return ready ? current : false
    }, 30000)
    // As with SIGSTOP, exclude any still-valid in-flight pre-restart result
    // before accepting a counter advance for the replacement process.
    const restartDrainStarted = performance.now()
    while (performance.now() - restartDrainStarted < 20000) {
      assertOwnedRenderer(await inspect(), ownership, result.restarted)
      await pause(1000)
    }
    const afterRestart = await readAndRecord('restart-baseline')()
    console.log('memory-process: real crash/reload completed; awaiting a new periodic sample')
    result.afterRestart = await waitForFreshMemorySample({
      read: readAndRecord('restarted'), pause, now: () => performance.now(), minimumSamples: afterRestart.samples,
      check: async () => assertOwnedRenderer(await inspect(), ownership, result.restarted), record: () => {},
    })
    result.lifecycleEvents = await evaluate('globalThis.__stoppedMemoryFixture.events')
    result.passed = true
    console.log('memory-process: fresh measurements survived stop/resume and real process replacement')
  } finally {
    save()
  }
}
