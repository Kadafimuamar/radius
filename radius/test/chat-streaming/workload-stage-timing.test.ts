// Included by the ordinary test:chat-streaming command.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {classifyWorkloadEvaluation,createWorkloadStageTiming,workloadTimingPhase} from './fixtures/workload-stage-timing.mjs'

test('uses stable labels without retaining expressions or payloads',()=>{
  assert.equal(classifyWorkloadEvaluation('window.__browserShellBenchmark.focusTab(123)'), 'tab-focus-command')
  assert.equal(classifyWorkloadEvaluation('unknown secret-payload'), 'other-evaluation')
  assert.equal(classifyWorkloadEvaluation("x.debugger.sendCommand('Input.dispatchMouseEvent',{})"),'scroll-wheel-dispatch')
  assert.equal(classifyWorkloadEvaluation('function installTranscriptWheelProbe(){ __heavyStopScrollProbe() }'),'scroll-observer-install')
})
test('separates phases and attributes overlapping async work to its starting phase',async()=>{
  assert.equal(workloadTimingPhase(),'setup')
  assert.equal(workloadTimingPhase([{name:'eight-streams-running'}]),'streaming')
  assert.equal(workloadTimingPhase([{name:'2-streams-running'}]),'streaming')
  assert.equal(workloadTimingPhase([{name:'eight-streams-running'},{name:'typing-switching-and-scroll-completed-during-streams'}]),'verification')
  assert.equal(workloadTimingPhase([{name:'journal-output-ui-and-drafts-verified'}]),'cleanup')
  let phase='setup',now=0
  const probe=createWorkloadStageTiming({phase:()=>phase,now:()=>now})
  const pending=probe.async('operation',()=>{now=10;return 42})
  phase='streaming';assert.equal(await pending,42)
  probe.sync('operation',()=>{now+=5})
  assert.equal(probe.snapshot().buckets['setup.operation'].sumMs,10)
  assert.equal(probe.snapshot().buckets['streaming.operation'].sumMs,5)
  phase='arbitrary-payload';assert.throws(()=>probe.sync('operation',()=>{}),/Unknown workload phase/)
})
test('preserves synchronous values and thrown errors',()=>{
  let now=0;const probe=createWorkloadStageTiming({now:()=>now})
  assert.equal(probe.sync('save',()=>{now+=12;return 42}),42)
  const failure=new Error('same');assert.throws(()=>probe.sync('save',()=>{now+=3;throw failure}),e=>e===failure)
  assert.deepEqual(probe.snapshot().buckets.save,{count:2,failed:1,sumMs:15,maxMs:12,samplesMs:[12,3],omitted:0})
})
test('preserves async results and rejection identity',async()=>{
  let now=0;const probe=createWorkloadStageTiming({now:()=>now})
  assert.equal(await probe.evaluate(async()=>{now+=7;return true})('window.__browserShellBenchmark.focusTab(1)'),true)
  const error=new Error('original');await assert.rejects(probe.async('failing',async()=>{now+=2;throw error}),e=>e===error)
  assert.equal(probe.snapshot().buckets['tab-focus-command'].sumMs,7)
  assert.equal(probe.snapshot().buckets.failing.failed,1)
  assert.equal(await probe.evaluate(async(_expression,timeout)=>timeout)('arbitrary-source',321),321)
  assert(!JSON.stringify(probe.snapshot()).includes('arbitrary-source'))
})
test('bounds samples while retaining complete aggregates and detached snapshots',()=>{
  let now=0;const probe=createWorkloadStageTiming({now:()=>now,limitPerBucket:2})
  for(let i=0;i<4;i++)probe.sync('save',()=>{now+=5})
  const snapshot=probe.snapshot();assert.equal(snapshot.buckets.save.count,4)
  assert.equal(snapshot.buckets.save.sumMs,20);assert.equal(snapshot.buckets.save.omitted,2)
  snapshot.buckets.save.samplesMs.push(999);assert.deepEqual(probe.snapshot().buckets.save.samplesMs,[5,5])
})
