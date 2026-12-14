import assert from 'node:assert/strict'

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(check, name, timeout = 45_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { const value = await check(); if (value) return value; await sleep(250) }
  throw new Error(`Timeout: ${name}`)
}
const success = run => { assert.equal(run.status, 'succeeded', JSON.stringify(run)); return run.result }

// Explicit partial diagnostic. The outer harness always exits unsuccessfully:
// these assertions do not turn unavailable installed views into a passing E2E.
export async function runNativeBoundaryDiagnostic(c) {
  const { cli, call, invoke, receipt, snap, cleanup, launch, pass, snapshots, origin, getShell, getMain } = c
  const reviewed = await call('apps.review', { digest: snapshots['reading-queue'].digest })
  assert.equal(reviewed.digest, snapshots['reading-queue'].digest)
  assert.deepEqual(await cli('list'), [])
  const queue = await cli('install-catalog', reviewed.digest, '--grant', 'queueState,selectedPage')
  const instance = await call('instances.create', { installationId: queue.id, configuration: { title: 'Native CLI diagnostic' } })
  const input = { installationId: queue.id, instanceId: instance.id, action: 'add', input: { title: 'Native CLI fixture', url: origin + '/cli' }, idempotencyKey: 'diagnostic-once' }
  const admission = await call('apps.invoke', input)
  success(await receipt(admission))
  const source = await getShell().evaluate(`window.webContents.createTab({url:${JSON.stringify(origin + '/source')},active:true,reusePrewarmed:false}).id`)
  await until(async () => (await getMain().evaluate(`process.mainModule.require('electron').webContents.fromId(${source}).getURL()`)) === origin + '/source', 'source navigation')
  await sleep(500)
  const context = await call('contexts.create', { tabId: `tab_${source}` })
  success(await invoke(queue, 'addSelectedPage', {}, { instanceId: instance.id, contextHandle: context.contextHandle }))
  assert.equal(success(await invoke(queue, 'list', {}, { instanceId: instance.id })).items[1].url, origin + '/source')
  pass('diagnostic: signed catalog install and real QuickJS/CLI state with native captured-page read')
  const focus = await cli('install-catalog', snapshots['focus-layout'].digest, '--grant', 'layout,draft')
  const before = await snap()
  const split = await invoke(focus, 'split', {}, { contextHandle: context.contextHandle })
  success(split)
  const after = await snap()
  await c.saveEvidence('diagnostic-native-split.json', { before, after, receipt: split })
  assert.equal(after.ids.length, before.ids.length + 1)
  assert.equal(after.activeTabId, source)
  assert.ok(split.effects.some(e => e.method === 'tabs.split' && e.status === 'committed'))
  await assert.rejects(invoke(focus, 'splitAndDraft', { text: 'Never sent' }, { contextHandle: context.contextHandle }))
  assert.deepEqual((await snap()).ids, after.ids)
  pass('diagnostic: native Focus Layout split commits and unsupported draft has no effects')
  const viewBefore = await snap()
  await assert.rejects(cli('open', queue.id, 'main', '--app-instance', instance.id), error => {
    assert.match(error.stderr, /invalid wc_id|isolated app tab/); return true
  })
  assert.deepEqual((await snap()).ids, viewBefore.ids)
  pass('diagnostic: incompatible isolated app tab is refused without changing native membership')
  const report = await cli('install-catalog', snapshots['scheduled-report-lab'].digest, '--grant', 'reports,openReports')
  const reportInstance = await call('instances.create', { installationId: report.id, configuration: { title: 'Native schedule fixture', timeZone: 'UTC' } })
  const trigger = { installationId: report.id, instanceId: reportInstance.id, trigger: 'daily', enabled: true, localTime: '00:00', timeZone: 'UTC', delivery: 'none', input: {} }
  const binding = await call('triggers.configure', trigger)
  const scheduled = await until(async () => {
    const list = await call('runs.list', { installationId: report.id })
    if (!list.length) return false
    const r = await cli('run', list[0].id)
    if (['failed', 'interrupted', 'cancelled'].includes(r.status)) throw new Error(JSON.stringify(r))
    return r.status === 'succeeded' && r
  }, 'real daily scheduler')
  assert.equal(scheduled.trigger.bindingId, binding.id)
  await c.saveEvidence('diagnostic-scheduled-publication.json', scheduled)
  assert.ok(scheduled.effects.some(e => e.method === 'artifacts.publish' && e.status === 'committed'))
  assert.equal((await call('artifacts.list', { installationId: report.id })).length, 1)
  assert.equal(scheduled.effects.some(e => e.method === 'artifacts.deliver'), false)
  pass('diagnostic: real timer → QuickJS → durable synthetic HTML publication, with delivery explicitly off')
  const deliveryInstance = await call('instances.create', { installationId: report.id, configuration: { title: 'Blocked native delivery fixture', timeZone: 'UTC' } })
  const deliveryTrigger = { ...trigger, instanceId: deliveryInstance.id, delivery: 'background-tab' }
  const beforeDelivery = await snap()
  const deliveryBinding = await call('triggers.configure', deliveryTrigger)
  const deliveryRun = await until(async () => {
    const list = await call('runs.list', { installationId: report.id })
    const runs = await Promise.all(list.map(r => cli('run', r.id)))
    return runs.find(r => r.trigger?.bindingId === deliveryBinding.id && r.effects.some(e => e.method === 'artifacts.deliver'))
  }, 'scheduled delivery refusal')
  assert.equal(deliveryRun.status, 'succeeded', 'Worker publication succeeds independently of tab delivery')
  assert.equal(deliveryRun.effects.find(e => e.method === 'artifacts.deliver').status, 'unknown')
  assert.deepEqual((await snap()).ids, beforeDelivery.ids, 'Rejected isolated delivery cannot add a profile tab')
  await c.saveEvidence('diagnostic-delivery-blocker.json', deliveryRun)
  pass('diagnostic: scheduled publication survives native delivery refusal; receipt does not claim delivery success')
  await cleanup(); await launch()
  assert.equal((await call('apps.invoke', input)).id, admission.id)
  assert.equal(success(await invoke(queue, 'list', {}, { instanceId: instance.id })).items.length, 2)
  await sleep(17_000)
  assert.equal((await call('runs.list', { installationId: report.id })).length, 2)
  assert.equal((await call('artifacts.list', { installationId: report.id })).length, 2)
  assert.equal((await cli('run', deliveryRun.id)).effects.filter(e => e.method === 'artifacts.deliver').length, 1)
  await call('triggers.configure', { ...trigger, enabled: false })
  await call('triggers.configure', { ...deliveryTrigger, enabled: false, delivery: 'none' })
  pass('diagnostic: actual Radius restart retains state and does not replay the daily report')
  const files = { ...snapshots['reading-queue'].files }
  const manifest = JSON.parse(Buffer.from(files['radius-app.json'], 'base64').toString())
  const version = manifest.version.split('.').map(Number); version[2]++; manifest.version = version.join('.')
  files['radius-app.json'] = Buffer.from(JSON.stringify(manifest)).toString('base64')
  const next = c.envelope(files)
  const updated = await call('apps.updateFromCatalog', { installationId: queue.id, digest: next.payload.digest, expectedEpoch: queue.epoch, expectedReleaseDigest: queue.releaseDigest, grants: queue.grants })
  assert.equal(success(await invoke(updated, 'list', {}, { instanceId: instance.id })).items.length, 2)
  await cli('grants', queue.id, '--grant', '')
  await assert.rejects(invoke(updated, 'list', {}, { instanceId: instance.id }))
  c.revoke(c.signRevocation({ publisherId: c.publisherId, appId: manifest.id, digest: next.payload.digest, revokedAt: new Date().toISOString(), reason: 'Ephemeral native diagnostic withdrawal' }))
  await call('apps.syncRevocations')
  await assert.rejects(cli('enable', queue.id))
  await cli('remove', queue.id)
  await assert.rejects(cli('install-catalog', next.payload.digest, '--grant', 'queueState'))
  pass('diagnostic: real catalog update retains state; revoked grants and signed withdrawal block further use')
}
