import assert from 'node:assert/strict'

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(check, label, milliseconds = 45_000) {
  const end = Date.now() + milliseconds
  let last
  while (Date.now() < end) {
    try { const value = await check(); if (value) return value } catch (error) { last = error }
    await sleep(200)
  }
  throw new Error(`Timed out: ${label}${last ? ` (${last.message})` : ''}`)
}
const tabNumber = id => { assert.match(id, /^tab_\d+$/); return Number(id.slice(4)) }
const succeeded = run => { assert.equal(run.status, 'succeeded', JSON.stringify(run)); return run.result }

export async function runAppsNativeScenarios(c) {
  const { cli, call, invoke, receipt, snap, activate, viewTarget, screenshot, cleanup, launch, pass,
    snapshots, envelope, revoke, signRevocation, publisherId, origin, escapeCount, getMain, getShell } = c
  const button = (page, label) => page.evaluate(`(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent===${JSON.stringify(label)}); if(!b||b.disabled) throw Error('Button unavailable: '+${JSON.stringify(label)}); b.click(); return true })()`)
  const text = page => page.evaluate('document.body.innerText')
  assert.deepEqual(await cli('list'), [])
  const catalog = await cli('catalog')
  assert.equal(catalog.releases.length, 3)
  assert.deepEqual(await cli('list'), [], 'Discovery must not install')
  const beforeManager = await snap()
  const managerHandle = await cli('manage')
  assert.equal((await snap()).activeTabId, beforeManager.activeTabId, 'Opening manager must not steal focus')
  await activate(tabNumber(managerHandle.tabId))
  let manager = await viewTarget(managerHandle.url)
  await until(async () => (await text(manager)).includes('No apps installed'), 'My Apps empty state')
  await button(manager, 'Discover')
  await until(async () => (await text(manager)).includes('Review Reading Queue'), 'catalog discovery UI')
  await button(manager, 'Review Reading Queue')
  await until(async () => (await text(manager)).includes('Install reviewed release'), 'verified review UI')
  assert.deepEqual(await cli('list'), [], 'Review must not install')
  assert.equal(await manager.evaluate("document.querySelectorAll('input[type=checkbox]:checked').length"), 0, 'Permissions must not be preselected')
  await manager.evaluate(`(() => { for(const label of document.querySelectorAll('label')) { if(label.textContent.startsWith('queueState') || label.textContent.startsWith('selectedPage') || label.textContent.startsWith('I reviewed')) label.querySelector('input').click() } })()`)
  await screenshot(manager, '01-permission-review.png')
  await button(manager, 'Install reviewed release')
  const queue = await until(async () => (await cli('list')).find(x => x.appId === `catalog:${publisherId}:dev.radius.reading-queue`), 'reviewed installation')
  assert.equal(queue.releaseDigest, snapshots['reading-queue'].digest)
  assert.deepEqual([...queue.grants].sort(), ['queueState', 'selectedPage'])
  assert.deepEqual(await call('instances.list', { installationId: queue.id }), [])
  assert.deepEqual(await call('triggers.list', { installationId: queue.id }), [])
  pass('catalog discovery and native permission-review install; no implicit instance or schedule')

  const instance = await call('instances.create', { installationId: queue.id, configuration: { title: 'Native acceptance queue' } })
  const other = await call('instances.create', { installationId: queue.id, configuration: { title: 'Separate empty queue' } })
  const added = { title: 'Saved through the real CLI', url: origin + '/cli-page' }
  const admissionInput = { installationId: queue.id, instanceId: instance.id, action: 'add', input: added, idempotencyKey: 'native-cli-add-once' }
  const admission = await call('apps.invoke', admissionInput)
  succeeded(await receipt(admission))
  const queueHandle = await cli('open', queue.id, 'main', '--app-instance', instance.id)
  const queueTab = tabNumber(queueHandle.tabId)
  const nativeBoundary = await getMain().evaluate(`(() => {
    const e=process.mainModule.require('electron');
    const app=e.webContents.fromId(${queueTab}), manager=e.webContents.fromId(${tabNumber(managerHandle.tabId)});
    return { app:app.getAppViewInfo(), management:manager.getAppViewInfo(), sameProfile:app.session===manager.session };
  })()`)
  assert.equal(nativeBoundary.sameProfile, true, 'App storage isolation must not change the tab-strip profile')
  for (const info of [nativeBoundary.app, nativeBoundary.management]) {
    assert.equal(info.version, 1); assert.equal(info.revoked, false)
    assert.equal(info.inMemory, true); assert.equal(info.fixedPartition, true)
    assert.equal(info.storageDomain, 'radiusapps')
    assert.equal(info.sessionPreloads, false); assert.equal(info.contentViewPreloads, false)
    assert.match(info.preloadSha256, /^[a-f0-9]{64}$/)
  }
  assert.notEqual(nativeBoundary.app.storageId, nativeBoundary.management.storageId)
  assert.equal(nativeBoundary.app.ownerWebContentsId, nativeBoundary.management.ownerWebContentsId)
  await activate(queueTab)
  let page = await viewTarget(queueHandle.url)
  await until(async () => (await text(page)).includes(added.title), 'real preload and saved CLI state in UI')
  await page.evaluate(`(() => { document.querySelector('#page-title').value='Saved through the installed app UI'; document.querySelector('#page-url').value=${JSON.stringify(origin + '/ui-page')}; document.querySelector('#add-form').requestSubmit() })()`)
  await until(async () => (await text(page)).includes('2 saved pages'), 'UI write receipt')
  const listed = succeeded(await invoke(queue, 'list', {}, { instanceId: instance.id }))
  assert.equal(listed.items.length, 2)
  assert.equal(listed.items[1].title, 'Saved through the installed app UI')
  assert.deepEqual(succeeded(await invoke(queue, 'list', {}, { instanceId: other.id })).items, [])
  await screenshot(page, '02-installed-reading-queue.png')
  pass('installed app UI and CLI share revisioned state; second instance remains isolated')

  const globals = await page.evaluate(`({ app: typeof radiusApp, shell: typeof browserShell, node: typeof process, require: typeof require, admin: typeof radiusAppsAdmin })`)
  assert.deepEqual(globals, { app: 'object', shell: 'undefined', node: 'undefined', require: 'undefined', admin: 'undefined' })
  const blocked = await page.evaluate(`fetch(${JSON.stringify(origin + '/escape')}).then(()=>false,()=>true)`)
  assert.equal(blocked, true); assert.equal(escapeCount(), 0)
  const invalidAction = await page.evaluate(`radiusApp.invoke('undeclaredAction', {}).then(()=>({allowed:true}), e=>({code:e.code}))`)
  assert.equal(invalidAction.code, 'NOT_FOUND')
  await assert.rejects(cli('list', '--profile', 'nonexistent-native-test-profile'))
  pass('real isolated preload: no Node, shell/admin bridge, outbound fetch, undeclared action or unknown-profile access')

  const sourceId = await getShell().evaluate(`(() => { const t=window.webContents.createTab({ url:${JSON.stringify(origin + '/source')},active:true,reusePrewarmed:false }); return t.id })()`)
  await until(async () => (await snap()).states.some(t => t.id === sourceId && t.url === origin + '/source'), 'native source navigation')
  await sleep(500)
  const context = await call('contexts.create', { tabId: `tab_${sourceId}` })
  await activate(queueTab)
  succeeded(await invoke(queue, 'addSelectedPage', {}, { instanceId: instance.id, contextHandle: context.contextHandle }))
  const selected = succeeded(await invoke(queue, 'list', {}, { instanceId: instance.id }))
  assert.equal(selected.items.at(-1).url, origin + '/source', 'Captured source, not newly focused app tab')
  const focus = await cli('install-catalog', snapshots['focus-layout'].digest, '--grant', 'layout,draft')
  const beforeBackgroundSplit = await snap()
  const background = await invoke(focus, 'split', {}, { contextHandle: context.contextHandle })
  assert.notEqual(background.status, 'succeeded')
  assert.deepEqual((await snap()).ids, beforeBackgroundSplit.ids)
  assert.equal((await snap()).activeTabId, queueTab)
  pass('captured native page remains target after focus changes; background split cannot steal focus')

  await activate(sourceId)
  const live = await call('contexts.create', { tabId: `tab_${sourceId}` })
  const beforeSplit = await snap()
  const split = await invoke(focus, 'split', {}, { contextHandle: live.contextHandle })
  assert.deepEqual(succeeded(split), { split: true })
  const afterSplit = await snap()
  assert.equal(afterSplit.ids.length, beforeSplit.ids.length + 1)
  assert.equal(afterSplit.activeTabId, sourceId)
  assert.ok(split.effects.some(e => e.method === 'tabs.split' && e.status === 'committed'), JSON.stringify(split.effects))
  await assert.rejects(invoke(focus, 'splitAndDraft', { text: 'Never sent' }, { contextHandle: live.contextHandle }))
  assert.deepEqual((await snap()).ids, afterSplit.ids, 'Unavailable draft must fail before even splitting')
  pass('Focus Layout commits a real native split; unsupported draft fails before effects')

  const stale = await call('contexts.create', { tabId: `tab_${sourceId}` })
  await getMain().evaluate(`process.mainModule.require('electron').webContents.fromId(${sourceId}).loadURL(${JSON.stringify(origin + '/different-document')})`)
  const staleRun = await invoke(queue, 'addSelectedPage', {}, { instanceId: instance.id, contextHandle: stale.contextHandle })
  assert.equal(staleRun.status, 'failed'); assert.equal(staleRun.error.code, 'TARGET_EXPIRED')
  pass('navigation invalidates the captured native document')

  const report = await cli('install-catalog', snapshots['scheduled-report-lab'].digest, '--grant', 'reports,openReports')
  const reportInstance = await call('instances.create', { installationId: report.id, configuration: { title: 'Native scheduled acceptance', timeZone: 'UTC' } })
  assert.deepEqual(await call('triggers.list', { installationId: report.id }), [])
  const trigger = { installationId: report.id, instanceId: reportInstance.id, trigger: 'daily', enabled: true,
    localTime: '00:00', timeZone: 'UTC', delivery: 'background-tab', input: { note: 'Synthetic scheduler acceptance <script>never executable</script>' } }
  const beforeDelivery = await snap()
  const binding = await call('triggers.configure', trigger)
  const scheduled = await until(async () => {
    const summaries = await call('runs.list', { installationId: report.id })
    const full = await Promise.all(summaries.map(r => cli('run', r.id)))
    return full.find(r => r.trigger?.bindingId === binding.id && r.status === 'succeeded' && r.effects.some(e => e.method === 'artifacts.deliver' && e.status === 'committed'))
  }, 'real scheduler publication and native delivery', 60_000)
  assert.equal(scheduled.effects.filter(e => e.method === 'artifacts.publish').length, 1)
  assert.equal(scheduled.effects.filter(e => e.method === 'artifacts.deliver').length, 1)
  const artifacts = await call('artifacts.list', { installationId: report.id })
  assert.equal(artifacts.length, 1)
  // Receipts deliberately contain no native window handles. Independently
  // observe the newly committed tab rather than inventing an effect result.
  const deliveryTabs = (await snap()).states.filter(t => !beforeDelivery.ids.includes(t.id) && t.url.startsWith('radius-app-view://'))
  assert.equal(deliveryTabs.length, 1)
  const delivered = { url: deliveryTabs[0].url, tabId: `tab_${deliveryTabs[0].id}` }
  assert.equal((await snap()).activeTabId, beforeDelivery.activeTabId)
  await activate(tabNumber(delivered.tabId))
  const artifactPage = await viewTarget(delivered.url)
  await until(async () => (await text(artifactPage)).includes('Synthetic'), 'native HTML report')
  const artifactPrefs = await getMain().evaluate(`(() => { const w=process.mainModule.require('electron').webContents.fromId(${tabNumber(delivered.tabId)}); const p=w.getLastWebPreferences(); return {javascript:p.javascript,nodeIntegration:p.nodeIntegration,identity:w.getAppViewInfo(),sandbox:p.sandbox} })()`)
  assert.equal(artifactPrefs.javascript, false); assert.equal(artifactPrefs.nodeIntegration, false)
  assert.equal(artifactPrefs.identity.preload, null); assert.equal(artifactPrefs.identity.preloadSha256, null)
  assert.equal(artifactPrefs.identity.fixedPartition, true); assert.equal(artifactPrefs.identity.inMemory, true)
  assert.equal(artifactPrefs.identity.mode, 'artifact'); assert.equal(artifactPrefs.identity.revoked, false)
  await screenshot(artifactPage, '03-scheduled-synthetic-report.png')
  pass('real scheduler → QuickJS → saved HTML → isolated native tab; no model call or artifact script')

  await cleanup(); await launch()
  assert.equal((await call('apps.invoke', admissionInput)).id, admission.id, 'Restart preserves idempotency')
  assert.equal(succeeded(await invoke(queue, 'list', {}, { instanceId: instance.id })).items.length, 3)
  await sleep(17_000) // Observe one actual 15-second scheduler tick after restart.
  assert.equal((await call('runs.list', { installationId: report.id })).length, 1)
  assert.equal((await call('artifacts.list', { installationId: report.id })).length, 1)
  const scheduledAgain = await cli('run', scheduled.id)
  assert.equal(scheduledAgain.effects.filter(e => e.method === 'artifacts.deliver').length, 1)
  await call('triggers.configure', { ...trigger, enabled: false, delivery: 'none' })
  pass('real process restart retains queue/idempotency and does not regenerate or redeliver daily occurrence')

  const reopened = await cli('open', queue.id, 'main', '--app-instance', instance.id)
  page = await viewTarget(reopened.url)
  await until(() => page.evaluate('Boolean(window.radiusApp)'), 'reopened app preload')
  await until(() => page.evaluate(`document.querySelector('#status')?.textContent === 'Queue is up to date.' &&
    [...document.querySelectorAll('button')].every(button => !button.disabled)`), 'reopened initial state refresh receipt')
  await until(async () => (await call('runs.list', { installationId: queue.id }))
    .every(run => !['queued', 'running', 'cancelling'].includes(run.status)), 'installation idle before update')
  const files = { ...snapshots['reading-queue'].files }
  const manifest = JSON.parse(Buffer.from(files['radius-app.json'], 'base64').toString())
  const [major, minor, patch] = manifest.version.split('.').map(Number); manifest.version = `${major}.${minor}.${patch + 1}`
  files['radius-app.json'] = Buffer.from(JSON.stringify(manifest)).toString('base64')
  const next = envelope(files)
  const updated = await call('apps.updateFromCatalog', { installationId: queue.id, digest: next.payload.digest,
    expectedEpoch: queue.epoch, expectedReleaseDigest: queue.releaseDigest, grants: queue.grants })
  await assert.rejects(page.evaluate('radiusApp.describe()'))
  assert.equal(succeeded(await invoke(updated, 'list', {}, { instanceId: instance.id })).items.length, 3)
  const fresh = await cli('open', queue.id, 'main', '--app-instance', instance.id)
  const freshPage = await viewTarget(fresh.url)
  await until(() => freshPage.evaluate('Boolean(window.radiusApp)'), 'updated preload')
  await cli('grants', queue.id, '--grant', '')
  await assert.rejects(freshPage.evaluate('radiusApp.describe()'))
  await assert.rejects(invoke(updated, 'list', {}, { instanceId: instance.id }))
  pass('catalog update preserves instance data but invalidates old documents; grant revocation denies old bridge')
  revoke(signRevocation({ publisherId, appId: manifest.id, digest: next.payload.digest, revokedAt: new Date().toISOString(), reason: 'Disposable native acceptance withdrawal' }))
  await call('apps.syncRevocations')
  await assert.rejects(cli('enable', queue.id))
  await cli('remove', queue.id)
  await assert.rejects(cli('install-catalog', next.payload.digest, '--grant', 'queueState'))
  pass('signed security withdrawal blocks enable and reinstall in the real host')
}
